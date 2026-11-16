/**
 * Test schools for the on-device timetable generator.
 *
 *  demoSchool()   the app's own demo school, exactly as prisma/seed-demo.ts
 *                 creates it (8 classes, 18 teachers, 12 subjects) on the
 *                 app's default day template (templateManager).
 *  makeSchool()   seeded generator for harder made-up schools: more classes,
 *                 full weeks, shared teachers, doubles and triples, elective
 *                 groups (combined + split classes), labs, part-time teachers,
 *                 locked lessons.
 */

import type { CpSatInput } from "../../../lib/timetable/cpSatEngine";
import type { TemplateColumn } from "../../../lib/timetable/deterministicEngine";

type Session = TemplateColumn["session"];
type SlotType = TemplateColumn["slotType"];

/** Build a day template from lesson blocks, e.g. [3, 3, 3] = 3 lessons, break, 3, lunch, 3. */
export function template(blocks: number[], afternoonFromBlock = blocks.length - 1): TemplateColumn[] {
  const cols: TemplateColumn[] = [];
  let pos = 1;
  blocks.forEach((n, bi) => {
    const session = (bi >= afternoonFromBlock ? "AFTERNOON" : "MORNING") as Session;
    for (let i = 0; i < n; i++) {
      cols.push({ position: pos++, startTime: "08:00", endTime: "08:40", slotType: "LESSON" as SlotType, session, label: null });
    }
    if (bi < blocks.length - 1) {
      cols.push({
        position: pos++, startTime: "10:00", endTime: "10:20",
        slotType: (bi === blocks.length - 2 ? "LUNCH" : "BREAK") as SlotType,
        session, label: bi === blocks.length - 2 ? "Lunch Break" : "Break",
      });
    }
  });
  return cols;
}

// ─── The app's demo school (prisma/seed-demo.ts) ─────────────────────────────

const DEMO_SUBJECTS = [
  { code: "MAT", name: "Mathematics", forms: [1, 2, 3, 4], lpw: 6 },
  { code: "ENG", name: "English", forms: [1, 2, 3, 4], lpw: 6 },
  { code: "KIS", name: "Kiswahili", forms: [1, 2, 3, 4], lpw: 5 },
  { code: "BIO", name: "Biology", forms: [1, 2, 3, 4], lpw: 4, double: true, room: "Biology Lab" },
  { code: "CHE", name: "Chemistry", forms: [1, 2, 3, 4], lpw: 4, double: true, room: "Chemistry Lab" },
  { code: "PHY", name: "Physics", forms: [1, 2, 3, 4], lpw: 4, double: true, room: "Physics Lab" },
  { code: "HIS", name: "History & Government", forms: [1, 2, 3, 4], lpw: 3 },
  { code: "GEO", name: "Geography", forms: [1, 2, 3, 4], lpw: 3 },
  { code: "CRE", name: "CRE", forms: [1, 2], lpw: 2 },
  { code: "AGR", name: "Agriculture", forms: [1, 2], lpw: 2 },
  { code: "BST", name: "Business Studies", forms: [3, 4], lpw: 2 },
  { code: "COMP", name: "Computer Studies", forms: [3, 4], lpw: 2, room: "Computer Lab" },
];

const DEMO_TEACHERS: Array<[string, string, string]> = [
  ["TCH001", "David Otieno", "MAT"], ["TCH002", "Grace Wanjiku", "MAT"],
  ["TCH003", "Peter Kamau", "ENG"], ["TCH004", "Mercy Achieng", "ENG"],
  ["TCH005", "Amina Hassan", "KIS"], ["TCH006", "Joseph Mwangi", "KIS"],
  ["TCH007", "Sarah Njeri", "BIO"], ["TCH008", "Daniel Kiptoo", "BIO"],
  ["TCH009", "Esther Moraa", "CHE"], ["TCH010", "Samuel Ndegwa", "CHE"],
  ["TCH011", "Lucy Wambui", "PHY"], ["TCH012", "Brian Ochieng", "PHY"],
  ["TCH013", "Rose Chebet", "HIS"], ["TCH014", "John Maina", "GEO"],
  ["TCH015", "Faith Nyambura", "CRE"], ["TCH016", "George Barasa", "AGR"],
  ["TCH017", "Nancy Akinyi", "BST"], ["TCH018", "Kevin Mutua", "COMP"],
];

