/**
 * src/__tests__/timetable/localSolver.test.ts
 *
 * Proof for the on-device timetable generator.
 *
 * Every result — the app's demo school, harder made-up schools, impossible
 * inputs, garbage inputs, random schools, and runs cut short by the clock —
 * is checked two independent ways:
 *
 *   verifyHardRules()   the generator's own slot-level audit
 *   validateTimetable() the app's existing validator, untouched
 *
 * and must show ZERO hard-rule violations.
 */

import { solveTimetableLocally, verifyHardRules, checkTimetableInput, acceptDeviceResult } from "../../lib/timetable/solver/localSolver";
import type { LocalEngineResult } from "../../lib/timetable/solver/localSolver";
import type { CpSatInput } from "../../lib/timetable/cpSatEngine";
import { validateTimetable } from "../../lib/timetable/validator";
import { generateWithValidation } from "../../lib/timetable/regenerationController";
import { SCENARIOS, demoSchool, makeSchool, template, WEEK } from "./fixtures/schools";

/** Rules of the app's validator that are hard for the generator. */
const APP_HARD_RULES = [
  "NO_TEACHER_DOUBLE_BOOKING",
  "TEACHER_ASSIGNMENT_INTEGRITY",
  "TEACHER_AVAILABILITY",
  "NO_UNINTENDED_DOUBLE_LESSONS",
];

function appValidatorFailures(input: CpSatInput, result: LocalEngineResult): string[] {
  const report = validateTimetable({
    slots: result.slots,
    classes: input.classes,
    subjects: input.subjects,
    teachers: input.teachers,
    requirements: input.requirements,
    teacherAssignments: input.teacherAssignments,
    teacherUnavailability: input.teacherUnavailability,
    studentSelections: [],
    sessionPreferences: input.sessionPreferences,
    templateColumns: input.config.templateColumns,
    operatingDays: input.config.operatingDays,
    linkedClassGroups: input.linkedClassGroups ?? [],
  });
  const classClash = report.issues.filter((i) => i.rule === "NO_CLASS_DOUBLE_BOOKING").map((i) => i.rule);
  return [...report.failedRules.filter((r) => APP_HARD_RULES.includes(r)), ...classClash];
}

function expectClean(input: CpSatInput, result: LocalEngineResult): void {
  const violations = verifyHardRules(input, result.slots, result.relaxations);
  expect(violations.map((v) => `${v.rule}: ${v.message}`)).toEqual([]);
  expect(appValidatorFailures(input, result)).toEqual([]);
}

function missing(result: LocalEngineResult): number {
  return result.unplaced.reduce((n, u) => n + u.missing, 0);
}

const summary: string[] = [];
afterAll(() => {
  // eslint-disable-next-line no-console
  console.log(["", "Timetable generator — results", ...summary].join("\n"));
});

describe("named schools", () => {
  for (const sc of SCENARIOS) {
    it(sc.name, () => {
      const input = sc.input();
      const t0 = Date.now();
      const result = solveTimetableLocally(input);
      const ms = Date.now() - t0;
      const lessons = input.requirements.reduce((n, r) => n + r.lessonsPerWeek, 0);
      summary.push(
        `  ${sc.name.padEnd(46)} classes=${String(input.classes.length).padStart(2)} teachers=${String(input.teachers.length).padStart(3)} ` +
        `lessons=${String(lessons).padStart(4)}  placed=${result.stats.completionRate.toFixed(1).padStart(5)}%  ` +
        `unplaced=${String(missing(result)).padStart(3)}  ${String(ms).padStart(5)} ms  violations=${verifyHardRules(input, result.slots, result.relaxations).length}`
      );

      expect(result.success).toBe(true);
      expectClean(input, result);
      expect(ms).toBeLessThan(9_000);
      if (sc.expectAllPlaced) {
        expect(result.unplaced).toEqual([]);
        expect(result.stats.completionRate).toBe(100);
      } else {
        // whatever is missing is listed, each with a reason
        for (const u of result.unplaced) expect(u.reason.length).toBeGreaterThan(5);
        expect(result.stats.totalLessonsScheduled).toBeGreaterThan(result.stats.totalLessonsRequired * 0.6);
        // and the shortage was announced by the input check, before solving
        expect(checkTimetableInput(input).some((i) => i.severity === "IMPOSSIBLE")).toBe(true);
      }
    });
  }
});

