/**
 * src/lib/timetable/solver/localSolver.ts
 *
 * The app-facing side of the on-device timetable generator.
 *
 *   solveTimetableLocally(input)  CpSatInput → EngineResult (same shapes the
 *                                 old CP-SAT client used), solved by ./core
 *   checkTimetableInput(input)    impossible demands, found before solving
 *   verifyHardRules(input, slots) independent hard-rule audit of a result
 *   acceptDeviceResult(input, x)  server-side gate for a result computed on
 *                                 the user's device
 *
 * Pure TypeScript: type-only imports from the rest of the app, no network,
 * no DOM, no Node APIs. Safe to bundle into a Web Worker.
 */

import type { CpSatInput } from "../cpSatEngine";
import type { EngineResult, GeneratedSlot } from "../deterministicEngine";
import { solveCore, type CoreCourse, type CoreLesson, type CoreProblem, type CoreResource, type CoreRoomPool } from "./core";

// ─── Public types ────────────────────────────────────────────────────────────

export type InputIssue = {
  severity: "IMPOSSIBLE" | "WARNING";
  code: string;
  message: string;
  classId?: string;
  subjectId?: string;
  teacherId?: string;
};

export type UnplacedLesson = {
  classId: string;
  className: string;
  subjectId: string;
  subjectCode: string;
  teacherName: string;
  /** Lessons (or blocks) still missing / required. */
  missing: number;
  required: number;
  unit: string;
  reason: string;
};

export type Relaxations = {
  /** teacherId → daily cap actually used (only when above the configured cap). */
  teacherDailyCap: Record<string, number>;
  /** classId → consecutive-lesson limit actually used (only when raised). */
  classMaxRun: Record<string, number>;
  /** "classId|subjectId|day|period" pins that could not be honoured. */
  rejectedLocks: string[];
};

export type LocalEngineResult = EngineResult & {
  unplaced: UnplacedLesson[];
  inputIssues: InputIssue[];
  relaxations: Relaxations;
  solver: {
    engine: "local"; elapsedMs: number; iterations: number; timedOut: boolean;
    phaseMs?: { setup: number; construct: number; repair: number; polish: number };
    stuckAfterConstruct?: number; softCost?: number;
  };
};

export type HardRuleViolation = { rule: string; message: string; slots: number[] };

export type SolveOptions = {
  /** Wall-clock budget. Default 6 s (never more than input.timeLimitSeconds). */
  timeLimitMs?: number;
  now?: () => number;
  seed?: number;
};

export const DEFAULT_TIME_LIMIT_MS = 6_000;

// ─── Model ───────────────────────────────────────────────────────────────────

type Pair = {
  key: string;
  classId: string;
  subjectId: string;
  need: number; // lessons (blocks) per week
  dur: number; // periods per lesson
  teacherId: string | null;
  co: string[]; // co-teachers (split class / elective fan-out)
  root: string; // pooled-group id
  course: number;
  noAdjacent: boolean;
  capPerDay: number; // periods; 0 = none
};

type LessonMeta = { pairs: Pair[]; locked: boolean; lockPeriods?: number };

type Model = {
  P: number;
  days: number[];
  dayIndex: Map<number, number>;
  breakAfter: boolean[];
  sessions: string[];
  pairs: Map<string, Pair>;
  pairList: Pair[];
  problem: CoreProblem;
  meta: LessonMeta[];
  issues: InputIssue[];
  teacherCap: Map<string, number>;
  configuredTeacherCap: Map<string, number>;
  classRun: Map<string, number>;
  configuredRun: number;
  unavailable: Set<string>; // "teacherId|day|period"
  lockKeys: string[]; // "classId|subjectId|day|period"
  lockLessons: Array<{ lesson: number; keys: string[] }>;
  resourceIds: string[];
  roomNames: Map<number, string>;
  roomCapacity: Map<string, { total: number; down: Map<string, number> }>;
  className: (id: string) => string;
  subjectCode: (id: string) => string;
  teacherName: (id: string) => string;
  subjectRoom: (id: string) => string | null;
  hardSessionSubjects: Set<string>;
};

const pk = (classId: string, subjectId: string): string => `${classId}|${subjectId}`;

function intOr(v: unknown, fallback: number): number {
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? Math.floor(n) : fallback;
}

function unitName(dur: number): string {
  return dur === 1 ? "lesson" : dur === 2 ? "double-block" : dur === 3 ? "triple-block" : `${dur}-period block`;
}

