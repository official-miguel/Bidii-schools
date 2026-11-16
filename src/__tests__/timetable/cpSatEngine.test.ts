/**
 * src/__tests__/timetable/cpSatEngine.test.ts
 *
 * The integration point the rest of the timetable module calls.
 * It used to be an HTTP client for a remote solver; it now solves locally,
 * so these tests check the contract that callers rely on:
 *
 *  - same input type in, same EngineResult shape out
 *  - no network call is ever made
 *  - locked slots, unavailability and double lessons are honoured
 *  - failures come back as a result, never as a thrown error
 */

import { generateTimetableViaCpSat, isSolverHealthy } from "../../lib/timetable/cpSatEngine";
import type { CpSatInput } from "../../lib/timetable/cpSatEngine";
import type { TemplateColumn } from "../../lib/timetable/deterministicEngine";
import { TimetableSession, TimetableSlotType } from "@prisma/client";

function makeTemplateColumns(count = 5): TemplateColumn[] {
  return Array.from({ length: count }, (_, i) => ({
    position: i,
    startTime: "08:00",
    endTime: "08:45",
    slotType: "LESSON" as TimetableSlotType,
    session: "MORNING" as TimetableSession,
    label: null,
  }));
}

function minimalInput(overrides: Partial<CpSatInput> = {}): CpSatInput {
  return {
    subjects: [
      { id: "s1", code: "MATH", internalCode: 1, name: "Mathematics", doubleLesson: false, requiresSpecialRoom: null },
    ],
    classes: [{ id: "c1", name: "1A", form: 1, stream: null, streamIndex: 0 }],
    teachers: [{ id: "t1", name: "Alice" }],
    requirements: [{ classId: "c1", subjectId: "s1", lessonsPerWeek: 5 }],
    teacherAssignments: [{ classId: "c1", subjectId: "s1", teacherId: "t1" }],
    teacherUnavailability: [],
    sessionPreferences: [],
    config: {
      academicYear: "2024",
      term: 1,
      operatingDays: [1, 2, 3, 4, 5],
      maxLessonsPerTeacherPerDay: 6,
      templateColumns: makeTemplateColumns(),
    },
    timeLimitSeconds: 30,
    linkedClassGroups: [],
    ...overrides,
  };
}

describe("generateTimetableViaCpSat — local solver contract", () => {
  let fetchSpy: jest.Mock;
  const g = global as unknown as Record<string, unknown>;
  const originalFetch = g.fetch;

  beforeEach(() => {
    fetchSpy = jest.fn(() => { throw new Error("the generator must not use the network"); });
    g.fetch = fetchSpy;
  });
  afterEach(() => {
    g.fetch = originalFetch;
  });

  it("returns an EngineResult with every lesson placed and makes no network call", async () => {
    const result = await generateTimetableViaCpSat(minimalInput());
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(result.success).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.slots).toHaveLength(5);
    expect(result.slots[0]).toMatchObject({ classId: "c1", subjectId: "s1", teacherId: "t1", room: null });
    expect(result.stats).toMatchObject({
      totalLessonsScheduled: 5,
      totalLessonsRequired: 5,
      completionRate: 100,
      classesFullyScheduled: 1,
      classesPartiallyScheduled: 0,
      classesNotScheduled: 0,
    });
    // one lesson a day — spread across the week
    expect(new Set(result.slots.map((s) => s.dayOfWeek)).size).toBe(5);
  });

  it("keeps locked slots in place, on top of the requirements", async () => {
    const result = await generateTimetableViaCpSat(
      minimalInput({
        requirements: [{ classId: "c1", subjectId: "s1", lessonsPerWeek: 4 }],
        lockedSlots: [{ classId: "c1", subjectId: "s1", dayOfWeek: 3, period: 4 }],
      })
    );
    expect(result.slots).toHaveLength(5);
    expect(result.slots.some((s) => s.dayOfWeek === 3 && s.period === 4)).toBe(true);
  });

  it("never schedules a teacher while unavailable", async () => {
    const teacherUnavailability = [1, 2, 3, 4, 5].flatMap((d) => [1, 2].map((p) => ({ teacherId: "t1", dayOfWeek: d, period: p })));
    const result = await generateTimetableViaCpSat(minimalInput({ teacherUnavailability }));
    expect(result.slots).toHaveLength(5);
    expect(result.slots.every((s) => s.period >= 3)).toBe(true);
  });

  it("places double lessons as two consecutive periods", async () => {
    const input = minimalInput({ requirements: [{ classId: "c1", subjectId: "s1", lessonsPerWeek: 2 }] });
    input.subjects[0].doubleLesson = true;
    const result = await generateTimetableViaCpSat(input);
    expect(result.slots).toHaveLength(4);
    for (const day of new Set(result.slots.map((s) => s.dayOfWeek))) {
      const periods = result.slots.filter((s) => s.dayOfWeek === day).map((s) => s.period).sort();
      expect(periods).toHaveLength(2);
      expect(periods[1]).toBe(periods[0] + 1);
    }
  });

  it("reports what could not be placed instead of failing", async () => {
    const result = await generateTimetableViaCpSat(
      minimalInput({ requirements: [{ classId: "c1", subjectId: "s1", lessonsPerWeek: 40 }] })
    );
    expect(result.success).toBe(true);
    expect(result.slots.length).toBeGreaterThan(0);
    expect(result.slots.length).toBeLessThanOrEqual(25);
    expect(result.stats.totalLessonsRequired).toBe(40);
    expect(result.warnings.some((w) => w.includes("short by"))).toBe(true);
  });

  it("warns and schedules nothing for a requirement with no teacher", async () => {
    const result = await generateTimetableViaCpSat(minimalInput({ teacherAssignments: [] }));
    expect(result.success).toBe(true);
    expect(result.slots).toHaveLength(0);
    expect(result.warnings.some((w) => w.includes("No teacher assigned"))).toBe(true);
    expect(result.stats.classesNotScheduled).toBe(1);
  });

  it("returns an empty timetable with a warning when the template has no lesson periods", async () => {
    const input = minimalInput();
    input.config.templateColumns = [];
    const result = await generateTimetableViaCpSat(input);
    expect(result.success).toBe(true);
    expect(result.slots).toEqual([]);
    expect(result.warnings.join(" ")).toContain("no LESSON columns");
  });

  it("never throws on unusable input", async () => {
    const result = await generateTimetableViaCpSat(null as unknown as CpSatInput);
    expect(result.success).toBe(false);
    expect(result.errors.length).toBeGreaterThan(0);
  });
});

describe("isSolverHealthy", () => {
  it("is always true — the generator is built in", async () => {
    await expect(isSolverHealthy(1000)).resolves.toBe(true);
  });
});