const DEMO_CLASSES = [
  ["Form 1 East", 1, "East"], ["Form 1 West", 1, "West"],
  ["Form 2 East", 2, "East"], ["Form 2 West", 2, "West"],
  ["Form 3 East", 3, "East"], ["Form 3 West", 3, "West"],
  ["Form 4 East", 4, "East"], ["Form 4 West", 4, "West"],
] as const;

/**
 * @param doubleBlocksPerWeek  null = requirement rows exactly as seeded (the
 *   engine reads a double-lesson subject's lessonsPerWeek as that many double
 *   blocks, so 4 → 8 periods and the week is over-subscribed); a number = that
 *   many double blocks per week for the three sciences.
 */
export function demoSchool(doubleBlocksPerWeek: number | null = null): CpSatInput {
  const subjects = DEMO_SUBJECTS.map((s, i) => ({
    id: `sub-${s.code}`, internalCode: i + 1, code: s.code, name: s.name,
    doubleLesson: !!s.double, requiresSpecialRoom: s.room ?? null,
  }));
  const teachers = DEMO_TEACHERS.map(([id, name]) => ({ id, name }));
  const pool = new Map<string, string[]>();
  for (const [id, , code] of DEMO_TEACHERS) pool.set(code, [...(pool.get(code) ?? []), id]);

  const formCount = new Map<number, number>();
  const classes = DEMO_CLASSES.map(([name, form, stream], i) => {
    const idx = formCount.get(form) ?? 0;
    formCount.set(form, idx + 1);
    return { id: `cls-${i + 1}`, name, form, stream, streamIndex: idx };
  });

  const requirements: CpSatInput["requirements"] = [];
  const teacherAssignments: CpSatInput["teacherAssignments"] = [];
  classes.forEach((c, ci) => {
    for (const s of DEMO_SUBJECTS) {
      if (!s.forms.includes(c.form)) continue;
      const lpw = s.double && doubleBlocksPerWeek !== null ? doubleBlocksPerWeek : s.lpw;
      requirements.push({ classId: c.id, subjectId: `sub-${s.code}`, lessonsPerWeek: lpw });
      const p = pool.get(s.code)!;
      teacherAssignments.push({ classId: c.id, subjectId: `sub-${s.code}`, teacherId: p[ci % p.length] });
    }
  });

  return {
    subjects, classes, teachers, requirements, teacherAssignments,
    teacherUnavailability: [], sessionPreferences: [],
    config: {
      academicYear: "2026", term: 1, operatingDays: [0, 1, 2, 3, 4],
      maxLessonsPerTeacherPerDay: 6, templateColumns: template([3, 3, 3]),
    },
    linkedClassGroups: [],
  };
}

// ─── Made-up schools ─────────────────────────────────────────────────────────