function buildModel(input: CpSatInput): Model {
  const issues: InputIssue[] = [];
  const cfg = input.config ?? ({} as CpSatInput["config"]);

  const lessonCols = (cfg.templateColumns ?? [])
    .filter((c) => c && c.slotType === "LESSON")
    .sort((a, b) => a.position - b.position);
  const P = lessonCols.length;
  const breakAfter: boolean[] = [];
  for (let i = 0; i + 1 < P; i++) breakAfter.push(lessonCols[i + 1].position !== lessonCols[i].position + 1);
  const sessions = lessonCols.map((c) => String(c.session));

  const days: number[] = [];
  for (const d of cfg.operatingDays ?? []) if (Number.isInteger(d) && !days.includes(d)) days.push(d);
  const dayIndex = new Map(days.map((d, i) => [d, i]));
  const D = days.length;
  const S = D * P;

  if (P === 0) issues.push({ severity: "IMPOSSIBLE", code: "NO_PERIODS", message: "Template has no LESSON columns — nothing to schedule" });
  if (D === 0) issues.push({ severity: "IMPOSSIBLE", code: "NO_DAYS", message: "No operating days configured — nothing to schedule" });

  const classById = new Map((input.classes ?? []).map((c) => [c.id, c]));
  const subjectById = new Map((input.subjects ?? []).map((s) => [s.id, s]));
  const teacherById = new Map((input.teachers ?? []).map((t) => [t.id, t]));
  const className = (id: string): string => classById.get(id)?.name ?? id;
  const subjectCode = (id: string): string => subjectById.get(id)?.code ?? id;
  const teacherName = (id: string): string => teacherById.get(id)?.name ?? id;
  const subjectRoom = (id: string): string | null => subjectById.get(id)?.requiresSpecialRoom ?? null;

  const durOf = (subjectId: string): number => {
    const s = subjectById.get(subjectId) as (typeof input.subjects)[number] | undefined;
    const explicit = intOr(s?.periodsPerLesson, 0);
    if (explicit >= 1) return Math.min(explicit, Math.max(1, P));
    return s?.doubleLesson ? 2 : 1;
  };

  // ── Assignments, co-teachers, unavailability ──────────────────────────────
  const assignment = new Map<string, string>();
  for (const a of input.teacherAssignments ?? []) {
    if (a && a.teacherId && !assignment.has(pk(a.classId, a.subjectId))) assignment.set(pk(a.classId, a.subjectId), a.teacherId);
  }
  const coMap = new Map<string, string[]>();
  for (const c of input.coTeachers ?? []) {
    if (!c) continue;
    const list = coMap.get(pk(c.classId, c.subjectId)) ?? [];
    for (const t of c.teacherIds ?? []) if (t && !list.includes(t)) list.push(t);
    coMap.set(pk(c.classId, c.subjectId), list);
  }
  const unavailable = new Set<string>();
  const unavailSlots = new Map<string, number[]>();
  for (const u of input.teacherUnavailability ?? []) {
    if (!u) continue;
    const di = dayIndex.get(u.dayOfWeek);
    if (di === undefined || !(u.period >= 1 && u.period <= P)) continue;
    const key = `${u.teacherId}|${u.dayOfWeek}|${u.period}`;
    if (unavailable.has(key)) continue;
    unavailable.add(key);
    const list = unavailSlots.get(u.teacherId) ?? [];
    list.push(di * P + (u.period - 1));
    unavailSlots.set(u.teacherId, list);
  }

  // ── Requirements → pairs ──────────────────────────────────────────────────
  const preventDoubles = input.preventUnintendedDoubles ?? true;
  const globalSubjectCap = Math.max(0, intOr(input.maxLessonsPerSubjectPerDay, 0));
  const pairs = new Map<string, Pair>();
  const pairList: Pair[] = [];
  const courses: CoreCourse[] = [];

  const resources: CoreResource[] = [];
  const resourceIds: string[] = [];
  const resIndex = new Map<string, number>();
  const resOf = (kind: "class" | "teacher", id: string): number => {
    const k = `${kind}:${id}`;
    let i = resIndex.get(k);
    if (i === undefined) {
      i = resources.length;
      resources.push({
        id,
        kind,
        name: kind === "class" ? className(id) : teacherName(id),
        unavailable: kind === "teacher" ? unavailSlots.get(id) ?? [] : [],
      });
      resourceIds.push(id);
      resIndex.set(k, i);
    }
    return i;
  };

  const makePair = (classId: string, subjectId: string, need: number): Pair => {
    const key = pk(classId, subjectId);
    const dur = durOf(subjectId);
    const teacherId = assignment.get(key) ?? null;
    const co = (coMap.get(key) ?? []).filter((t) => t !== teacherId);
    const subj = subjectById.get(subjectId) as (typeof input.subjects)[number] | undefined;
    const cap = Math.max(0, intOr(subj?.maxLessonsPerDay, globalSubjectCap));
    const pair: Pair = {
      key, classId, subjectId, need, dur, teacherId, co, root: key, course: courses.length,
      noAdjacent: preventDoubles && dur === 1,
      capPerDay: cap > 0 ? cap * dur : 0,
    };
    courses.push({
      id: key,
      label: `${subjectCode(subjectId)} for ${className(classId)}`,
      owner: resOf("class", classId),
      maxPerDay: pair.capPerDay > 0 ? pair.capPerDay : undefined,
      noAdjacent: pair.noAdjacent,
    });
    pairs.set(key, pair);
    pairList.push(pair);
    return pair;
  };

  for (const r of input.requirements ?? []) {
    if (!r) continue;
    const need = intOr(r.lessonsPerWeek, 0);
    if (need <= 0) continue;
    if (!classById.has(r.classId)) {
      issues.push({ severity: "WARNING", code: "UNKNOWN_CLASS", message: `A lesson requirement refers to a class that is not in this run (${r.classId}) — ignored.`, classId: r.classId });
      continue;
    }
    if (!subjectById.has(r.subjectId)) {
      issues.push({ severity: "WARNING", code: "UNKNOWN_SUBJECT", message: `${className(r.classId)} has a lesson requirement for an unknown subject (${r.subjectId}) — ignored.`, classId: r.classId, subjectId: r.subjectId });
      continue;
    }
    if (pairs.has(pk(r.classId, r.subjectId))) continue; // duplicate row
    const pair = makePair(r.classId, r.subjectId, Math.min(need, 10_000));
    if (!pair.teacherId) {
      issues.push({
        severity: "IMPOSSIBLE", code: "NO_TEACHER",
        message: `No teacher assigned to ${subjectCode(r.subjectId)} for ${className(r.classId)} (${need} lessons/week will be unscheduled).`,
        classId: r.classId, subjectId: r.subjectId,
      });
    }
  }

  // ── Pooled groups (linked classes share one lesson) ───────────────────────
  const parent = new Map<string, string>();
  const find = (k: string): string => {
    let x = k;
    while ((parent.get(x) ?? x) !== x) x = parent.get(x)!;
    return x;
  };
  for (const g of input.linkedClassGroups ?? []) {
    if (!g) continue;
    for (const sid of g.subjectIds ?? []) {
      let first: string | null = null;
      for (const cid of g.classIds ?? []) {
        const p = pairs.get(pk(cid, sid));
        if (!p || !p.teacherId) continue;
        if (first === null) first = find(p.key);
        else parent.set(find(p.key), first);
      }
    }
  }
  const groups = new Map<string, Pair[]>();
  for (const p of pairList) {
    p.root = find(p.key);
    if (!p.teacherId) continue;
    const list = groups.get(p.root) ?? [];
    list.push(p);
    groups.set(p.root, list);
  }

  // ── Rooms ─────────────────────────────────────────────────────────────────
  const roomPools: CoreRoomPool[] = [];
  const poolByType = new Map<string, number>();
  const roomNames = new Map<number, string>();
  const roomCapacity = new Map<string, { total: number; down: Map<string, number> }>();
  for (const rm of input.rooms ?? []) {
    if (!rm || !rm.type || poolByType.has(rm.type)) continue;
    const count = Math.max(0, Math.min(200, intOr(rm.count, rm.names?.length ?? 0)));
    const perRoom: number[][] = Array.from({ length: count }, () => []);
    const down = new Map<string, number>();
    for (const u of rm.unavailable ?? []) {
      const di = dayIndex.get(u.dayOfWeek);
      if (di === undefined || !(u.period >= 1 && u.period <= P)) continue;
      const targets = u.roomIndex === undefined ? perRoom.map((_, i) => i) : [u.roomIndex];
      for (const t of targets) {
        if (t < 0 || t >= count) continue;
        perRoom[t].push(di * P + (u.period - 1));
        const k = `${u.dayOfWeek}|${u.period}`;
        down.set(k, (down.get(k) ?? 0) + 1);
      }
    }
    const rooms: number[] = [];
    for (let i = 0; i < count; i++) {
      const idx = resources.length;
      const name = rm.names?.[i] ?? (count > 1 ? `${rm.type} ${i + 1}` : rm.type);
      resources.push({ id: `${rm.type}#${i}`, kind: "room", name, unavailable: perRoom[i] });
      resourceIds.push(`${rm.type}#${i}`);
      if (rm.names?.[i]) roomNames.set(idx, rm.names[i]);
      rooms.push(idx);
    }
    poolByType.set(rm.type, roomPools.length);
    roomPools.push({ id: rm.type, name: rm.type, rooms });
    roomCapacity.set(rm.type, { total: count, down });
  }

  // ── Session preferences / stability → per-slot cost and preferred mask ────
  const prefByCode = new Map<string, { session: string; hard: boolean }>();
  for (const p of input.sessionPreferences ?? []) {
    if (p && p.subjectCode && p.preferredSession) {
      prefByCode.set(p.subjectCode.toUpperCase(), { session: String(p.preferredSession), hard: !!p.isHard });
    }
  }
  const prev = new Set<string>();
  for (const s of input.previousSlots ?? []) if (s) prev.add(`${s.classId}|${s.subjectId}|${s.dayOfWeek}|${s.period}`);
  const hardSessionSubjects = new Set<string>();

  const slotPrefs = (pair: Pair): { cost: Int32Array | null; preferred: Uint8Array | null } => {
    const pref = prefByCode.get(subjectCode(pair.subjectId).toUpperCase());
    if (!pref && prev.size === 0) return { cost: null, preferred: null };
    const cost = new Int32Array(S);
    const preferred = pref?.hard ? new Uint8Array(S) : null;
    if (pref?.hard) hardSessionSubjects.add(pair.subjectId);
    let any = false;
    for (let di = 0; di < D; di++) {
      for (let p = 0; p + pair.dur <= P; p++) {
        const s = di * P + p;
        if (pref) {
          let miss = 0;
          for (let k = 0; k < pair.dur; k++) if (sessions[p + k] !== pref.session) miss++;
          if (miss > 0) { cost[s] += (pref.hard ? 500 : 100) * miss; any = true; }
          else if (preferred) preferred[s] = 1;
        }
        if (prev.has(`${pair.classId}|${pair.subjectId}|${days[di]}|${p + 1}`)) { cost[s] -= 2; any = true; }
      }
    }
    return { cost: any ? cost : null, preferred };
  };

  // ── Lessons ───────────────────────────────────────────────────────────────
  const lessons: CoreLesson[] = [];
  const meta: LessonMeta[] = [];
  const addLessons = (members: Pair[], wanted: number): void => {
    // more lessons than the week has periods can never be placed — do not model them
    const count = Math.min(wanted, S);
    if (count <= 0 || members.length === 0) return;
    const lead = members[0];
    const res: number[] = [];
    for (const m of members) res.push(resOf("class", m.classId));
    for (const m of members) {
      if (m.teacherId) res.push(resOf("teacher", m.teacherId));
      for (const t of m.co) res.push(resOf("teacher", t));
    }
    const type = subjectRoom(lead.subjectId);
    const pool = type ? poolByType.get(type) : undefined;
    const { cost, preferred } = slotPrefs(lead);
    const label = `${subjectCode(lead.subjectId)} for ${members.map((m) => className(m.classId)).join(" + ")}`;
    for (let i = 0; i < count; i++) {
      lessons.push({
        label, group: meta.length, resources: [...new Set(res)],
        roomPools: pool !== undefined ? [pool] : [],
        courses: members.map((m) => m.course), duration: lead.dur, cost, preferred,
      });
      meta.push({ pairs: members, locked: false });
    }
  };
  for (const members of groups.values()) {
    const sync = Math.min(...members.map((m) => m.need));
    if (members.length > 1) {
      addLessons(members, sync);
      for (const m of members) addLessons([m], m.need - sync);
    } else {
      addLessons(members, members[0].need);
    }
  }

  // ── Locked lessons (fixed, on top of the requirements) ────────────────────
  const lockKeys: string[] = [];
  const lockLessons: Array<{ lesson: number; keys: string[] }> = [];
  {
    const byDay = new Map<string, number[]>();
    for (const ls of input.lockedSlots ?? []) {
      if (!ls) continue;
      const di = dayIndex.get(ls.dayOfWeek);
      if (di === undefined || !(ls.period >= 1 && ls.period <= P) || !classById.has(ls.classId)) continue;
      const k = `${ls.classId}|${ls.subjectId}|${ls.dayOfWeek}`;
      const list = byDay.get(k) ?? [];
      if (!list.includes(ls.period)) list.push(ls.period);
      byDay.set(k, list);
    }
    for (const [k, periods] of byDay) {
      const [classId, subjectId, dayStr] = k.split("|");
      const day = Number(dayStr);
      periods.sort((a, b) => a - b);
      const pair = pairs.get(pk(classId, subjectId)) ?? (() => {
        const p = makePair(classId, subjectId, 0);
        return p;
      })();
      let i = 0;
      while (i < periods.length) {
        let len = 1;
        while (len < pair.dur && i + len < periods.length && periods[i + len] === periods[i] + len && !breakAfter[periods[i] + len - 2]) len++;
        const res = [resOf("class", classId)];
        if (pair.teacherId) res.push(resOf("teacher", pair.teacherId));
        for (const t of pair.co) res.push(resOf("teacher", t));
        const keys: string[] = [];
        for (let j = 0; j < len; j++) keys.push(`${classId}|${subjectId}|${day}|${periods[i] + j}`);
        lockKeys.push(...keys);
        lockLessons.push({ lesson: lessons.length, keys });
        const type = subjectRoom(subjectId);
        const pool = type ? poolByType.get(type) : undefined;
        lessons.push({
          label: `${subjectCode(subjectId)} for ${className(classId)} (locked)`, group: meta.length,
          resources: res, roomPools: pool !== undefined ? [pool] : [], courses: [pair.course],
          duration: len, fixed: dayIndex.get(day)! * P + (periods[i] - 1),
        });
        meta.push({ pairs: [pair], locked: true, lockPeriods: len });
        i += len;
      }
    }
  }

  // ── Demand per resource, caps, feasibility checks ─────────────────────────
  const demand = new Array<number>(resources.length).fill(0);
  const maxDur = new Array<number>(resources.length).fill(1);
  for (const le of lessons) {
    for (const r of le.resources) {
      demand[r] += le.duration;
      if (le.fixed === undefined) maxDur[r] = Math.max(maxDur[r], le.duration);
    }
  }

  // locked lessons are facts: caps can never be lower than what is already locked in
  const lockCells = new Map<number, Set<number>>();
  for (const le of lessons) {
    if (le.fixed === undefined) continue;
    for (const r of le.resources) {
      if (!lockCells.has(r)) lockCells.set(r, new Set());
      for (let k = 0; k < le.duration; k++) lockCells.get(r)!.add(le.fixed + k);
    }
  }
  const lockedDayMax = (r: number): number => {
    const cells = lockCells.get(r);
    if (!cells) return 0;
    const perDay = new Array<number>(D).fill(0);
    for (const s of cells) perDay[Math.floor(s / P)]++;
    return Math.max(0, ...perDay);
  };
  const lockedRunMax = (r: number): number => {
    const cells = lockCells.get(r);
    if (!cells) return 0;
    let best = 0;
    for (let di = 0; di < D; di++) {
      let run = 0;
      for (let p = 0; p < P; p++) {
        run = cells.has(di * P + p) ? run + 1 : 0;
        if (run > best) best = run;
      }
    }
    return best;
  };

  const baseCapRaw = intOr(cfg.maxLessonsPerTeacherPerDay, 6);
  const baseCap = baseCapRaw >= 1 ? baseCapRaw : Math.max(1, P);
  const teacherCap = new Map<string, number>();
  const configuredTeacherCap = new Map<string, number>();
  // No run limit by default: a class may fill a whole block between breaks
  // (breaks already end a run). A school can still set maxConsecutiveLessons.
  const runRaw = intOr(input.maxConsecutiveLessons, 0);
  const configuredRun = runRaw >= 1 ? runRaw : 0; // 0 = no limit
  const classRun = new Map<string, number>();

  for (let r = 0; r < resources.length; r++) {
    const res = resources[r];
    if (res.kind === "teacher") {
      const own = intOr(input.teacherDailyCaps?.[res.id], 0);
      const configured = own >= 1 ? own : baseCap;
      const blocked = new Array<number>(D).fill(0);
      for (const s of res.unavailable ?? []) blocked[Math.floor(s / Math.max(1, P))]++;
      const free = blocked.map((b) => P - b);
      const totalFree = free.reduce((a, b) => a + b, 0);
      let minCap = P;
      for (let c = 1; c <= P; c++) {
        if (free.reduce((a, f) => a + Math.min(c, f), 0) >= demand[r]) { minCap = c; break; }
      }
      const effective = Math.max(configured, Math.min(minCap, Math.max(1, P)), lockedDayMax(r));
      configuredTeacherCap.set(res.id, configured);
      teacherCap.set(res.id, effective);
      res.maxPerDay = effective;
      if (S > 0 && demand[r] > totalFree) {
        issues.push({
          severity: "IMPOSSIBLE", code: "TEACHER_OVERLOAD", teacherId: res.id,
          message: `Teacher ${res.name} has ${demand[r]} lessons/week to teach but is free for only ${totalFree} periods — ${demand[r] - totalFree} cannot be placed. Assign another teacher, reduce lessons, or remove unavailability.`,
        });
      } else if (effective > configured) {
        issues.push({
          severity: "WARNING", code: "TEACHER_CAP_RAISED", teacherId: res.id,
          message: `Teacher ${res.name} needs ${demand[r]} lessons/week across ${D} days (≥${minCap}/day) but the daily cap is ${configured} — cap raised to ${effective} for this teacher.`,
        });
      }
    } else if (res.kind === "class") {
      if (S > 0 && demand[r] > S) {
        issues.push({
          severity: "IMPOSSIBLE", code: "CLASS_OVERLOAD", classId: res.id,
          message: `${res.name} needs ${demand[r]} periods/week but the week has only ${S} — ${demand[r] - S} cannot be placed. Reduce lessons-per-week (double-lesson subjects use 2 periods each) or add periods to the template.`,
        });
      }
      if (configuredRun > 0 && P > 0) {
        let m = Math.max(configuredRun, maxDur[r], lockedRunMax(r));
        // Keep one spare period a day: a limit that only just fits forces a
        // single rigid pattern on the class and strands other lessons.
        while (m < P && D * (P - Math.floor(P / (m + 1))) < Math.min(S, demand[r] + D)) m++;
        classRun.set(res.id, m);
        res.maxRun = m;
        res.maxRunFlexible = true;
        if (m > configuredRun && demand[r] <= S) {
          issues.push({
            severity: "WARNING", code: "RUN_LIMIT_RAISED", classId: res.id,
            message: `${res.name} needs ${demand[r]} of the week's ${S} periods, which cannot fit with at most ${configuredRun} lessons in a row — the limit is ${m >= P ? "lifted" : `raised to ${m}`} for this class.`,
          });
        }
      }
    }
  }

  // blocks that can never fit, and lessons with too few possible slots
  const blockStarts = (dur: number): number => {
    let n = 0;
    for (let p = 0; p + dur <= P; p++) {
      let ok = true;
      for (let k = 0; k + 1 < dur; k++) if (breakAfter[p + k]) ok = false;
      if (ok) n++;
    }
    return n;
  };
  const seenBundle = new Set<number>();
  for (let li = 0; li < lessons.length; li++) {
    const m = meta[li];
    if (m.locked || seenBundle.has(m.pairs[0].course * 4 + (m.pairs.length > 1 ? 1 : 0))) continue;
    seenBundle.add(m.pairs[0].course * 4 + (m.pairs.length > 1 ? 1 : 0));
    const le = lessons[li];
    const lead = m.pairs[0];
    const count = lessons.filter((x, i) => meta[i].pairs === m.pairs && !meta[i].locked).length;
    const names = m.pairs.map((x) => className(x.classId)).join(", ");
    if (S > 0 && blockStarts(le.duration) === 0) {
      issues.push({
        severity: "IMPOSSIBLE", code: "BLOCK_IMPOSSIBLE", classId: lead.classId, subjectId: lead.subjectId,
        message: `${subjectCode(lead.subjectId)} for ${names} needs ${le.duration} periods in a row, but the template never has ${le.duration} lesson periods without a break between them.`,
      });
      continue;
    }
    // start slots where every teacher is available for the whole block
    let open = 0;
    const openDays = new Set<number>();
    for (let di = 0; di < D; di++) {
      for (let p = 0; p + le.duration <= P; p++) {
        let ok = true;
        for (let k = 0; k + 1 < le.duration; k++) if (breakAfter[p + k]) ok = false;
        for (const r of le.resources) {
          if (!ok) break;
          const un = resources[r].unavailable ?? [];
          for (let k = 0; k < le.duration; k++) if (un.includes(di * P + p + k)) { ok = false; break; }
        }
        if (ok) { open++; openDays.add(di); }
      }
    }
    const maxNonOverlapping = le.duration === 1 ? open : Math.min(open, openDays.size * Math.floor(P / le.duration));
    if (S > 0 && maxNonOverlapping < count) {
      const teachers = [...new Set(m.pairs.flatMap((x) => [x.teacherId, ...x.co]).filter(Boolean) as string[])].map(teacherName).join(", ");
      issues.push({
        severity: "IMPOSSIBLE", code: m.pairs.length > 1 ? "GROUP_SYNC" : "TOO_FEW_SLOTS", classId: lead.classId, subjectId: lead.subjectId,
        message: m.pairs.length > 1
          ? `Group sync: ${subjectCode(lead.subjectId)} for ${names} needs ${count} common ${unitName(le.duration)}(s) but only ${maxNonOverlapping} exist where every class's teacher is free simultaneously (teachers: ${teachers}). Reduce teacher unavailability or assign additional teachers.`
          : `${subjectCode(lead.subjectId)} for ${names}: need ${count} ${unitName(le.duration)}s but only ${maxNonOverlapping} possible positions exist for teacher ${teachers} (teacher unavailability may be too restrictive).`,
      });
    }
    if (lead.noAdjacent && count > D * Math.ceil(P / 2) && S > 0) {
      for (const x of m.pairs) { x.noAdjacent = false; courses[x.course].noAdjacent = false; }
      issues.push({
        severity: "WARNING", code: "ADJACENT_ALLOWED", classId: lead.classId, subjectId: lead.subjectId,
        message: `${subjectCode(lead.subjectId)} for ${names} has ${count} lessons/week, too many to keep them from sitting back to back — consecutive lessons are allowed for it.`,
      });
    }
  }
  // room types — by periods, and by how many whole blocks fit between breaks
  /** Most non-overlapping blocks of `dur` periods that fit in one day. */
  const blocksPerDay = (dur: number): number => {
    let n = 0;
    let seg = 1;
    for (let p = 0; p < P; p++) {
      if (p + 1 < P && !breakAfter[p]) { seg++; continue; }
      n += Math.floor(seg / dur);
      seg = 1;
    }
    return n;
  };
  for (const [type, cap] of roomCapacity) {
    const pool = poolByType.get(type)!;
    let need = 0;
    const byDur = new Map<number, number>();
    for (const le of lessons) {
      if (!le.roomPools?.includes(pool)) continue;
      need += le.duration;
      byDur.set(le.duration, (byDur.get(le.duration) ?? 0) + 1);
    }
    let have = cap.total * S;
    for (const v of cap.down.values()) have -= v;
    if (need > have) {
      issues.push({
        severity: "IMPOSSIBLE", code: "ROOM_OVERLOAD",
        message: `Room type "${type}" is needed for ${need} periods/week but its ${cap.total} room(s) offer only ${have} — ${need - have} cannot be placed.`,
      });
      continue;
    }
    for (const [dur, count] of byDur) {
      const fit = cap.total * D * blocksPerDay(dur);
      if (dur > 1 && count > fit) {
        issues.push({
          severity: "IMPOSSIBLE", code: "ROOM_OVERLOAD",
          message: `Room type "${type}" is needed for ${count} ${unitName(dur)}s/week but only ${fit} fit between the breaks in its ${cap.total} room(s) — ${count - fit} cannot be placed.`,
        });
      }
    }
  }
  // classes and teachers: whole blocks that fit between breaks
  for (let r = 0; r < resources.length; r++) {
    if (resources[r].kind === "room" || S === 0) continue;
    const byDur = new Map<number, number>();
    for (const le of lessons) if (le.duration > 1 && le.fixed === undefined && le.resources.includes(r)) byDur.set(le.duration, (byDur.get(le.duration) ?? 0) + 1);
    for (const [dur, count] of byDur) {
      const fit = D * blocksPerDay(dur);
      if (count > fit) {
        issues.push({
          severity: "IMPOSSIBLE", code: "TOO_MANY_BLOCKS",
          ...(resources[r].kind === "class" ? { classId: resources[r].id } : { teacherId: resources[r].id }),
          message: `${resources[r].name} has ${count} ${unitName(dur)}s/week but only ${fit} fit between the breaks in the day template — ${count - fit} cannot be placed.`,
        });
      }
    }
  }

  const limit = Math.min(
    DEFAULT_TIME_LIMIT_MS,
    input.timeLimitSeconds && input.timeLimitSeconds > 0 ? input.timeLimitSeconds * 1000 : DEFAULT_TIME_LIMIT_MS
  );

  return {
    P, days, dayIndex, breakAfter, sessions, pairs, pairList, meta, issues,
    teacherCap, configuredTeacherCap, classRun, configuredRun, unavailable, lockKeys, lockLessons,
    resourceIds, roomNames, roomCapacity, className, subjectCode, teacherName, subjectRoom, hardSessionSubjects,
    problem: {
      days: D, periods: P, breakAfter,
      runsCrossBreaks: true, // the app's validator counts lesson periods, ignoring breaks
      resources, roomPools, courses, lessons, timeLimitMs: limit,
    },
  };
}