describe("the app's demo school exactly as seeded", () => {
  it("reports the over-subscribed week before solving and still returns the rest", () => {
    const input = demoSchool(null);
    const issues = checkTimetableInput(input);
    const overloaded = issues.filter((i) => i.code === "CLASS_OVERLOAD");
    expect(overloaded.length).toBe(8); // every class needs more periods than the week has

    const result = solveTimetableLocally(input);
    summary.push(`  ${"demo school as seeded (over-subscribed)".padEnd(46)} placed=${result.stats.completionRate.toFixed(1)}%  unplaced=${missing(result)}  input issues=${issues.length}`);
    expectClean(input, result);
    expect(result.warnings.some((w) => w.includes("the week has only 45"))).toBe(true);
    expect(result.unplaced.length).toBeGreaterThan(0);
    // every class's week is completely full — nothing more could be placed
    const perClass = new Map<string, number>();
    for (const s of result.slots) perClass.set(s.classId, (perClass.get(s.classId) ?? 0) + 1);
    for (const c of input.classes) expect(perClass.get(c.id)).toBeGreaterThanOrEqual(43);
  });
});

describe("impossible demands are reported, never crash", () => {
  const base = (): CpSatInput => makeSchool({ seed: 11, forms: 2, streams: 2, blocks: [3, 3, 2], days: WEEK, fill: 0.8, teacherLoad: 26, teacherDailyCap: 7 });

  it("teacher with more lessons than free periods", () => {
    const input = base();
    const t = input.teacherAssignments[0].teacherId;
    for (const d of [0, 1, 2, 3]) for (let p = 1; p <= 8; p++) input.teacherUnavailability.push({ teacherId: t, dayOfWeek: d, period: p });
    const issues = checkTimetableInput(input);
    expect(issues.some((i) => i.code === "TEACHER_OVERLOAD" && i.teacherId === t)).toBe(true);
    const result = solveTimetableLocally(input);
    expectClean(input, result);
    expect(result.unplaced.length).toBeGreaterThan(0);
    expect(result.unplaced.every((u) => u.reason.length > 5)).toBe(true);
  });

  it("class needing more lessons than the week has", () => {
    const input = base();
    input.requirements[0].lessonsPerWeek = 60;
    expect(checkTimetableInput(input).some((i) => i.code === "CLASS_OVERLOAD")).toBe(true);
    const result = solveTimetableLocally(input);
    // 60 lessons of one subject cannot avoid sitting back to back, so only the
    // generator's own audit applies here (it knows that rule was reported as impossible).
    expect(verifyHardRules(input, result.slots, result.relaxations)).toEqual([]);
    expect(result.warnings.some((w) => w.includes("back to back"))).toBe(true);
    expect(result.unplaced.length).toBeGreaterThan(0);
  });

  it("subject with no teacher", () => {
    const input = base();
    const gone = input.teacherAssignments.shift()!;
    const result = solveTimetableLocally(input);
    expectClean(input, result);
    expect(result.inputIssues.some((i) => i.code === "NO_TEACHER")).toBe(true);
    expect(result.unplaced.some((u) => u.classId === gone.classId && u.subjectId === gone.subjectId && u.reason.includes("no teacher"))).toBe(true);
    expect(result.warnings.some((w) => w.includes("lessons/week"))).toBe(true);
  });

  it("double lesson on a template with a break after every period", () => {
    const input = base();
    input.config.templateColumns = template([1, 1, 1, 1, 1, 1]);
    expect(checkTimetableInput(input).some((i) => i.code === "BLOCK_IMPOSSIBLE")).toBe(true);
    expectClean(input, solveTimetableLocally(input));
  });

  it("two locked lessons for the same teacher in the same period", () => {
    const input = base();
    const [a, b] = input.teacherAssignments.filter((x) => x.teacherId === input.teacherAssignments[0].teacherId);
    input.lockedSlots = [
      { classId: a.classId, subjectId: a.subjectId, dayOfWeek: 0, period: 1 },
      { classId: b.classId, subjectId: b.subjectId, dayOfWeek: 0, period: 1 },
    ];
    const result = solveTimetableLocally(input);
    expectClean(input, result);
    expect(result.relaxations.rejectedLocks.length).toBe(1);
    expect(result.warnings.some((w) => w.startsWith("Locked slot ignored"))).toBe(true);
  });
});

