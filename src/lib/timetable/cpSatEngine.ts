/**
 * src/lib/timetable/cpSatEngine.ts
 *
 * Integration point between the timetable module and the timetable generator.
 *
 * The generator used to be a Python OR-Tools (CP-SAT) microservice reached
 * over HTTP. It is now a pure-TypeScript constraint solver
 * (./solver/core.ts + ./solver/localSolver.ts) that runs in-process — in a
 * Web Worker on the user's device, or on the server as a fallback — with no
 * network calls.
 *
 * The exported names, the input type (CpSatInput) and the output type
 * (EngineResult) are unchanged, so the validator, regenerationController and
 * API routes work exactly as before. The file keeps its historical name for
 * that reason.
 */

import type {
  EngineSubject,
  EngineClass,
  EngineTeacher,
  SubjectRequirement,
  TeacherAssignment,
  TeacherUnavailabilitySlot,
  SessionPreference,
  TemplateColumn,
  EngineResult,
} from "./deterministicEngine";
import { solveTimetableLocally } from "./solver/localSolver";

// ─── Public input type ──────────────────────────────────────────────────────

/**
 * A group of classes that must all have their shared elective subjects
 * scheduled at the same (dayOfWeek, period).  Populated from ElectiveGroup
 * records before calling the solver.
 */
export type LinkedClassGroup = {
  /** Subject IDs from ElectiveGroupMember rows */
  subjectIds: string[];
  /** Class IDs in scope for the group (derived from scopeForm / scopeStreams) */
  classIds: string[];
};

/**
 * A single slot that must appear unchanged in the solver output.
 * The solver fixes these positions before placing anything else.
 */
export type LockedSlotPin = {
  classId: string;
  subjectId: string;
  dayOfWeek: number;
  /** 1-based among LESSON columns */
  period: number;
};

export type CpSatInput = {
  subjects: Array<
    EngineSubject & {
      /** Periods per lesson (1–3). Overrides doubleLesson; 3 = triple period. */
      periodsPerLesson?: number;
      /** Hard cap on lessons of this subject per class per day. */
      maxLessonsPerDay?: number;
    }
  >;
  classes: EngineClass[];
  teachers: EngineTeacher[];
  requirements: SubjectRequirement[];
  teacherAssignments: TeacherAssignment[];
  teacherUnavailability: TeacherUnavailabilitySlot[];
  sessionPreferences: SessionPreference[];
  config: {
    academicYear: string;
    term: number;
    operatingDays: number[];
    maxLessonsPerTeacherPerDay: number;
    templateColumns: TemplateColumn[];
  };
  /**
   * Passed through from the API routes for the post-generation validator.
   * The solver itself does not use student selections directly — it only
   * schedules (class, subject, teacher) triples.
   */
  studentSelections?: Array<{
    studentId: string;
    classId: string;
    subjectId: string;
  }>;
  /** Upper bound on solve time (seconds). The local solver never uses more than ~6 s. */
  timeLimitSeconds?: number;
  /**
   * Hard co-scheduling groups built from ElectiveGroup records.
   * Every class in classIds must have every subject in subjectIds at the same
   * (dayOfWeek, period).  Omit or pass [] if there are no elective groups.
   */
  linkedClassGroups?: LinkedClassGroup[];
  /**
   * Maximum number of consecutive lessons a class may have in a row on the
   * same day.  Defaults to 2.  The limit is kept wherever the class's lessons
   * can fit under it; where they cannot, it is raised for that class and the
   * result says so.  0 = no limit.
   */
  maxConsecutiveLessons?: number;
  /**
   * When true (default) two separate lessons of a single-period subject are
   * never placed back to back for a class.
   */
  preventUnintendedDoubles?: boolean;
  /**
   * Slots that must appear unchanged in the output (fixed lessons, on top of
   * `requirements`).
   */
  lockedSlots?: LockedSlotPin[];
  /**
   * Slots from a previous timetable version used as a soft stability bias.
   */
  previousSlots?: LockedSlotPin[];
  /**
   * Extra teachers who teach alongside the assigned teacher whenever
   * (classId, subjectId) is taught — a split class, or an elective group whose
   * other subjects run in the same period. They are kept free of clashes and
   * unavailability exactly like the assigned teacher.
   */
  coTeachers?: Array<{ classId: string; subjectId: string; teacherIds: string[] }>;
  /**
   * Room inventory by type. A subject whose requiresSpecialRoom equals `type`
   * then needs one of these rooms. Types that are not listed are unlimited.
   */
  rooms?: Array<{
    type: string;
    count: number;
    names?: string[];
    /** roomIndex omitted = every room of the type. period is 1-based. */
    unavailable?: Array<{ dayOfWeek: number; period: number; roomIndex?: number }>;
  }>;
  /** Hard cap on lessons of one subject per class per day (all subjects). */
  maxLessonsPerSubjectPerDay?: number;
  /** Per-teacher daily cap, overriding config.maxLessonsPerTeacherPerDay. */
  teacherDailyCaps?: Record<string, number>;
};

// ─── Health ─────────────────────────────────────────────────────────────────

/**
 * The generator is part of the app now, so it is always available.
 * Kept so existing callers need no change.
 */
export async function isSolverHealthy(_timeoutMs = 3_000): Promise<boolean> {
  return true;
}

// ─── Main export ────────────────────────────────────────────────────────────

/**
 * Generate a timetable. Same signature as before; solved locally with no
 * network call. Never throws: a failure comes back as
 * { success: false, errors: [...] }.
 */
export async function generateTimetableViaCpSat(
  input: CpSatInput
): Promise<EngineResult> {
  return solveTimetableLocally(input);
}
