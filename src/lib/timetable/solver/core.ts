/**
 * src/lib/timetable/solver/core.ts
 *
 * General-purpose school timetable solver. Pure TypeScript, no imports, no
 * network, no DOM — it runs unchanged in a Web Worker, on the main thread, or
 * in Node.
 *
 * Nothing here knows about a particular school. The whole problem is data:
 *
 *   days × periods      the week grid, with breaks between periods
 *   resources           anything that cannot be in two places at once —
 *                       classes, teachers and rooms
 *   room pools          a room type (e.g. "lab") = a set of interchangeable rooms
 *   courses             one (class, subject) pairing — carries the per-day cap
 *                       and the "no two lessons back to back" rule
 *   lessons             one block of 1..n consecutive periods that needs ALL of
 *                       its resources at once. A combined class is a lesson
 *                       with several class resources; a split class is a lesson
 *                       with several teachers (and rooms); a shared teacher is
 *                       simply a teacher resource that appears in many lessons.
 *
 * HARD rules — never broken in the returned timetable:
 *   • a resource is used by at most one lesson per period
 *   • a resource is never used while it is unavailable
 *   • fixed (locked) lessons stay exactly where they are
 *   • multi-period lessons sit in consecutive periods with no break inside
 *   • per-resource daily cap (teacher max lessons per day)
 *   • per-course daily cap (subject max lessons per day) and no-adjacent rule
 *   • a lesson only starts where its `allowed` mask permits
 *
 * FLEXIBLE rules — kept unless a lesson cannot otherwise be placed, and every
 * relaxation is reported back to the caller:
 *   • `preferred` start mask of a lesson (e.g. "must be in the morning")
 *   • `maxRun` of a resource flagged `maxRunFlexible`
 *
 * SOFT rules — optimised, never at the cost of an unplaced lesson:
 *   • spread a course across the week
 *   • avoid idle gaps for teachers (and, more weakly, classes)
 *   • per-lesson slot costs (session preferences, stability, …)
 *
 * Search:
 *   1. Construction — most-constrained lesson first (fewest open slots), placed
 *      in its cheapest open slot.
 *   2. Repair — for every stuck lesson: find the slot whose blockers are
 *      cheapest to displace, move it in, and re-place the displaced lessons.
 *      Conflict statistics remember which displacement led nowhere so the
 *      search does not cycle. The best timetable seen is always kept.
 *   3. Polish — move and swap placed lessons while the soft cost drops.
 *
 * Every loop checks the clock, so the solver always returns within the time
 * limit with the best timetable found so far.
 */

export type ResourceKind = "class" | "teacher" | "room";

export interface CoreResource {
  id: string;
  name: string;
  kind: ResourceKind;
  /** Slot indices (day * periods + period) where the resource cannot be used. */
  unavailable?: number[];
  /** Hard cap on occupied periods per day. */
  maxPerDay?: number;
  /** Cap on consecutive occupied periods. */
  maxRun?: number;
  /** The run cap may be raised (and reported) when lessons cannot be placed. */
  maxRunFlexible?: boolean;
}

export interface CoreRoomPool {
  id: string;
  name: string;
  /** Indices into `resources` (kind "room"). */
  rooms: number[];
}

export interface CoreCourse {
  id: string;
  label: string;
  /** Index of the class resource this course belongs to. */
  owner: number;
  /** Hard cap on periods of this course per day. */
  maxPerDay?: number;
  /** Two separate lessons of this course may not touch. */
  noAdjacent?: boolean;
}

export interface CoreLesson {
  label: string;
  /** Caller-defined id, echoed back for reporting. */
  group: number;
  /** Every resource needed for the whole lesson (classes + teachers). */
  resources: number[];
  /** One free room is taken from each listed pool. */
  roomPools?: number[];
  courses: number[];
  /** Consecutive periods. */
  duration: number;
  /** Locked start slot. */
  fixed?: number;
  /** Hard mask over start slots (1 = allowed). */
  allowed?: Uint8Array | null;
  /** Strong preference mask; dropped only when the lesson cannot be placed. */
  preferred?: Uint8Array | null;
  /** Soft cost per start slot. */
  cost?: Int32Array | null;
}

export interface CoreWeights {
  spread: number;
  teacherGap: number;
  classGap: number;
  late: number;
  run: number;
}

export interface CoreProblem {
  days: number;
  periods: number;
  /** breakAfter[p] — a break separates period p and p + 1. Length periods - 1. */
  breakAfter: boolean[];
  /** Count "consecutive" across breaks (true) or restart at each break (false). */
  runsCrossBreaks?: boolean;
  resources: CoreResource[];
  roomPools: CoreRoomPool[];
  courses: CoreCourse[];
  lessons: CoreLesson[];
  weights?: Partial<CoreWeights>;
  timeLimitMs?: number;
  seed?: number;
  /** Injectable clock (ms). */
  now?: () => number;
}

export interface CoreUnplaced {
  lesson: number;
  reason: string;
}

export interface CoreSolution {
  /** Start slot per lesson, -1 when unplaced. */
  start: Int32Array;
  /** Rooms taken per lesson (resource indices), in roomPools order. */
  rooms: number[][];
  unplaced: CoreUnplaced[];
  /** Lessons whose `preferred` mask had to be dropped. */
  relaxedPreferred: number[];
  raisedMaxRun: Array<{ resource: number; from: number; to: number }>;
  /** Fixed lessons whose lock could not be honoured (scheduled normally instead). */
  fixedRejected: Array<{ lesson: number; reason: string }>;
  softCost: number;
  elapsedMs: number;
  iterations: number;
  timedOut: boolean;
  /** Milliseconds spent building, constructing, repairing and polishing. */
  phaseMs: { setup: number; construct: number; repair: number; polish: number };
  /** Lessons left unplaced after construction (before repair). */
  stuckAfterConstruct: number;
}