// ─── Input check ─────────────────────────────────────────────────────────────

/** Impossible or risky demands in the input, found without solving. */
export function checkTimetableInput(input: CpSatInput): InputIssue[] {
  try {
    return buildModel(input).issues;
  } catch (e) {
    return [{ severity: "IMPOSSIBLE", code: "BAD_INPUT", message: `The timetable input could not be read: ${(e as Error).message}` }];
  }
}

// ─── Stats ───────────────────────────────────────────────────────────────────

function computeStats(model: Model, slots: GeneratedSlot[], classIds: string[]): EngineResult["stats"] {
  const locked = new Set(model.lockKeys);
  const placed = new Map<string, number>();
  for (const s of slots) {
    if (locked.has(`${s.classId}|${s.subjectId}|${s.dayOfWeek}|${s.period}`)) continue;
    placed.set(pk(s.classId, s.subjectId), (placed.get(pk(s.classId, s.subjectId)) ?? 0) + 1);
  }
  let required = 0;
  let scheduled = 0;
  const classNeed = new Map<string, number>();
  const classGot = new Map<string, number>();
  const classShort = new Set<string>();
  for (const p of model.pairList) {
    if (p.need <= 0) continue;
    const want = p.need * p.dur;
    const got = Math.min(want, placed.get(p.key) ?? 0);
    required += want;
    scheduled += got;
    classNeed.set(p.classId, (classNeed.get(p.classId) ?? 0) + want);
    classGot.set(p.classId, (classGot.get(p.classId) ?? 0) + got);
    if (got < want) classShort.add(p.classId);
  }
  let full = 0;
  let partial = 0;
  let none = 0;
  for (const id of classIds) {
    const need = classNeed.get(id) ?? 0;
    const got = classGot.get(id) ?? 0;
    if (need > 0 && !classShort.has(id)) full++;
    else if (got > 0) partial++;
    else none++;
  }
  return {
    totalLessonsScheduled: scheduled,
    totalLessonsRequired: required,
    completionRate: required > 0 ? Math.round((scheduled / required) * 10000) / 100 : 100,
    classesFullyScheduled: full,
    classesPartiallyScheduled: partial,
    classesNotScheduled: none,
  };
}