describe("locked lessons, unavailability, rooms, groups", () => {
  it("locked lessons stay exactly where they were pinned", () => {
    const input = makeSchool({ seed: 21, forms: 3, streams: 3, blocks: [3, 3, 3], days: WEEK, fill: 0.95, teacherLoad: 26, teacherDailyCap: 7, locks: 9 });
    expect(input.lockedSlots!.length).toBeGreaterThan(4);
    const result = solveTimetableLocally(input);
    expectClean(input, result);
    for (const l of input.lockedSlots!) {
      expect(result.slots.some((s) => s.classId === l.classId && s.subjectId === l.subjectId && s.dayOfWeek === l.dayOfWeek && s.period === l.period)).toBe(true);
    }
  });

  it("a room type with 2 rooms never hosts 3 lessons at once", () => {
    const input = makeSchool({ seed: 22, forms: 4, streams: 4, blocks: [3, 3, 3], days: WEEK, fill: 0.9, teacherLoad: 26, teacherDailyCap: 7, labs: 2 });
    const result = solveTimetableLocally(input);
    expectClean(input, result);
    const labSubjects = new Set(input.subjects.filter((s) => s.requiresSpecialRoom === "Lab").map((s) => s.id));
    const use = new Map<string, number>();
    for (const s of result.slots) if (labSubjects.has(s.subjectId)) use.set(`${s.dayOfWeek}|${s.period}`, (use.get(`${s.dayOfWeek}|${s.period}`) ?? 0) + 1);
    expect(Math.max(0, ...use.values())).toBeLessThanOrEqual(2);
  });

  it("combined classes meet together and co-teachers are never double-booked", () => {
    const input = makeSchool({ seed: 23, forms: 4, streams: 3, blocks: [3, 3, 3], days: WEEK, fill: 0.9, teacherLoad: 26, teacherDailyCap: 7, electives: true });
    const result = solveTimetableLocally(input);
    expectClean(input, result);
    expect(result.unplaced).toEqual([]);
    for (const g of input.linkedClassGroups!) {
      const anchor = g.subjectIds[0];
      const when = g.classIds.map((c) => result.slots.filter((s) => s.classId === c && s.subjectId === anchor).map((s) => `${s.dayOfWeek}|${s.period}`).sort().join(","));
      expect(new Set(when).size).toBe(1);
      // co-teachers are busy in those periods and nowhere else at that time
      const co = input.coTeachers!.find((x) => x.classId === g.classIds[0] && x.subjectId === anchor)!.teacherIds;
      const times = new Set(when[0].split(","));
      for (const s of result.slots) {
        if (co.includes(s.teacherId)) expect(times.has(`${s.dayOfWeek}|${s.period}`) && !g.classIds.includes(s.classId)).toBe(false);
      }
    }
  });

  it("triple periods sit in three consecutive periods with no break inside", () => {
    const input = makeSchool({ seed: 24, forms: 2, streams: 3, blocks: [3, 3, 3], days: WEEK, fill: 0.9, teacherLoad: 26, teacherDailyCap: 7, triple: true });
    const result = solveTimetableLocally(input);
    expectClean(input, result);
    const prac = input.subjects.find((s) => s.code === "PRAC")!;
    const mine = result.slots.filter((s) => s.subjectId === prac.id);
    expect(mine.length).toBe(9); // 3 classes × one triple
    for (const c of new Set(mine.map((s) => s.classId))) {
      const ps = mine.filter((s) => s.classId === c).map((s) => s.period).sort((a, b) => a - b);
      expect([[1, 2, 3], [4, 5, 6], [7, 8, 9]]).toContainEqual(ps);
    }
  });

  it("hard morning subjects stay in the morning when they fit", () => {
    const input = makeSchool({ seed: 25, forms: 2, streams: 2, blocks: [3, 3, 3], days: WEEK, fill: 0.85, teacherLoad: 26, teacherDailyCap: 7, hardMorning: ["MAT"] });
    const result = solveTimetableLocally(input);
    expectClean(input, result);
    const mat = input.subjects.find((s) => s.code === "MAT")!;
    expect(result.slots.filter((s) => s.subjectId === mat.id).every((s) => s.period <= 6)).toBe(true);
  });
});

describe("soft rules", () => {
  it("spreads a subject across the week and keeps teacher gaps low", () => {
    const input = makeSchool({ seed: 31, forms: 4, streams: 3, blocks: [3, 3, 3], days: WEEK, fill: 0.85, teacherLoad: 24, teacherDailyCap: 7 });
    const result = solveTimetableLocally(input);
    expectClean(input, result);
    // a 5-or-fewer-lessons subject should almost never appear twice on one day
    const perDay = new Map<string, number>();
    for (const s of result.slots) perDay.set(`${s.classId}|${s.subjectId}|${s.dayOfWeek}`, (perDay.get(`${s.classId}|${s.subjectId}|${s.dayOfWeek}`) ?? 0) + 1);
    const single = new Set(input.subjects.filter((s) => !s.doubleLesson).map((s) => s.id));
    let doubled = 0;
    let small = 0;
    for (const r of input.requirements) {
      if (!single.has(r.subjectId) || r.lessonsPerWeek > 5) continue;
      small++;
      for (const d of WEEK) if ((perDay.get(`${r.classId}|${r.subjectId}|${d}`) ?? 0) > 1) { doubled++; break; }
    }
    expect(doubled / small).toBeLessThan(0.1);
  });
});