const BIG = 1 << 28;
const KIND_CLASS = 0;
const KIND_TEACHER = 1;
const KIND_ROOM = 2;

function defaultNow(): number {
  return typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now();
}

/** Small deterministic PRNG — only used to break exact ties reproducibly. */
function mulberry32(seed: number): () => number {
  let a = seed | 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function solveCore(problem: CoreProblem): CoreSolution {
  const clock = problem.now ?? defaultNow;
  const t0 = clock();

  const D = Math.max(0, Math.floor(problem.days) || 0);
  const P = Math.max(0, Math.floor(problem.periods) || 0);
  const S = D * P;
  const resources = problem.resources ?? [];
  const pools = problem.roomPools ?? [];
  const courses = problem.courses ?? [];
  const lessons = problem.lessons ?? [];
  const R = resources.length;
  const L = lessons.length;
  const C = courses.length;
  const W: CoreWeights = { spread: 40, teacherGap: 12, classGap: 6, late: 1, run: 25, ...(problem.weights ?? {}) };
  const limitMs = Math.min(120_000, Math.max(100, problem.timeLimitMs ?? 6_000));
  const tEnd = t0 + limitMs;
  const rng = mulberry32(problem.seed ?? 20260101);

  const solution: CoreSolution = {
    start: new Int32Array(L).fill(-1),
    rooms: Array.from({ length: L }, () => []),
    unplaced: [],
    relaxedPreferred: [],
    raisedMaxRun: [],
    fixedRejected: [],
    softCost: 0,
    elapsedMs: 0,
    iterations: 0,
    timedOut: false,
    phaseMs: { setup: 0, construct: 0, repair: 0, polish: 0 },
    stuckAfterConstruct: 0,
  };

  if (L === 0) return solution;
  if (S === 0) {
    for (let l = 0; l < L; l++) solution.unplaced.push({ lesson: l, reason: "the week has no teaching periods" });
    return solution;
  }

  // ── Grid ────────────────────────────────────────────────────────────────
  const contig = new Uint8Array(P); // contig[p] = 1 when p and p+1 touch (no break)
  const adjRun = new Uint8Array(P); // adjacency used for run / no-adjacent rules
  for (let p = 0; p + 1 < P; p++) {
    contig[p] = problem.breakAfter?.[p] ? 0 : 1;
    adjRun[p] = problem.runsCrossBreaks ? 1 : contig[p];
  }

  // ── Resources ───────────────────────────────────────────────────────────
  const resKind = new Uint8Array(R);
  const unavail = new Uint8Array(R * S);
  const occ = new Int32Array(R * S).fill(-1);
  const load = new Int32Array(R * D);
  const capDay = new Int32Array(R).fill(BIG);
  const maxRun = new Int32Array(R).fill(BIG);
  const softRun = new Int32Array(R).fill(BIG);
  const runFlexible = new Uint8Array(R);
  for (let r = 0; r < R; r++) {
    const res = resources[r];
    resKind[r] = res.kind === "class" ? KIND_CLASS : res.kind === "teacher" ? KIND_TEACHER : KIND_ROOM;
    for (const s of res.unavailable ?? []) if (s >= 0 && s < S) unavail[r * S + s] = 1;
    if (res.maxPerDay !== undefined && res.maxPerDay >= 0) capDay[r] = Math.floor(res.maxPerDay);
    if (res.maxRun !== undefined && res.maxRun >= 1) {
      maxRun[r] = Math.floor(res.maxRun);
      softRun[r] = maxRun[r];
      runFlexible[r] = res.maxRunFlexible ? 1 : 0;
    }
  }

  // ── Courses ─────────────────────────────────────────────────────────────
  const cOcc = new Uint8Array(C * S);
  const cDayPeriods = new Int32Array(C * D);
  const cDayLessons = new Int32Array(C * D);
  const cCap = new Int32Array(C).fill(BIG);
  const cNoAdj = new Uint8Array(C);
  const cOwner = new Int32Array(C);
  for (let c = 0; c < C; c++) {
    const co = courses[c];
    if (co.maxPerDay !== undefined && co.maxPerDay >= 1) cCap[c] = Math.floor(co.maxPerDay);
    cNoAdj[c] = co.noAdjacent ? 1 : 0;
    cOwner[c] = co.owner >= 0 && co.owner < R ? co.owner : -1;
  }

  // ── Lessons ─────────────────────────────────────────────────────────────
  const dur = new Int32Array(L);
  const lesRes: number[][] = new Array(L);
  const lesPools: number[][] = new Array(L);
  const lesCourses: number[][] = new Array(L);
  const lesCost: Array<Int32Array | null> = new Array(L);
  const isFixed = new Uint8Array(L);
  const start = solution.start;
  const lessonRooms = solution.rooms;
  const domHard = new Uint8Array(L * S);
  const dom = new Uint8Array(L * S);
  const hasPreferred = new Uint8Array(L);

  const uniq = (xs: number[] | undefined, max: number): number[] => {
    const out: number[] = [];
    for (const x of xs ?? []) if (Number.isInteger(x) && x >= 0 && x < max && !out.includes(x)) out.push(x);
    return out;
  };

  const resLessons: number[][] = Array.from({ length: R }, () => []);
  const poolLessons: number[][] = Array.from({ length: pools.length }, () => []);

  for (let l = 0; l < L; l++) {
    const le = lessons[l];
    dur[l] = Math.max(1, Math.floor(le.duration) || 1);
    lesRes[l] = uniq(le.resources, R);
    lesPools[l] = (le.roomPools ?? []).filter((x) => Number.isInteger(x) && x >= 0 && x < pools.length);
    lesCourses[l] = uniq(le.courses, C);
    lesCost[l] = le.cost && le.cost.length === S ? le.cost : null;
    for (const r of lesRes[l]) resLessons[r].push(l);
    for (const pl of lesPools[l]) if (!poolLessons[pl].includes(l)) poolLessons[pl].push(l);
  }

  const poolRooms: number[][] = pools.map((pl) => uniq(pl.rooms, R));

  /** A room in `pool` that is statically usable for the whole block. */
  const poolStaticOk = (pool: number, s: number, n: number): boolean => {
    for (const room of poolRooms[pool]) {
      let ok = true;
      for (let k = 0; k < n; k++) if (unavail[room * S + s + k]) { ok = false; break; }
      if (ok) return true;
    }
    return false;
  };

  for (let l = 0; l < L; l++) {
    const le = lessons[l];
    const n = dur[l];
    const allowed = le.allowed && le.allowed.length === S ? le.allowed : null;
    const preferred = le.preferred && le.preferred.length === S ? le.preferred : null;
    for (let d = 0; d < D; d++) {
      for (let p = 0; p + n <= P; p++) {
        const s = d * P + p;
        if (allowed && !allowed[s]) continue;
        let ok = true;
        for (let k = 0; k + 1 < n && ok; k++) if (!contig[p + k]) ok = false;
        for (let i = 0; i < lesRes[l].length && ok; i++) {
          const base = lesRes[l][i] * S + s;
          for (let k = 0; k < n; k++) if (unavail[base + k]) { ok = false; break; }
        }
        for (let i = 0; i < lesPools[l].length && ok; i++) if (!poolStaticOk(lesPools[l][i], s, n)) ok = false;
        if (!ok) continue;
        domHard[l * S + s] = 1;
        if (!preferred || preferred[s]) dom[l * S + s] = 1;
        else hasPreferred[l] = 1;
      }
    }
  }

  // ── State mutation ──────────────────────────────────────────────────────
  const place = (l: number, s: number, rooms: number[]): void => {
    const n = dur[l];
    const d = (s / P) | 0;
    const rs = lesRes[l];
    for (let i = 0; i < rs.length; i++) {
      const base = rs[i] * S + s;
      for (let k = 0; k < n; k++) occ[base + k] = l;
      load[rs[i] * D + d] += n;
    }
    for (let i = 0; i < rooms.length; i++) {
      const base = rooms[i] * S + s;
      for (let k = 0; k < n; k++) occ[base + k] = l;
      load[rooms[i] * D + d] += n;
    }
    const cs = lesCourses[l];
    for (let i = 0; i < cs.length; i++) {
      const base = cs[i] * S + s;
      for (let k = 0; k < n; k++) cOcc[base + k] = 1;
      cDayPeriods[cs[i] * D + d] += n;
      cDayLessons[cs[i] * D + d] += 1;
    }
    start[l] = s;
    lessonRooms[l] = rooms;
  };

  const unplace = (l: number): void => {
    const s = start[l];
    if (s < 0) return;
    const n = dur[l];
    const d = (s / P) | 0;
    const rs = lesRes[l];
    for (let i = 0; i < rs.length; i++) {
      const base = rs[i] * S + s;
      for (let k = 0; k < n; k++) occ[base + k] = -1;
      load[rs[i] * D + d] -= n;
    }
    const rooms = lessonRooms[l];
    for (let i = 0; i < rooms.length; i++) {
      const base = rooms[i] * S + s;
      for (let k = 0; k < n; k++) occ[base + k] = -1;
      load[rooms[i] * D + d] -= n;
    }
    const cs = lesCourses[l];
    for (let i = 0; i < cs.length; i++) {
      const base = cs[i] * S + s;
      for (let k = 0; k < n; k++) cOcc[base + k] = 0;
      cDayPeriods[cs[i] * D + d] -= n;
      cDayLessons[cs[i] * D + d] -= 1;
    }
    start[l] = -1;
    lessonRooms[l] = [];
  };

  /** Free rooms for the block, one per pool entry, or null. */
  const pickRooms = (l: number, s: number): number[] | null => {
    const pl = lesPools[l];
    if (pl.length === 0) return [];
    const n = dur[l];
    const chosen: number[] = [];
    for (let i = 0; i < pl.length; i++) {
      let found = -1;
      for (const room of poolRooms[pl[i]]) {
        if (chosen.includes(room)) continue;
        let ok = true;
        const base = room * S + s;
        for (let k = 0; k < n; k++) if (unavail[base + k] || occ[base + k] !== -1) { ok = false; break; }
        if (ok) { found = room; break; }
      }
      if (found < 0) return null;
      chosen.push(found);
    }
    return chosen;
  };

  /** Length of the occupied run a block [p, p+n) would sit in for resource r. */
  const runLen = (r: number, d: number, p: number, n: number): number => {
    const base = r * S + d * P;
    let len = n;
    for (let q = p - 1; q >= 0 && adjRun[q] && occ[base + q] !== -1; q--) len++;
    for (let q = p + n; q < P && adjRun[q - 1] && occ[base + q] !== -1; q++) len++;
    return len;
  };

  const canPlace = (l: number, s: number): boolean => {
    if (!dom[l * S + s]) return false;
    const n = dur[l];
    const d = (s / P) | 0;
    const p = s - d * P;
    const rs = lesRes[l];
    for (let i = 0; i < rs.length; i++) {
      const r = rs[i];
      const base = r * S + s;
      for (let k = 0; k < n; k++) if (occ[base + k] !== -1) return false;
      if (load[r * D + d] + n > capDay[r]) return false;
      if (maxRun[r] < BIG && runLen(r, d, p, n) > maxRun[r]) return false;
    }
    const cs = lesCourses[l];
    for (let i = 0; i < cs.length; i++) {
      const c = cs[i];
      if (cDayPeriods[c * D + d] + n > cCap[c]) return false;
      if (cNoAdj[c]) {
        if (p > 0 && adjRun[p - 1] && cOcc[c * S + s - 1]) return false;
        if (p + n < P && adjRun[p + n - 1] && cOcc[c * S + s + n]) return false;
      }
    }
    if (lesPools[l].length > 0 && pickRooms(l, s) === null) return false;
    return true;
  };

  // ── Soft cost ───────────────────────────────────────────────────────────
  /** Gap + run-excess cost of one resource-day, with [p, p+n) treated as occupied. */
  const rowCost = (r: number, d: number, p: number, n: number): number => {
    const kind = resKind[r];
    if (kind === KIND_ROOM) return 0;
    const base = r * S + d * P;
    const soft = softRun[r];
    let first = -1;
    let last = -1;
    let cnt = 0;
    let run = 0;
    let excess = 0;
    let prev = false;
    for (let q = 0; q < P; q++) {
      const o = (q >= p && q < p + n) || occ[base + q] !== -1;
      if (o) {
        cnt++;
        if (first < 0) first = q;
        last = q;
        run = prev && q > 0 && adjRun[q - 1] ? run + 1 : 1;
        if (run > soft) excess++;
      }
      prev = o;
    }
    const gaps = cnt > 0 ? last - first + 1 - cnt : 0;
    return kind === KIND_TEACHER ? gaps * W.teacherGap : gaps * W.classGap + excess * W.run;
  };

  /** Exact soft-cost increase of putting the (currently unplaced) lesson at s. */
  const candCost = (l: number, s: number): number => {
    const n = dur[l];
    const d = (s / P) | 0;
    const p = s - d * P;
    const cost = lesCost[l];
    let c = cost ? cost[s] : 0;
    const cs = lesCourses[l];
    for (let i = 0; i < cs.length; i++) if (cDayLessons[cs[i] * D + d] > 0) c += W.spread;
    const rs = lesRes[l];
    for (let i = 0; i < rs.length; i++) {
      const r = rs[i];
      c += rowCost(r, d, p, n) - rowCost(r, d, -1, 0);
      if (resKind[r] === KIND_CLASS) c += W.late * p;
    }
    return c;
  };

  const totalCost = (): number => {
    let c = 0;
    for (let l = 0; l < L; l++) {
      const s = start[l];
      if (s < 0) continue;
      const cost = lesCost[l];
      if (cost) c += cost[s];
      const p = s % P;
      for (const r of lesRes[l]) if (resKind[r] === KIND_CLASS) c += W.late * p;
    }
    for (let i = 0; i < C * D; i++) if (cDayLessons[i] > 1) c += W.spread * (cDayLessons[i] - 1);
    for (let r = 0; r < R; r++) for (let d = 0; d < D; d++) c += rowCost(r, d, -1, 0);
    return c;
  };

  // ── Fixed lessons ───────────────────────────────────────────────────────
  for (let l = 0; l < L; l++) {
    const f = lessons[l].fixed;
    if (f === undefined || f === null) continue;
    const n = dur[l];
    const s = Math.floor(f);
    const d = (s / P) | 0;
    const p = s - d * P;
    let reason = "";
    if (!(s >= 0 && s < S) || p + n > P) reason = "the locked position is outside the timetable grid";
    if (!reason) {
      outer: for (const r of lesRes[l]) {
        for (let k = 0; k < n; k++) {
          if (unavail[r * S + s + k]) { reason = `${resources[r].name} is unavailable at the locked position`; break outer; }
          if (occ[r * S + s + k] !== -1) { reason = `${resources[r].name} already has another locked lesson there`; break outer; }
        }
      }
    }
    let rooms: number[] | null = [];
    if (!reason) {
      rooms = pickRooms(l, s);
      if (rooms === null) reason = "no room of the required type is free at the locked position";
    }
    if (reason) {
      solution.fixedRejected.push({ lesson: l, reason });
      continue;
    }
    place(l, s, rooms ?? []);
    isFixed[l] = 1;
  }

  // ── Bookkeeping ─────────────────────────────────────────────────────────
  let iterations = 0;
  let timedOut = false;
  const timeUp = (deadline: number): boolean => {
    if (clock() >= deadline) {
      if (deadline >= tEnd) timedOut = true;
      return true;
    }
    return false;
  };

  const feasCount = (l: number): number => {
    let n = 0;
    const base = l * S;
    for (let s = 0; s < S; s++) if (dom[base + s] && canPlace(l, s)) n++;
    return n;
  };

  /** Cheapest open slot for an unplaced lesson, or -1. */
  const bestOpenSlot = (l: number): number => {
    let best = -1;
    let bestC = Infinity;
    const base = l * S;
    for (let s = 0; s < S; s++) {
      if (!dom[base + s] || !canPlace(l, s)) continue;
      const c = candCost(l, s);
      if (c < bestC) { bestC = c; best = s; }
    }
    return best;
  };

  const placeAt = (l: number, s: number): boolean => {
    const rooms = pickRooms(l, s);
    if (rooms === null) return false;
    place(l, s, rooms);
    return true;
  };

  // ── Phase 1: construction, most-constrained lesson first ────────────────
  const tSetup = clock();
  solution.phaseMs.setup = tSetup - t0;
  const stuck: number[] = [];
  {
    const pending: number[] = [];
    const feas = new Int32Array(L);
    for (let l = 0; l < L; l++) {
      if (isFixed[l]) continue;
      pending.push(l);
      feas[l] = feasCount(l);
    }
    // Placing a lesson can only shrink the open slots of the others, so the
    // stored counts are upper bounds. Re-count just the current minimum; when
    // it is still the minimum it really is the most constrained lesson.
    const freshAt = new Int32Array(L);
    let tick = 1;
    while (pending.length > 0) {
      if ((pending.length & 15) === 0 && timeUp(tEnd)) {
        for (const l of pending) stuck.push(l);
        break;
      }
      let bi = 0;
      for (;;) {
        // most constrained: fewest open slots, then longer blocks, then more resources
        bi = 0;
        for (let i = 1; i < pending.length; i++) {
          const a = pending[i];
          const b = pending[bi];
          if (
            feas[a] < feas[b] ||
            (feas[a] === feas[b] &&
              (dur[a] > dur[b] || (dur[a] === dur[b] && lesRes[a].length > lesRes[b].length)))
          ) bi = i;
        }
        const cand = pending[bi];
        if (freshAt[cand] === tick) break;
        freshAt[cand] = tick;
        const f = feasCount(cand);
        if (f === feas[cand]) break;
        feas[cand] = f;
      }
      const u = pending[bi];
      pending[bi] = pending[pending.length - 1];
      pending.pop();

      const s = feas[u] > 0 ? bestOpenSlot(u) : -1;
      if (s < 0 || !placeAt(u, s)) { stuck.push(u); continue; }
      tick++;
    }
  }

  const tConstruct = clock();
  solution.phaseMs.construct = tConstruct - tSetup;
  solution.stuckAfterConstruct = stuck.length;

  // ── Phase 2: repair by displacing placed lessons ────────────────────────
  const evictCount = new Int32Array(L);
  const cbs = new Map<number, number>(); // conflict statistics
  const LS = L * S;
  const cbsKey = (u: number, s: number, e: number, se: number): number => (u * S + s) * LS + (e * S + se);

  /**
   * The placed lessons that must leave for `l` to start at `s`, or null when
   * it is impossible (unavailable, or a locked lesson is in the way).
   * State is left exactly as found.
   */
  const conflicts = (l: number, s: number): number[] | null => {
    if (!dom[l * S + s]) return null;
    const n = dur[l];
    const d = (s / P) | 0;
    const p = s - d * P;
    const ev: number[] = [];
    const saved: Array<{ l: number; s: number; rooms: number[] }> = [];
    let ok = true;
    const evict = (e: number): boolean => {
      if (e < 0 || isFixed[e] || e === l) return false;
      saved.push({ l: e, s: start[e], rooms: lessonRooms[e] });
      unplace(e);
      ev.push(e);
      return true;
    };

    const rs = lesRes[l];
    for (let i = 0; i < rs.length && ok; i++) {
      const base = rs[i] * S + s;
      for (let k = 0; k < n; k++) {
        const e = occ[base + k];
        if (e !== -1 && !evict(e)) { ok = false; break; }
      }
    }

    // rooms: take a free one, otherwise clear the room with the fewest movable blockers
    const taken: number[] = [];
    for (let i = 0; i < lesPools[l].length && ok; i++) {
      let bestRoom = -1;
      let bestBlock = BIG;
      for (const room of poolRooms[lesPools[l][i]]) {
        if (taken.includes(room)) continue;
        const base = room * S + s;
        let block = 0;
        let last = -1;
        for (let k = 0; k < n; k++) {
          if (unavail[base + k]) { block = BIG; break; }
          const e = occ[base + k];
          if (e !== -1 && e !== last) {
            if (isFixed[e]) { block = BIG; break; }
            block++;
            last = e;
          }
        }
        if (block < bestBlock) { bestBlock = block; bestRoom = room; }
      }
      if (bestRoom < 0 || bestBlock >= BIG) { ok = false; break; }
      const base = bestRoom * S + s;
      for (let k = 0; k < n; k++) {
        const e = occ[base + k];
        if (e !== -1 && !evict(e)) { ok = false; break; }
      }
      taken.push(bestRoom);
    }

    // daily caps and run caps
    for (let i = 0; i < rs.length && ok; i++) {
      const r = rs[i];
      while (ok && load[r * D + d] + n > capDay[r]) {
        const base = r * S + d * P;
        let pick = -1;
        for (let q = 0; q < P; q++) {
          const e = occ[base + q];
          if (e === -1 || isFixed[e]) continue;
          if (pick < 0 || evictCount[e] < evictCount[pick]) pick = e;
        }
        if (pick < 0 || !evict(pick)) ok = false;
      }
      while (ok && maxRun[r] < BIG && runLen(r, d, p, n) > maxRun[r]) {
        const base = r * S + d * P;
        const left = p > 0 && adjRun[p - 1] ? occ[base + p - 1] : -1;
        const right = p + n < P && adjRun[p + n - 1] ? occ[base + p + n] : -1;
        let pick = -1;
        if (left !== -1 && !isFixed[left]) pick = left;
        if (right !== -1 && !isFixed[right] && (pick < 0 || evictCount[right] < evictCount[pick])) pick = right;
        if (pick < 0 || !evict(pick)) ok = false;
      }
    }

    // per-course daily cap and no-adjacent rule
    const cs = lesCourses[l];
    for (let i = 0; i < cs.length && ok; i++) {
      const c = cs[i];
      const owner = cOwner[c];
      while (ok && cDayPeriods[c * D + d] + n > cCap[c]) {
        let pick = -1;
        if (owner >= 0) {
          const base = owner * S + d * P;
          for (let q = 0; q < P; q++) {
            const e = occ[base + q];
            if (e === -1 || isFixed[e] || !lesCourses[e].includes(c)) continue;
            if (pick < 0 || evictCount[e] < evictCount[pick]) pick = e;
          }
        }
        if (pick < 0 || !evict(pick)) ok = false;
      }
      if (ok && cNoAdj[c]) {
        for (const q of [p - 1, p + n]) {
          if (q < 0 || q >= P) continue;
          const touching = q < p ? adjRun[q] : adjRun[q - 1];
          if (!touching || !cOcc[c * S + d * P + q]) continue;
          const e = owner >= 0 ? occ[owner * S + d * P + q] : -1;
          if (e === -1 || !evict(e)) { ok = false; break; }
        }
      }
    }

    if (ok && !canPlace(l, s)) ok = false;
    for (let i = saved.length - 1; i >= 0; i--) place(saved[i].l, saved[i].s, saved[i].rooms);
    return ok ? ev : null;
  };

  const snapshot = (): { start: Int32Array; rooms: number[][] } => ({
    start: start.slice(),
    rooms: lessonRooms.map((a) => a.slice()),
  });
  const restore = (snap: { start: Int32Array; rooms: number[][] }): void => {
    for (let l = 0; l < L; l++) if (!isFixed[l] && start[l] >= 0) unplace(l);
    for (let l = 0; l < L; l++) if (!isFixed[l] && snap.start[l] >= 0) place(l, snap.start[l], snap.rooms[l].slice());
  };
  const unplacedPeriods = (): number => {
    let n = 0;
    for (let l = 0; l < L; l++) if (start[l] < 0) n += dur[l];
    return n;
  };

  let best = snapshot();
  let bestMissing = unplacedPeriods();
  const hopeless = new Uint8Array(L);

  // Journal of placements made inside a move chain, so a failed chain can be undone.
  const journal: Array<{ l: number; s: number; rooms: number[]; placed: boolean }> = [];
  const inChain = new Int32Array(L);
  let chainTick = 0;
  let nodeBudget = 0;
  const jPlaceAt = (l: number, s: number): boolean => {
    if (!placeAt(l, s)) return false;
    journal.push({ l, s, rooms: lessonRooms[l], placed: true });
    return true;
  };
  const jUnplace = (l: number): void => {
    journal.push({ l, s: start[l], rooms: lessonRooms[l], placed: false });
    unplace(l);
  };
  const rollback = (mark: number): void => {
    while (journal.length > mark) {
      const j = journal.pop()!;
      if (j.placed) unplace(j.l);
      else place(j.l, j.s, j.rooms);
    }
  };

  /** Place `l`, displacing and re-homing other lessons up to `depth` levels deep. */
  const insertChain = (l: number, depth: number): boolean => {
    nodeBudget--;
    const open = bestOpenSlot(l);
    if (open >= 0 && jPlaceAt(l, open)) return true;
    if (depth <= 0 || nodeBudget <= 0) return false;

    const options: Array<{ s: number; ev: number[]; val: number }> = [];
    const base = l * S;
    for (let s = 0; s < S; s++) {
      if (!dom[base + s]) continue;
      const ev = conflicts(l, s);
      if (ev === null || ev.length === 0) continue;
      let size = 0;
      let banned = false;
      for (const e of ev) {
        size += dur[e];
        if (inChain[e] === chainTick) banned = true;
      }
      if (banned || size > 4) continue;
      let val = size * 10 + rng();
      for (const e of ev) val += evictCount[e];
      options.push({ s, ev, val });
    }
    options.sort((x, y) => x.val - y.val);

    inChain[l] = chainTick;
    const tries = Math.min(options.length, depth >= 3 ? 8 : 5);
    for (let i = 0; i < tries && nodeBudget > 0; i++) {
      const opt = options[i];
      const mark = journal.length;
      let ok = true;
      for (const e of opt.ev) {
        if (start[e] < 0) { ok = false; break; }
        jUnplace(e);
      }
      if (ok && jPlaceAt(l, opt.s)) {
        for (const e of opt.ev) {
          if (!insertChain(e, depth - 1)) { ok = false; break; }
        }
        if (ok) return true;
      }
      rollback(mark);
    }
    inChain[l] = 0;
    return false;
  };

  /** One repair stage. Returns when nothing is left, the stage stalls, or time is up. */
  const repair = (deadline: number, stallLimit: number): void => {
    const queue: number[] = [];
    for (let l = 0; l < L; l++) if (start[l] < 0 && !hopeless[l]) queue.push(l);
    const attempts = new Int32Array(L);
    let sinceBest = 0;

    while (queue.length > 0) {
      if (timeUp(deadline)) break;
      if (sinceBest > stallLimit) break;
      iterations++;
      sinceBest++;

      // most constrained among the head of the queue
      const window = Math.min(queue.length, 16);
      let qi = 0;
      let qFeas = BIG;
      for (let i = 0; i < window; i++) {
        const f = feasCount(queue[i]);
        if (f < qFeas || (f === qFeas && attempts[queue[i]] < attempts[queue[qi]])) { qFeas = f; qi = i; }
      }
      const u = queue[qi];
      queue.splice(qi, 1);
      attempts[u]++;

      if (qFeas > 0) {
        const s = bestOpenSlot(u);
        if (s >= 0 && placeAt(u, s)) {
          const missing = unplacedPeriods();
          if (missing < bestMissing) { bestMissing = missing; best = snapshot(); sinceBest = 0; }
          continue;
        }
      }

      // Move-chain repair: put u in, and re-home every lesson it displaces —
      // which may in turn displace others, a few levels deep. If the whole
      // chain lands, nothing is left over; otherwise it is rolled back.
      journal.length = 0;
      chainTick++;
      nodeBudget = 220;
      if (insertChain(u, 3)) {
        const missing = unplacedPeriods();
        if (missing < bestMissing) { bestMissing = missing; best = snapshot(); sinceBest = 0; }
        continue;
      }

      // No clean chain: force u into the slot whose blockers are cheapest to
      // displace and queue them. Conflict statistics steer away from repeats.
      let bestS = -1;
      let bestVal = Infinity;
      let bestEv: number[] | null = null;
      const base = u * S;
      for (let s = 0; s < S; s++) {
        if (!dom[base + s]) continue;
        const ev = conflicts(u, s);
        if (ev === null) continue;
        let val = rng() * 0.5; // reproducible tie-break
        for (const e of ev) {
          val += 10 * dur[e] + 2 * evictCount[e] + 25 * (cbs.get(cbsKey(u, s, e, start[e])) ?? 0);
        }
        const cost = lesCost[u];
        if (cost) val += cost[s] / 1000;
        if (val < bestVal) { bestVal = val; bestS = s; bestEv = ev; }
      }
      if (bestS < 0 || bestEv === null) { hopeless[u] = 1; continue; }

      for (const e of bestEv) {
        const k = cbsKey(u, bestS, e, start[e]);
        cbs.set(k, (cbs.get(k) ?? 0) + 1);
        evictCount[e]++;
        unplace(e);
      }
      if (!placeAt(u, bestS)) {
        // should not happen — conflicts() verified the slot; stay safe
        hopeless[u] = 1;
      }
      // displaced lessons go straight back in where they still fit
      for (const e of bestEv) {
        const s2 = bestOpenSlot(e);
        if (s2 < 0 || !placeAt(e, s2)) queue.push(e);
      }
      const missing = unplacedPeriods();
      if (missing < bestMissing) { bestMissing = missing; best = snapshot(); sinceBest = 0; }
    }
  };

  const repairEnd = t0 + limitMs * 0.7;
  const stall = 600 + 6 * L;
  if (bestMissing > 0) {
    let stage = 0;
    for (;;) {
      const nowT = clock();
      if (nowT >= repairEnd) break;
      const stageDeadline = Math.min(repairEnd, nowT + Math.max(120, (repairEnd - nowT) * 0.4));
      const missingBefore = bestMissing;
      repair(stageDeadline, stall);
      restore(best);
      if (bestMissing === 0 || clock() >= repairEnd) break;
      const progressed = bestMissing < missingBefore;

      // Relax the flexible rules, narrowest first, and say so.
      let changed = false;
      const missingLessons: number[] = [];
      for (let l = 0; l < L; l++) if (start[l] < 0) missingLessons.push(l);

      for (const l of missingLessons) {
        if (!hasPreferred[l]) continue;
        hasPreferred[l] = 0;
        dom.set(domHard.subarray(l * S, (l + 1) * S), l * S);
        solution.relaxedPreferred.push(l);
        hopeless[l] = 0;
        changed = true;
      }
      if (!changed) {
        const raise = (r: number): void => {
          if (!runFlexible[r] || maxRun[r] >= P) return;
          maxRun[r]++;
          changed = true;
        };
        // first the classes that are short of lessons, then everyone
        const before = maxRun.slice();
        for (const l of missingLessons) for (const r of lesRes[l]) raise(r);
        if (!changed || stage % 2 === 1) for (let r = 0; r < R; r++) if (before[r] === maxRun[r]) raise(r);
        if (changed) for (const l of missingLessons) hopeless[l] = 0;
      }
      // nothing left to relax: keep repairing only while it is still paying off
      if (!changed && !progressed) break;
      stage++;
    }
    restore(best);
  }

  const tRepair = clock();
  solution.phaseMs.repair = tRepair - tConstruct;

  // ── Phase 3: polish the soft cost by moves and swaps ────────────────────
  const order: number[] = [];
  for (let l = 0; l < L; l++) if (!isFixed[l]) order.push(l);
  const classOf = (l: number): number => {
    for (const r of lesRes[l]) if (resKind[r] === KIND_CLASS) return r;
    return lesRes[l].length > 0 ? lesRes[l][0] : -1;
  };

  let improved = true;
  let passes = 0;
  polish: while (improved && passes < 60) {
    improved = false;
    passes++;

    // a freed slot may now take a lesson that was stuck
    for (let l = 0; l < L; l++) {
      if (start[l] >= 0 || isFixed[l]) continue;
      const s = bestOpenSlot(l);
      if (s >= 0 && placeAt(l, s)) improved = true;
    }

    for (let oi = 0; oi < order.length; oi++) {
      const u = order[oi];
      if (start[u] < 0) continue;
      if ((oi & 7) === 0 && timeUp(tEnd)) break polish;
      iterations++;

      // move
      const s1 = start[u];
      const rooms1 = lessonRooms[u];
      unplace(u);
      const c1 = candCost(u, s1);
      let bestS = -1;
      let bestC = c1;
      const base = u * S;
      for (let s = 0; s < S; s++) {
        if (s === s1 || !dom[base + s] || !canPlace(u, s)) continue;
        const c = candCost(u, s);
        if (c < bestC) { bestC = c; bestS = s; }
      }
      if (bestS >= 0 && placeAt(u, bestS)) { improved = true; continue; }
      place(u, s1, rooms1);

      // swap with another lesson of the same class and length
      const cls = classOf(u);
      if (cls < 0) continue;
      const mates = resLessons[cls];
      for (let mi = 0; mi < mates.length; mi++) {
        const v = mates[mi];
        if (v <= u || isFixed[v] || start[v] < 0 || dur[v] !== dur[u]) continue;
        const sU = start[u];
        const sV = start[v];
        if (!dom[u * S + sV] || !dom[v * S + sU]) continue;
        const rU = lessonRooms[u];
        const rV = lessonRooms[v];
        unplace(u);
        unplace(v);
        const cU1 = candCost(u, sU);
        place(u, sU, rU);
        const cV1 = candCost(v, sV);
        unplace(u);
        let done = false;
        if (canPlace(u, sV)) {
          const cU2 = candCost(u, sV);
          if (placeAt(u, sV)) {
            if (canPlace(v, sU)) {
              const cV2 = candCost(v, sU);
              if (cU2 + cV2 < cU1 + cV1 && placeAt(v, sU)) done = true;
            }
            if (!done) unplace(u);
          }
        }
        if (done) { improved = true; continue; }
        place(u, sU, rU);
        place(v, sV, rV);
      }
    }
  }

  solution.phaseMs.polish = clock() - tRepair;

  // ── Final audit: rebuild from scratch and drop anything that does not fit ─
  // (Defence in depth. The search only ever makes legal placements, so this
  //  normally changes nothing — but a hard rule must never be broken.)
  {
    const finalStart = start.slice();
    const finalRooms = lessonRooms.map((a) => a.slice());
    for (let l = 0; l < L; l++) if (!isFixed[l] && start[l] >= 0) unplace(l);
    for (let l = 0; l < L; l++) {
      if (isFixed[l] || finalStart[l] < 0) continue;
      if (canPlace(l, finalStart[l])) {
        const rooms = finalRooms[l];
        let roomsOk = true;
        for (const room of rooms) for (let k = 0; k < dur[l]; k++) if (occ[room * S + finalStart[l] + k] !== -1) roomsOk = false;
        if (roomsOk) place(l, finalStart[l], rooms);
        else placeAt(l, finalStart[l]);
      }
    }
  }

  // ── Explain what is left ────────────────────────────────────────────────
  for (let l = 0; l < L; l++) {
    if (start[l] >= 0) continue;
    solution.unplaced.push({ lesson: l, reason: diagnose(l) });
  }
  for (let r = 0; r < R; r++) {
    if (maxRun[r] !== softRun[r] && softRun[r] < BIG) {
      solution.raisedMaxRun.push({ resource: r, from: softRun[r], to: maxRun[r] });
    }
  }
  solution.softCost = totalCost();
  solution.iterations = iterations;
  solution.timedOut = timedOut;
  solution.elapsedMs = clock() - t0;
  return solution;

  /** Why can lesson `l` not be placed? Counts the first obstacle at every start slot. */
  function diagnose(l: number): string {
    const n = dur[l];
    const counts = new Map<string, number>();
    const bump = (k: string): void => { counts.set(k, (counts.get(k) ?? 0) + 1); };
    let open = 0;
    let considered = 0;
    for (let d = 0; d < D; d++) {
      for (let p = 0; p < P; p++) {
        const s = d * P + p;
        considered++;
        if (p + n > P) { bump("it does not fit before the end of the day"); continue; }
        let hit = "";
        for (let k = 0; k + 1 < n && !hit; k++) if (!contig[p + k]) hit = "a break falls inside the block";
        const allowed = lessons[l].allowed;
        if (!hit && allowed && allowed.length === S && !allowed[s]) hit = "the slot is not allowed for this lesson";
        for (let i = 0; i < lesRes[l].length && !hit; i++) {
          const r = lesRes[l][i];
          for (let k = 0; k < n; k++) if (unavail[r * S + s + k]) { hit = `${resources[r].name} is unavailable`; break; }
        }
        for (let i = 0; i < lesPools[l].length && !hit; i++) {
          if (!poolStaticOk(lesPools[l][i], s, n)) hit = `no ${pools[lesPools[l][i]].name} room is available`;
        }
        if (!hit && !dom[l * S + s]) hit = "it is outside the preferred session";
        for (let i = 0; i < lesRes[l].length && !hit; i++) {
          const r = lesRes[l][i];
          for (let k = 0; k < n; k++) {
            if (occ[r * S + s + k] !== -1) {
              hit = resKind[r] === KIND_CLASS
                ? `${resources[r].name} already has a lesson`
                : `${resources[r].name} is teaching another lesson`;
              break;
            }
          }
        }
        if (!hit && lesPools[l].length > 0 && pickRooms(l, s) === null) {
          hit = `every ${pools[lesPools[l][0]].name} room is in use`;
        }
        for (let i = 0; i < lesRes[l].length && !hit; i++) {
          const r = lesRes[l][i];
          if (load[r * D + d] + n > capDay[r]) hit = `${resources[r].name} is at the daily limit of ${capDay[r]} lessons`;
          else if (maxRun[r] < BIG && runLen(r, d, p, n) > maxRun[r]) hit = `${resources[r].name} would have more than ${maxRun[r]} lessons in a row`;
        }
        for (let i = 0; i < lesCourses[l].length && !hit; i++) {
          const c = lesCourses[l][i];
          if (cDayPeriods[c * D + d] + n > cCap[c]) hit = `${courses[c].label} is at its daily limit`;
          else if (cNoAdj[c] && ((p > 0 && adjRun[p - 1] && cOcc[c * S + s - 1]) || (p + n < P && adjRun[p + n - 1] && cOcc[c * S + s + n]))) {
            hit = `it would sit back to back with another ${courses[c].label} lesson`;
          }
        }
        if (hit) bump(hit);
        else open++;
      }
    }
    if (open > 0) return `time ran out before this lesson was placed (${open} open period${open === 1 ? "" : "s"} remained)`;
    const top = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4);
    const parts = top.map(([k, v]) => `${k} in ${v}`);
    return `no period fits — of ${considered} periods: ${parts.join("; ")}`;
  }
}