function emptyRelaxations(): Relaxations {
  return { teacherDailyCap: {}, classMaxRun: {}, rejectedLocks: [] };
}

function failResult(description: string): LocalEngineResult {
  return {
    success: false,
    slots: [],
    errors: [{ type: "INCOMPLETE_LESSONS", description }],
    warnings: [],
    stats: {
      totalLessonsScheduled: 0, totalLessonsRequired: 0, completionRate: 0,
      classesFullyScheduled: 0, classesPartiallyScheduled: 0, classesNotScheduled: 0,
    },
    unplaced: [], inputIssues: [], relaxations: emptyRelaxations(),
    solver: { engine: "local", elapsedMs: 0, iterations: 0, timedOut: false },
  };
}

// ─── Solve ───────────────────────────────────────────────────────────────────

/**
 * Generate a timetable on this device. Never throws and never runs past the
 * time limit; whatever could not be placed is listed in `unplaced` (and in
 * `warnings`, which the existing screens already show).
 */
export function solveTimetableLocally(input: CpSatInput, options: SolveOptions = {}): LocalEngineResult {
  try {
    return solveInner(input, options);
  } catch (e) {
    return failResult(`The timetable generator stopped unexpectedly: ${(e as Error)?.message ?? String(e)}`);
  }
}

function solveInner(input: CpSatInput, options: SolveOptions): LocalEngineResult {
  const model = buildModel(input);
  const classIds = (input.classes ?? []).map((c) => c.id);
  const warnings: string[] = model.issues.map((i) => i.message);

  if (model.P === 0 || model.days.length === 0) {
    return {
      success: true, slots: [], errors: [], warnings,
      stats: computeStats(model, [], classIds),
      unplaced: [], inputIssues: model.issues, relaxations: emptyRelaxations(),
      solver: { engine: "local", elapsedMs: 0, iterations: 0, timedOut: false },
    };
  }

  const problem = model.problem;
  if (options.timeLimitMs !== undefined) problem.timeLimitMs = options.timeLimitMs;
  if (options.now) problem.now = options.now;
  if (options.seed !== undefined) problem.seed = options.seed;
  const sol = solveCore(problem);
  const P = model.P;

  // ── slots ──
  let slots: GeneratedSlot[] = [];
  for (let li = 0; li < problem.lessons.length; li++) {
    const s = sol.start[li];
    if (s < 0) continue;
    const di = Math.floor(s / P);
    const p = s - di * P;
    const named = sol.rooms[li].length > 0 ? model.roomNames.get(sol.rooms[li][0]) : undefined;
    for (const pair of model.meta[li].pairs) {
      for (let k = 0; k < problem.lessons[li].duration; k++) {
        slots.push({
          classId: pair.classId,
          dayOfWeek: model.days[di],
          period: p + k + 1,
          subjectId: pair.subjectId,
          teacherId: pair.teacherId ?? "",
          room: named ?? model.subjectRoom(pair.subjectId),
        });
      }
    }
  }

  // ── relaxations ──
  const relaxations = emptyRelaxations();
  for (const [id, cap] of model.teacherCap) if (cap > (model.configuredTeacherCap.get(id) ?? cap)) relaxations.teacherDailyCap[id] = cap;
  for (const [id, run] of model.classRun) if (run > model.configuredRun) relaxations.classMaxRun[id] = run;
  for (const raised of sol.raisedMaxRun) {
    const res = problem.resources[raised.resource];
    if (res.kind !== "class") continue;
    relaxations.classMaxRun[res.id] = raised.to;
    warnings.push(
      `${res.name}: the limit of ${raised.from} lessons in a row was ${raised.to >= P ? "lifted" : `raised to ${raised.to}`} so that every lesson could be placed.`
    );
  }
  for (const rej of sol.fixedRejected) {
    const lock = model.lockLessons.find((x) => x.lesson === rej.lesson);
    if (lock) relaxations.rejectedLocks.push(...lock.keys);
    warnings.push(`Locked slot ignored: ${problem.lessons[rej.lesson].label.replace(" (locked)", "")} — ${rej.reason}.`);
  }
  if (sol.relaxedPreferred.length > 0) {
    const labels = [...new Set(sol.relaxedPreferred.map((l) => problem.lessons[l].label))];
    for (const label of labels.slice(0, 20)) {
      warnings.push(`${label}: could not be kept entirely in its required session — placed outside it rather than left out.`);
    }
  }

  // ── independent audit: a hard-rule breach must never leave this function ──
  const audit = verifyWithModel(model, input, slots, relaxations);
  if (audit.length > 0) {
    const drop = new Set<number>();
    for (const v of audit) for (const i of v.slots) drop.add(i);
    slots = slots.filter((_, i) => !drop.has(i));
    warnings.push(`${drop.size} lesson period(s) were removed by the final safety check: ${audit[0].message}`);
  }

  slots.sort((a, b) =>
    a.classId < b.classId ? -1 : a.classId > b.classId ? 1 :
    a.dayOfWeek - b.dayOfWeek || a.period - b.period || (a.subjectId < b.subjectId ? -1 : 1)
  );

  // ── unplaced lessons, each with its reason ──
  const reasonByCourse = new Map<number, string>();
  for (const u of sol.unplaced) {
    for (const pair of model.meta[u.lesson].pairs) if (!reasonByCourse.has(pair.course)) reasonByCourse.set(pair.course, u.reason);
  }
  const locked = new Set(model.lockKeys);
  const got = new Map<string, number>();
  for (const s of slots) {
    if (locked.has(`${s.classId}|${s.subjectId}|${s.dayOfWeek}|${s.period}`)) continue;
    got.set(pk(s.classId, s.subjectId), (got.get(pk(s.classId, s.subjectId)) ?? 0) + 1);
  }
  const unplaced: UnplacedLesson[] = [];
  for (const pair of model.pairList) {
    if (pair.need <= 0) continue;
    const placed = Math.floor((got.get(pair.key) ?? 0) / pair.dur);
    if (placed >= pair.need) continue;
    const unit = unitName(pair.dur);
    const cls = model.className(pair.classId);
    const code = model.subjectCode(pair.subjectId);
    if (!pair.teacherId) {
      unplaced.push({
        classId: pair.classId, className: cls, subjectId: pair.subjectId, subjectCode: code, teacherName: "",
        missing: pair.need, required: pair.need, unit, reason: "no teacher is assigned",
      });
      warnings.push(`${code} for ${cls}: 0/${pair.need} ${unit}s scheduled (no teacher assigned).`);
      continue;
    }
    const tname = model.teacherName(pair.teacherId);
    const reason = reasonByCourse.get(pair.course) ??
      (pair.need * pair.dur > model.P * model.days.length
        ? `the week has only ${model.P * model.days.length} periods`
        : "removed by the final safety check");
    unplaced.push({
      classId: pair.classId, className: cls, subjectId: pair.subjectId, subjectCode: code, teacherName: tname,
      missing: pair.need - placed, required: pair.need, unit, reason,
    });
    warnings.push(
      `${code} for ${cls}: scheduled ${placed}/${pair.need} ${unit}${pair.need !== 1 ? "s" : ""} (short by ${pair.need - placed}). Teacher: '${tname}'. Reason: ${reason}.`
    );
  }
  if (sol.timedOut && unplaced.length > 0) {
    warnings.push("The generator reached its time limit; the timetable above is the best found in that time.");
  }

  return {
    success: true,
    slots,
    errors: [],
    warnings,
    stats: computeStats(model, slots, classIds),
    unplaced,
    inputIssues: model.issues,
    relaxations,
    solver: {
      engine: "local", elapsedMs: Math.round(sol.elapsedMs), iterations: sol.iterations, timedOut: sol.timedOut,
      phaseMs: sol.phaseMs, stuckAfterConstruct: sol.stuckAfterConstruct, softCost: sol.softCost,
    },
  };
}