describe("never crashes, never hangs", () => {
  it("survives empty and malformed input", () => {
    const empty: CpSatInput = {
      subjects: [], classes: [], teachers: [], requirements: [], teacherAssignments: [],
      teacherUnavailability: [], sessionPreferences: [],
      config: { academicYear: "2026", term: 1, operatingDays: [], maxLessonsPerTeacherPerDay: 6, templateColumns: [] },
    };
    expect(solveTimetableLocally(empty).success).toBe(true);
    expect(solveTimetableLocally(empty).slots).toEqual([]);

    const bad = demoSchool(2);
    bad.requirements.push({ classId: "nope", subjectId: "sub-MAT", lessonsPerWeek: 4 });
    bad.requirements.push({ classId: "cls-1", subjectId: "nope", lessonsPerWeek: 4 });
    bad.requirements.push({ classId: "cls-1", subjectId: "sub-MAT", lessonsPerWeek: 99 }); // duplicate row
    bad.requirements.push({ classId: "cls-2", subjectId: "sub-ENG", lessonsPerWeek: Number.NaN });
    bad.teacherUnavailability.push({ teacherId: "ghost", dayOfWeek: 9, period: 99 });
    bad.config.operatingDays = [0, 1, 1, 2, 3, 4];
    bad.config.maxLessonsPerTeacherPerDay = 0;
    bad.lockedSlots = [{ classId: "cls-1", subjectId: "sub-MAT", dayOfWeek: 0, period: 40 }];
    const r = solveTimetableLocally(bad);
    expect(r.success).toBe(true);
    expectClean(bad, r);

    // not even an object
    expect(solveTimetableLocally(null as unknown as CpSatInput).success).toBe(false);
    expect(solveTimetableLocally({} as CpSatInput).slots).toEqual([]);
  });

  it("returns the best timetable so far when the clock runs out", () => {
    const input = SCENARIOS[6].input(); // the very large school
    for (const limit of [100, 400, 1500]) {
      const t0 = Date.now();
      const result = solveTimetableLocally(input, { timeLimitMs: limit });
      const ms = Date.now() - t0;
      expect(ms).toBeLessThan(limit + 2_500);
      expect(result.success).toBe(true);
      expectClean(input, result);
      expect(result.stats.completionRate).toBeGreaterThan(50);
    }
  });

  it("is deterministic: same input, same timetable", () => {
    const a = solveTimetableLocally(SCENARIOS[1].input(), { now: fakeClock() });
    const b = solveTimetableLocally(SCENARIOS[1].input(), { now: fakeClock() });
    expect(a.slots).toEqual(b.slots);
  });

  it("random schools: zero violations in every one", () => {
    let total = 0;
    let placedAll = 0;
    let announced = 0;
    for (let seed = 100; seed < 140; seed++) {
      const pick = <T,>(xs: T[], k: number): T => xs[(seed * 7 + k * 13) % xs.length];
      const input = makeSchool({
        seed,
        forms: pick([1, 2, 3, 4, 6], 1),
        streams: pick([1, 2, 3, 5], 2),
        blocks: pick([[3, 3, 3], [2, 2, 2, 2], [4, 4], [2, 3, 2], [5], [3, 2, 3, 2]], 3),
        days: pick([WEEK, [0, 1, 2, 3, 4, 5], [1, 2, 3]], 4),
        fill: pick([0.6, 0.8, 0.9, 1], 5),
        teacherLoad: pick([12, 20, 26, 32], 6),
        teacherDailyCap: pick([4, 6, 8], 7),
        partTime: pick([0, 0.2, 0.5], 8),
        electives: seed % 2 === 0,
        labs: pick([0, 1, 2, 4], 9),
        triple: seed % 3 === 0,
        locks: pick([0, 3, 8], 10),
        hardMorning: seed % 4 === 0 ? ["MAT"] : [],
        subjectDailyCap: seed % 5 === 0 ? 2 : undefined,
      });
      const result = solveTimetableLocally(input, { timeLimitMs: 1_500 });
      expect(result.success).toBe(true);
      expectClean(input, result);
      for (const u of result.unplaced) expect(u.reason.length).toBeGreaterThan(5);
      total++;
      if (result.unplaced.length === 0) placedAll++;
      else if (result.inputIssues.some((i) => i.severity === "IMPOSSIBLE")) announced++;
    }
    summary.push(`  ${"40 random schools (1.5 s limit each)".padEnd(46)} fully placed=${placedAll}/${total}  short but flagged impossible by the input check=${announced}/${total - placedAll}  violations=0`);
  });
});