function rngOf(seed: number): () => number {
  let a = seed | 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export type SchoolOptions = {
  seed: number;
  forms: number;
  streams: number;
  blocks: number[];
  days: number[];
  /** Fraction of the week each class is taught (1 = every period). */
  fill: number;
  /** Target teaching periods per teacher per week. */
  teacherLoad: number;
  teacherDailyCap: number;
  /** Fraction of teachers who are part-time (unavailable for whole days / afternoons). */
  partTime?: number;
  electives?: boolean;
  labs?: number; // rooms per lab type; 0 = no room limits
  triple?: boolean;
  locks?: number;
  hardMorning?: string[];
  softMorning?: string[];
  subjectDailyCap?: number;
};

const CATALOGUE: Array<{ code: string; lpw: number; dur: number; room?: string }> = [
  { code: "MAT", lpw: 6, dur: 1 }, { code: "ENG", lpw: 6, dur: 1 }, { code: "KIS", lpw: 5, dur: 1 },
  { code: "BIO", lpw: 2, dur: 2, room: "Lab" }, { code: "CHE", lpw: 2, dur: 2, room: "Lab" },
  { code: "PHY", lpw: 2, dur: 2, room: "Lab" }, { code: "HIS", lpw: 3, dur: 1 }, { code: "GEO", lpw: 3, dur: 1 },
  { code: "CRE", lpw: 3, dur: 1 }, { code: "AGR", lpw: 3, dur: 1 }, { code: "BST", lpw: 3, dur: 1 },
  { code: "COMP", lpw: 1, dur: 2, room: "Computer Lab" }, { code: "PE", lpw: 2, dur: 1 },
  { code: "LIFE", lpw: 1, dur: 1 }, { code: "ART", lpw: 2, dur: 1 }, { code: "MUS", lpw: 2, dur: 1 },
  { code: "FRE", lpw: 3, dur: 1 }, { code: "LIB", lpw: 1, dur: 1 },
];

export function makeSchool(o: SchoolOptions): CpSatInput {
  const rnd = rngOf(o.seed);
  const cols = template(o.blocks);
  const P = cols.filter((c) => c.slotType === "LESSON").length;
  const week = P * o.days.length;
  const target = Math.floor(week * o.fill);

  const subjects: CpSatInput["subjects"] = [];
  const subjectIds = new Map<string, string>();
  const subj = (code: string, dur: number, room?: string): string => {
    let id = subjectIds.get(code);
    if (!id) {
      id = `s-${code}`;
      subjectIds.set(code, id);
      subjects.push({
        id, internalCode: subjects.length + 1, code, name: code,
        doubleLesson: dur >= 2, requiresSpecialRoom: room ?? null,
        ...(dur === 3 ? { periodsPerLesson: 3 } : {}),
      });
    }
    return id;
  };

  const classes: CpSatInput["classes"] = [];
  for (let f = 1; f <= o.forms; f++) {
    for (let s = 0; s < o.streams; s++) {
      classes.push({ id: `c-${f}-${s}`, name: `F${f}${String.fromCharCode(65 + s)}`, form: f, stream: String.fromCharCode(65 + s), streamIndex: s });
    }
  }

  const requirements: CpSatInput["requirements"] = [];
  const teacherAssignments: CpSatInput["teacherAssignments"] = [];
  const coTeachers: NonNullable<CpSatInput["coTeachers"]> = [];
  const linkedClassGroups: NonNullable<CpSatInput["linkedClassGroups"]> = [];
  const teachers: CpSatInput["teachers"] = [];
  const load = new Map<string, number>();
  const bySubject = new Map<string, string[]>();

  const newTeacher = (code: string): string => {
    const id = `t-${code}-${(bySubject.get(code)?.length ?? 0) + 1}`;
    teachers.push({ id, name: `${code} Teacher ${(bySubject.get(code)?.length ?? 0) + 1}` });
    bySubject.set(code, [...(bySubject.get(code) ?? []), id]);
    load.set(id, 0);
    return id;
  };
  /** A teacher of `code` with room for `periods` more, shared across classes. */
  const teacherFor = (code: string, periods: number): string => {
    for (const id of bySubject.get(code) ?? []) {
      if ((load.get(id) ?? 0) + periods <= o.teacherLoad) { load.set(id, load.get(id)! + periods); return id; }
    }
    const id = newTeacher(code);
    load.set(id, periods);
    return id;
  };

  const used = new Map<string, number>(classes.map((c) => [c.id, 0]));

  // Elective block for the upper forms: all streams of a form meet at the same
  // time (combined), and three subjects run side by side (split) — one pooled
  // anchor teacher plus two co-teachers.
  if (o.electives) {
    for (let f = Math.ceil(o.forms / 2) + 1; f <= o.forms; f++) {
      const formClasses = classes.filter((c) => c.form === f);
      if (formClasses.length < 2) continue;
      const lpw = 3;
      const anchor = subj(`EL${f}A`, 1);
      const others = [subj(`EL${f}B`, 1), subj(`EL${f}C`, 1)];
      const tA = teacherFor(`EL${f}A`, lpw);
      const tB = teacherFor(`EL${f}B`, lpw);
      const tC = teacherFor(`EL${f}C`, lpw);
      linkedClassGroups.push({ subjectIds: [anchor, ...others], classIds: formClasses.map((c) => c.id) });
      for (const c of formClasses) {
        requirements.push({ classId: c.id, subjectId: anchor, lessonsPerWeek: lpw });
        teacherAssignments.push({ classId: c.id, subjectId: anchor, teacherId: tA });
        coTeachers.push({ classId: c.id, subjectId: anchor, teacherIds: [tB, tC] });
        used.set(c.id, used.get(c.id)! + lpw);
      }
    }
  }

  if (o.triple) {
    for (const c of classes.filter((x) => x.form === o.forms)) {
      if (used.get(c.id)! + 3 > target) continue;
      const id = subj("PRAC", 3, "Workshop");
      requirements.push({ classId: c.id, subjectId: id, lessonsPerWeek: 1 });
      teacherAssignments.push({ classId: c.id, subjectId: id, teacherId: teacherFor("PRAC", 3) });
      used.set(c.id, used.get(c.id)! + 3);
    }
  }

  for (const c of classes) {
    for (const item of CATALOGUE) {
      const left = target - used.get(c.id)!;
      if (left <= 0) break;
      let lpw = item.lpw;
      while (lpw > 0 && lpw * item.dur > left) lpw--;
      if (lpw === 0) continue;
      const id = subj(item.code, item.dur, item.room);
      requirements.push({ classId: c.id, subjectId: id, lessonsPerWeek: lpw });
      teacherAssignments.push({ classId: c.id, subjectId: id, teacherId: teacherFor(item.code, lpw * item.dur) });
      used.set(c.id, used.get(c.id)! + lpw * item.dur);
    }
    // top up with single lessons so the class reaches its target exactly
    let left = target - used.get(c.id)!;
    for (const r of requirements) {
      if (left <= 0) break;
      if (r.classId !== c.id) continue;
      const s = subjects.find((x) => x.id === r.subjectId)!;
      if (s.doubleLesson || s.periodsPerLesson || s.code.startsWith("EL")) continue;
      const tid = teacherAssignments.find((a) => a.classId === c.id && a.subjectId === r.subjectId)!.teacherId;
      if ((load.get(tid) ?? 0) + 1 > o.teacherLoad + 2) continue;
      r.lessonsPerWeek++;
      load.set(tid, (load.get(tid) ?? 0) + 1);
      left--;
    }
  }

  // part-time teachers: one whole day off, or every afternoon off
  const teacherUnavailability: CpSatInput["teacherUnavailability"] = [];
  for (const t of teachers) {
    if (rnd() >= (o.partTime ?? 0)) continue;
    if ((load.get(t.id) ?? 0) > week * 0.6) continue; // keep it satisfiable
    if (rnd() < 0.5) {
      const day = o.days[Math.floor(rnd() * o.days.length)];
      for (let p = 1; p <= P; p++) teacherUnavailability.push({ teacherId: t.id, dayOfWeek: day, period: p });
    } else {
      const lastBlock = o.blocks[o.blocks.length - 1];
      for (const day of o.days) for (let p = P - lastBlock + 1; p <= P; p++) teacherUnavailability.push({ teacherId: t.id, dayOfWeek: day, period: p });
    }
  }

  // locked lessons: taken out of the requirement, pinned at a fixed position
  const lockedSlots: NonNullable<CpSatInput["lockedSlots"]> = [];
  const blocked = new Set(teacherUnavailability.map((u) => `${u.teacherId}|${u.dayOfWeek}|${u.period}`));
  const pinned = new Set<string>();
  for (let i = 0; i < (o.locks ?? 0) && i < classes.length; i++) {
    const c = classes[i];
    const r = requirements.find((x) => x.classId === c.id && x.subjectId === subjectIds.get("MAT"));
    if (!r || r.lessonsPerWeek < 2) continue;
    const tid = teacherAssignments.find((a) => a.classId === c.id && a.subjectId === r.subjectId)!.teacherId;
    const day = o.days[i % o.days.length];
    const period = (i % P) + 1;
    if (blocked.has(`${tid}|${day}|${period}`) || pinned.has(`${tid}|${day}|${period}`)) continue;
    pinned.add(`${tid}|${day}|${period}`);
    r.lessonsPerWeek--;
    lockedSlots.push({ classId: c.id, subjectId: r.subjectId, dayOfWeek: day, period });
  }

  const sessionPreferences: CpSatInput["sessionPreferences"] = [
    ...(o.hardMorning ?? []).map((code) => ({ subjectCode: code, preferredSession: "MORNING" as Session, isHard: true })),
    ...(o.softMorning ?? []).map((code) => ({ subjectCode: code, preferredSession: "MORNING" as Session, isHard: false })),
  ];

  const rooms: NonNullable<CpSatInput["rooms"]> = [];
  if (o.labs && o.labs > 0) {
    rooms.push({ type: "Lab", count: o.labs });
    rooms.push({ type: "Computer Lab", count: 1 });
    rooms.push({ type: "Workshop", count: 1, names: ["Main Workshop"] });
  }

  return {
    subjects, classes, teachers, requirements, teacherAssignments, teacherUnavailability, sessionPreferences,
    config: {
      academicYear: "2026", term: 1, operatingDays: o.days,
      maxLessonsPerTeacherPerDay: o.teacherDailyCap, templateColumns: cols,
    },
    linkedClassGroups, coTeachers, lockedSlots, rooms,
    ...(o.subjectDailyCap ? { maxLessonsPerSubjectPerDay: o.subjectDailyCap } : {}),
  };
}

export const WEEK = [0, 1, 2, 3, 4];

/** Named scenarios, from a typical school up to deliberately nasty ones. */
export const SCENARIOS: Array<{ name: string; input: () => CpSatInput; expectAllPlaced: boolean }> = [
  { name: "demo school (doubles 2 blocks/wk)", input: () => demoSchool(2), expectAllPlaced: true },
  {
    name: "typical: 16 classes, 85% full",
    input: () => makeSchool({ seed: 1, forms: 4, streams: 4, blocks: [3, 3, 3], days: WEEK, fill: 0.85, teacherLoad: 26, teacherDailyCap: 7, softMorning: ["MAT"] }),
    expectAllPlaced: true,
  },
  {
    name: "full week: 16 classes, every period taught",
    input: () => makeSchool({ seed: 2, forms: 4, streams: 4, blocks: [3, 3, 3], days: WEEK, fill: 1, teacherLoad: 28, teacherDailyCap: 7 }),
    expectAllPlaced: true,
  },
  {
    name: "electives + labs + part-timers + locks",
    input: () => makeSchool({ seed: 3, forms: 4, streams: 4, blocks: [2, 2, 3, 2], days: WEEK, fill: 0.95, teacherLoad: 26, teacherDailyCap: 7, partTime: 0.2, electives: true, labs: 6, triple: true, locks: 10, hardMorning: ["MAT"], softMorning: ["ENG"] }),
    expectAllPlaced: true,
  },
  {
    name: "large: 32 classes, full week, electives",
    input: () => makeSchool({ seed: 4, forms: 4, streams: 8, blocks: [3, 3, 3], days: WEEK, fill: 1, teacherLoad: 30, teacherDailyCap: 8, partTime: 0.1, electives: true, labs: 14, locks: 12 }),
    expectAllPlaced: true,
  },
  {
    name: "six-day week, 7 periods, subject cap 2/day",
    input: () => makeSchool({ seed: 5, forms: 6, streams: 3, blocks: [2, 3, 2], days: [0, 1, 2, 3, 4, 5], fill: 0.9, teacherLoad: 30, teacherDailyCap: 6, partTime: 0.15, electives: true, subjectDailyCap: 2 }),
    expectAllPlaced: true,
  },
  {
    name: "very large: 48 classes, 95% full",
    input: () => makeSchool({ seed: 6, forms: 6, streams: 8, blocks: [3, 3, 3], days: WEEK, fill: 0.95, teacherLoad: 30, teacherDailyCap: 8, partTime: 0.1, electives: true, labs: 21, triple: true, locks: 20, softMorning: ["MAT", "PHY"] }),
    expectAllPlaced: true,
  },
  {
    name: "teachers stretched to the limit",
    input: () => makeSchool({ seed: 7, forms: 4, streams: 5, blocks: [3, 3, 3], days: WEEK, fill: 1, teacherLoad: 38, teacherDailyCap: 8, partTime: 0, electives: true }),
    expectAllPlaced: false,
  },
  {
    name: "scarce labs (1 lab for all sciences)",
    input: () => makeSchool({ seed: 8, forms: 4, streams: 4, blocks: [3, 3, 3], days: WEEK, fill: 0.9, teacherLoad: 26, teacherDailyCap: 7, labs: 1 }),
    expectAllPlaced: false,
  },
];