// ─── Independent hard-rule audit ─────────────────────────────────────────────

/**
 * Check a finished timetable against every hard rule, working only from the
 * input and the output slots (it shares no state with the search).
 * Returns [] when the timetable is clean.
 */
export function verifyHardRules(
  input: CpSatInput,
  slots: GeneratedSlot[],
  relaxations?: Partial<Relaxations>
): HardRuleViolation[] {
  return verifyWithModel(buildModel(input), input, slots, relaxations);
}

function verifyWithModel(
  model: Model,
  input: CpSatInput,
  slots: GeneratedSlot[],
  relaxations?: Partial<Relaxations>
): HardRuleViolation[] {
  const out: HardRuleViolation[] = [];
  const add = (rule: string, message: string, idx: number[]): void => { out.push({ rule, message, slots: idx }); };
  const P = model.P;
  const rejected = new Set(relaxations?.rejectedLocks ?? []);
  const lockSet = new Set(model.lockKeys.filter((k) => !rejected.has(k)));
  const name = (s: GeneratedSlot): string =>
    `${model.subjectCode(s.subjectId)} for ${model.className(s.classId)} (day ${s.dayOfWeek}, period ${s.period})`;

  const classAt = new Map<string, number>();
  const teacherAt = new Map<string, { root: string; idx: number }>();
  const perPairDay = new Map<string, Array<{ period: number; idx: number }>>();
  const perPair = new Map<string, number[]>();
  const teacherDay = new Map<string, Set<number>>();
  const classDay = new Map<string, Set<number>>();
  const roomAt = new Map<string, Set<string>>();
  const present = new Set<string>();

  slots.forEach((s, i) => {
    const key = `${s.classId}|${s.subjectId}|${s.dayOfWeek}|${s.period}`;
    present.add(key);
    if (!model.dayIndex.has(s.dayOfWeek) || !(Number.isInteger(s.period) && s.period >= 1 && s.period <= P)) {
      add("SLOT_OUT_OF_GRID", `${name(s)} is outside the timetable grid`, [i]);
      return;
    }
    const pair = model.pairs.get(pk(s.classId, s.subjectId));
    const isLock = lockSet.has(key);
    if (!pair || (pair.need <= 0 && !isLock)) {
      add("UNKNOWN_LESSON", `${name(s)} is not a required lesson`, [i]);
      return;
    }
    if (pair.teacherId && s.teacherId !== pair.teacherId) {
      add("WRONG_TEACHER", `${name(s)} is given to ${model.teacherName(s.teacherId)} instead of ${model.teacherName(pair.teacherId)}`, [i]);
    }

    // class in two places
    const ck = `${s.classId}|${s.dayOfWeek}|${s.period}`;
    if (classAt.has(ck)) add("CLASS_CLASH", `${model.className(s.classId)} has two lessons on day ${s.dayOfWeek} period ${s.period}`, [i]);
    else classAt.set(ck, i);

    // teacher in two places / unavailable
    for (const t of [s.teacherId, ...pair.co]) {
      if (!t) continue;
      const tk = `${t}|${s.dayOfWeek}|${s.period}`;
      if (model.unavailable.has(tk)) add("TEACHER_UNAVAILABLE", `${model.teacherName(t)} is unavailable but has ${name(s)}`, [i]);
      const seen = teacherAt.get(tk);
      if (seen && seen.root !== pair.root) add("TEACHER_CLASH", `${model.teacherName(t)} has two lessons on day ${s.dayOfWeek} period ${s.period}`, [i]);
      else if (!seen) teacherAt.set(tk, { root: pair.root, idx: i });
      const td = `${t}|${s.dayOfWeek}`;
      if (!teacherDay.has(td)) teacherDay.set(td, new Set());
      teacherDay.get(td)!.add(s.period);
    }

    const cd = `${s.classId}|${s.dayOfWeek}`;
    if (!classDay.has(cd)) classDay.set(cd, new Set());
    classDay.get(cd)!.add(s.period);

    const pd = `${pair.key}|${s.dayOfWeek}`;
    if (!perPairDay.has(pd)) perPairDay.set(pd, []);
    perPairDay.get(pd)!.push({ period: s.period, idx: i });
    if (!isLock) {
      if (!perPair.has(pair.key)) perPair.set(pair.key, []);
      perPair.get(pair.key)!.push(i);
    }

    const type = model.subjectRoom(s.subjectId);
    if (type && model.roomCapacity.has(type)) {
      const rk = `${type}|${s.dayOfWeek}|${s.period}`;
      if (!roomAt.has(rk)) roomAt.set(rk, new Set());
      roomAt.get(rk)!.add(pair.root);
    }
  });

  // no more lessons than required
  for (const [key, idx] of perPair) {
    const pair = model.pairs.get(key)!;
    if (idx.length > pair.need * pair.dur) {
      add("TOO_MANY_LESSONS", `${model.subjectCode(pair.subjectId)} for ${model.className(pair.classId)} has ${idx.length} periods but needs ${pair.need * pair.dur}`, idx.slice(pair.need * pair.dur));
    }
  }

  // block shape, back-to-back singles, per-day subject cap
  for (const [pd, list] of perPairDay) {
    const pair = model.pairs.get(pd.slice(0, pd.lastIndexOf("|")))!;
    list.sort((a, b) => a.period - b.period);
    const label = `${model.subjectCode(pair.subjectId)} for ${model.className(pair.classId)}`;
    const free = list.filter((x) => !lockSet.has(`${pair.classId}|${pair.subjectId}|${slots[x.idx].dayOfWeek}|${x.period}`));
    if (pair.capPerDay > 0 && free.length > pair.capPerDay) {
      add("SUBJECT_DAILY_CAP", `${label} has ${free.length} periods on one day (limit ${pair.capPerDay})`, free.slice(pair.capPerDay).map((x) => x.idx));
    }
    if (pair.dur > 1) {
      let run: typeof free = [];
      const flush = (): void => {
        if (run.length % pair.dur !== 0) add("BLOCK_BROKEN", `${label} must be taught in blocks of ${pair.dur} consecutive periods with no break inside`, run.map((x) => x.idx));
        run = [];
      };
      for (const x of free) {
        const last = run[run.length - 1];
        if (last && (x.period !== last.period + 1 || model.breakAfter[last.period - 1])) flush();
        run.push(x);
      }
      flush();
    } else if (pair.noAdjacent) {
      for (let i = 1; i < list.length; i++) {
        const bothLocked = !free.includes(list[i]) && !free.includes(list[i - 1]);
        if (list[i].period === list[i - 1].period + 1 && !bothLocked) add("BACK_TO_BACK", `${label} has two separate lessons back to back`, [list[i].idx]);
      }
    }
  }

  // teacher daily cap
  for (const [td, periods] of teacherDay) {
    const t = td.slice(0, td.lastIndexOf("|"));
    const cap = relaxations?.teacherDailyCap?.[t] ?? model.teacherCap.get(t);
    if (cap !== undefined && periods.size > cap) {
      add("TEACHER_DAILY_CAP", `${model.teacherName(t)} has ${periods.size} lessons on one day (limit ${cap})`, []);
    }
  }

  // class consecutive-lesson limit
  for (const [cd, periods] of classDay) {
    const c = cd.slice(0, cd.lastIndexOf("|"));
    const cap = relaxations?.classMaxRun?.[c] ?? model.classRun.get(c);
    if (cap === undefined) continue;
    const sorted = [...periods].sort((a, b) => a - b);
    let run = 1;
    for (let i = 1; i < sorted.length; i++) {
      run = sorted[i] === sorted[i - 1] + 1 ? run + 1 : 1;
      if (run > cap) { add("CLASS_RUN_LIMIT", `${model.className(c)} has more than ${cap} lessons in a row`, []); break; }
    }
  }

  // rooms
  for (const [rk, roots] of roomAt) {
    const [type, day, period] = rk.split("|");
    const cap = model.roomCapacity.get(type)!;
    const have = cap.total - (cap.down.get(`${day}|${period}`) ?? 0);
    if (roots.size > have) add("ROOM_CLASH", `${roots.size} lessons need a "${type}" room on day ${day} period ${period} but only ${have} are free`, []);
  }

  // locked lessons stay put
  for (const k of lockSet) {
    if (!present.has(k)) add("LOCK_MOVED", `A locked lesson is missing from its slot (${k})`, []);
  }

  void input;
  return out;
}