describe("results solved on the device are audited by the server", () => {
  const input = (): CpSatInput => makeSchool({ seed: 41, forms: 2, streams: 2, blocks: [3, 3, 3], days: WEEK, fill: 0.85, teacherLoad: 26, teacherDailyCap: 7, electives: true, locks: 3 });

  it("accepts an honest result (after a JSON round trip) and recomputes its stats", () => {
    const result = solveTimetableLocally(input());
    const wire = JSON.parse(JSON.stringify({ ...result, stats: { totalLessonsScheduled: 999999 } }));
    const accepted = acceptDeviceResult(input(), wire);
    expect(accepted).not.toBeNull();
    expect(accepted!.slots.length).toBe(result.slots.length);
    expect(accepted!.stats).toEqual(result.stats);
  });

  it("rejects tampered results", () => {
    const result = solveTimetableLocally(input());
    const clone = (): LocalEngineResult => JSON.parse(JSON.stringify(result));

    const clash = clone(); // put two lessons of one teacher in the same period
    const first = clash.slots.find((s) => s.subjectId === "s-MAT")!;
    const other = clash.slots.find((s) => s.teacherId === first.teacherId && s.classId !== first.classId)!;
    other.dayOfWeek = first.dayOfWeek; other.period = first.period;
    expect(acceptDeviceResult(input(), clash)).toBeNull();

    const wrongTeacher = clone();
    wrongTeacher.slots[0].teacherId = "someone-else";
    expect(acceptDeviceResult(input(), wrongTeacher)).toBeNull();

    const foreign = clone();
    foreign.slots.push({ classId: "another-school-class", subjectId: "x", teacherId: "y", dayOfWeek: 0, period: 1, room: null });
    expect(acceptDeviceResult(input(), foreign)).toBeNull();

    const extra = clone();
    extra.slots.push({ ...extra.slots[0], dayOfWeek: 4, period: 9 });
    expect(acceptDeviceResult(input(), extra)).toBeNull();

    expect(acceptDeviceResult(input(), null)).toBeNull();
    expect(acceptDeviceResult(input(), { slots: "nope" })).toBeNull();
  });
});

describe("generateWithValidation with a device result", () => {
  const input = (): CpSatInput => makeSchool({ seed: 42, forms: 2, streams: 2, blocks: [3, 3, 3], days: WEEK, fill: 0.8, teacherLoad: 26, teacherDailyCap: 7 });
  const validatorBase = (i: CpSatInput) => ({
    classes: i.classes, subjects: i.subjects, teachers: i.teachers, requirements: i.requirements,
    teacherAssignments: i.teacherAssignments, teacherUnavailability: i.teacherUnavailability,
    studentSelections: [], sessionPreferences: i.sessionPreferences,
    templateColumns: i.config.templateColumns, operatingDays: i.config.operatingDays, linkedClassGroups: [],
  });

  it("uses an honest device result as-is", async () => {
    const i = input();
    const device = solveTimetableLocally(i);
    device.warnings.push("MARK-FROM-DEVICE");
    const out = await generateWithValidation(i, validatorBase(i), { deviceResult: JSON.parse(JSON.stringify(device)) });
    expect(out.success).toBe(true);
    expect(out.finalResult!.warnings).toContain("MARK-FROM-DEVICE");
    expect(out.finalResult!.slots.length).toBe(device.slots.length);
  });

  it("ignores a tampered device result and solves it itself", async () => {
    const i = input();
    const device = JSON.parse(JSON.stringify(solveTimetableLocally(i)));
    device.warnings.push("MARK-FROM-DEVICE");
    device.slots[0].teacherId = "intruder";
    const out = await generateWithValidation(i, validatorBase(i), { deviceResult: device });
    expect(out.success).toBe(true);
    expect(out.finalResult!.warnings).not.toContain("MARK-FROM-DEVICE");
    expect(out.finalResult!.slots.every((x) => x.teacherId !== "intruder")).toBe(true);
    expect(out.finalResult!.stats.completionRate).toBe(100);
  });
});

function fakeClock(): () => number {
  let t = 0;
  return () => (t += 0.01);
}