// ─── Accepting a result computed on the device ───────────────────────────────

/**
 * Server-side gate for a result that was computed in the browser. The slots
 * are rebuilt from plain fields, audited against the server's own copy of the
 * input, and the stats are recomputed. Returns null when the result cannot be
 * trusted — the caller then simply solves it itself.
 */
export function acceptDeviceResult(input: CpSatInput, raw: unknown): LocalEngineResult | null {
  try {
    if (!raw || typeof raw !== "object") return null;
    const r = raw as Record<string, unknown>;
    if (!Array.isArray(r.slots) || r.slots.length > 50_000) return null;
    const model = buildModel(input);

    const slots: GeneratedSlot[] = [];
    for (const x of r.slots as unknown[]) {
      if (!x || typeof x !== "object") return null;
      const s = x as Record<string, unknown>;
      if (typeof s.classId !== "string" || typeof s.subjectId !== "string" || typeof s.teacherId !== "string") return null;
      if (!Number.isInteger(s.dayOfWeek) || !Number.isInteger(s.period)) return null;
      const room = typeof s.room === "string" ? s.room.slice(0, 80) : null;
      const expected = model.subjectRoom(s.subjectId);
      slots.push({
        classId: s.classId, subjectId: s.subjectId, teacherId: s.teacherId,
        dayOfWeek: s.dayOfWeek as number, period: s.period as number,
        room: model.roomCapacity.size > 0 ? room ?? expected : expected,
      });
    }

    const num = (o: unknown): Record<string, number> => {
      const res: Record<string, number> = {};
      if (o && typeof o === "object") {
        for (const [k, v] of Object.entries(o as Record<string, unknown>)) {
          if (typeof v === "number" && Number.isFinite(v) && v >= 1 && v <= 50) res[k] = Math.floor(v);
        }
      }
      return res;
    };
    const rel = (r.relaxations && typeof r.relaxations === "object" ? r.relaxations : {}) as Record<string, unknown>;
    const relaxations: Relaxations = {
      teacherDailyCap: {}, // the server always uses its own teacher caps
      classMaxRun: num(rel.classMaxRun),
      rejectedLocks: Array.isArray(rel.rejectedLocks) ? rel.rejectedLocks.filter((k): k is string => typeof k === "string").slice(0, 5000) : [],
    };
    for (const [id, cap] of model.teacherCap) if (cap > (model.configuredTeacherCap.get(id) ?? cap)) relaxations.teacherDailyCap[id] = cap;

    if (verifyWithModel(model, input, slots, relaxations).length > 0) return null;

    const text = (v: unknown): string => (typeof v === "string" ? v.slice(0, 800) : "");
    const warnings = Array.isArray(r.warnings) ? r.warnings.map(text).filter(Boolean).slice(0, 2000) : [];
    const unplaced: UnplacedLesson[] = Array.isArray(r.unplaced)
      ? (r.unplaced as unknown[]).slice(0, 5000).flatMap((u) => {
          if (!u || typeof u !== "object") return [];
          const o = u as Record<string, unknown>;
          return [{
            classId: text(o.classId), className: text(o.className), subjectId: text(o.subjectId), subjectCode: text(o.subjectCode),
            teacherName: text(o.teacherName), missing: intOr(o.missing, 0), required: intOr(o.required, 0), unit: text(o.unit), reason: text(o.reason),
          }];
        })
      : [];
    const sv = (r.solver && typeof r.solver === "object" ? r.solver : {}) as Record<string, unknown>;

    return {
      success: true, slots, errors: [], warnings,
      stats: computeStats(model, slots, (input.classes ?? []).map((c) => c.id)),
      unplaced, inputIssues: model.issues, relaxations,
      solver: { engine: "local", elapsedMs: intOr(sv.elapsedMs, 0), iterations: intOr(sv.iterations, 0), timedOut: sv.timedOut === true },
    };
  } catch {
    return null;
  }
}
