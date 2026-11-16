/**
 * Server-only assessment auth utility for the 8-4-4 framework.
 * Import only inside Server Components and API route handlers.
 *
 * NOTE: AssessmentRole and AssessmentRoleType come from @prisma/client only
 * after `prisma generate` has been run against the current schema. Until then
 * we define compatible inline types so the file compiles cleanly.
 */

import { prisma } from "@/lib/prisma";
import { getEffectivePermissions, getTeacherEffectivePermissions } from "@/lib/permissions";
import type { User } from "@prisma/client";

// ---------------------------------------------------------------------------
// Inline types that mirror the Prisma-generated ones.
// Replace with imports from "@prisma/client" once `prisma generate` succeeds.
// ---------------------------------------------------------------------------

type AssessmentRoleType =
  | "SUBJECT_TEACHER"
  | "CLASS_TEACHER"
  | "HOD"
  | "EXAM_OFFICER"
  | "DIRECTOR"
  | "PARENT_VIEWER";

interface AssessmentRoleRow {
  id: string;
  role: AssessmentRoleType;
  subjectId: string | null;
  learningAreaId: string | null;
  competencyUnitId: string | null;
  frameworkId: string;
  teacherId: string;
  schoolId: string;
}

// ---------------------------------------------------------------------------
// Public interface
// ---------------------------------------------------------------------------

export interface AssessmentActor {
  user: User;
  /** Minimal teacher shape — only fields we actually read. */
  teacher: { id: string } | null;
  roles: AssessmentRoleRow[];
  isPrincipal: boolean;
  /** classId that this teacher is the class teacher of (null if none). */
  classTeacherOfId: string | null;
  adminCanView: boolean;
  adminCanManage: boolean;
  /**
   * Subject IDs assigned to this teacher via the timetable (ClassSubjectTeacher
   * + ClassElectiveGroupTeacher). Used as a fallback when no explicit
   * AssessmentRole rows have been configured for the teacher.
   */
  assignedSubjectIds: Set<string>;
  /**
   * The specific (classId, subjectId) pairs backing assignedSubjectIds, keyed
   * as `${classId}::${subjectId}`. A teacher assigned a subject in one class
   * is NOT automatically authorized to enter marks for a different class —
   * this is what canEnterMarks checks against when a classId is supplied.
   */
  assignedClassSubjectPairs: Set<string>;
  /**
   * True when a TEACHER holds ASSESSMENTS canManage through the general RBAC
   * system (e.g. granted "Full Admin Access" via a StaffRole) — separate from
   * this module's own AssessmentRole/timetable-based grants, which only ever
   * cover a teacher's own classes and subjects. Without this, a teacher given
   * school-wide rights through Full Admin Access could see the marksheet
   * screens but every save would 403, because canEnterMarks had no idea that
   * grant existed.
   */
  teacherFullAccess: boolean;
}

// ---------------------------------------------------------------------------
// resolveAssessmentActor
// ---------------------------------------------------------------------------

export async function resolveAssessmentActor(
  user: User,
  schoolId: string
): Promise<AssessmentActor> {
  // For ADMIN_STAFF, check module permissions via the same multi-role-aware
  // resolver used everywhere else (getEffectivePermissions unions every role
  // assigned through UserStaffRole, falling back to the legacy staffRoleId
  // column only when no multi-role rows exist). Reading user.staffRoleId
  // directly here would miss Full Admin Access granted purely through a
  // second/third assigned role, silently 403'ing an otherwise-authorized admin.
  let adminCanView = false;
  let adminCanManage = false;
  if (user.role === "ADMIN_STAFF") {
    const adminPerms = await getEffectivePermissions(user);
    adminCanView = !!adminPerms.ASSESSMENTS?.canView;
    adminCanManage = !!adminPerms.ASSESSMENTS?.canManage;
  }

  // Fetch the teacher row (minimal select — only what we need).
  const teacherRow = await prisma.teacher.findUnique({
    where: { userId: user.id },
    select: {
      id: true,
      classTeacherOf: { select: { id: true } },
      subjectAssignments: { select: { subjectId: true, classId: true } },
      classElectiveGroupTeachers: { select: { subjectId: true, classId: true } },
    },
  });

  const classTeacherOfId = teacherRow?.classTeacherOf?.id ?? null;

  // Build the set of subjects this teacher is assigned to via the timetable.
  // This is used as a fallback when no explicit AssessmentRole rows exist.
  const assignedSubjectIds = new Set<string>([
    ...(teacherRow?.subjectAssignments.map((a) => a.subjectId) ?? []),
    ...(teacherRow?.classElectiveGroupTeachers.map((a) => a.subjectId) ?? []),
  ]);

  // The (classId, subjectId) pairs backing the set above — a subject teacher
  // assigned to teach Biology in Form 2 East should not be able to enter
  // marks for Biology in a class they were never assigned.
  const assignedClassSubjectPairs = new Set<string>([
    ...(teacherRow?.subjectAssignments.map((a) => `${a.classId}::${a.subjectId}`) ?? []),
    ...(teacherRow?.classElectiveGroupTeachers.map((a) => `${a.classId}::${a.subjectId}`) ?? []),
  ]);

  // A teacher holding ASSESSMENTS canManage through the general RBAC system
  // (Full Admin Access or an explicit module grant) gets full access here
  // too — this module's own role/timetable grants only ever cover a
  // teacher's own classes, which would otherwise leave a school-wide grant
  // with no effect on the marksheet screens at all.
  let teacherFullAccess = false;
  if (user.role === "TEACHER") {
    const teacherPerms = await getTeacherEffectivePermissions(user);
    teacherFullAccess = !!teacherPerms.ASSESSMENTS?.canManage;
  }

  // Fetch assessment roles for this teacher across ALL frameworks in this school.
  // Roles are not tied to a specific academic year — a HOD/subject teacher
  // assignment remains valid even after a new framework is created for a new year.
  const roles: AssessmentRoleRow[] = teacherRow
    ? await (prisma as any).assessmentRole.findMany({ // eslint-disable-line @typescript-eslint/no-explicit-any
        where: { teacherId: teacherRow.id, schoolId },
      }) as AssessmentRoleRow[]
    : [];

  // There is no UI/API anywhere in the app that creates AssessmentRole rows —
  // the Principal appoints a HOD purely through Department.headTeacherId
  // (PATCH /api/departments/[id]). Without this, that appointment would be
  // invisible everywhere the assessment module checks for an actual "HOD"
  // AssessmentRole row (dept dashboard, ranking, papers, report cards, etc.),
  // so we synthesize one HOD role row per subject in their department here —
  // the single place every other check in this file and its callers reads from.
  if (teacherRow) {
    const headedDept = await prisma.department.findFirst({
      where: { schoolId, headTeacherId: teacherRow.id },
      select: { id: true },
    });
    if (headedDept) {
      // The department appointment defines what this HOD covers: an
      // unscoped HOD row (subjectId null, e.g. from the demo seed) would
      // otherwise extend it to every subject in the school.
      for (let i = roles.length - 1; i >= 0; i--) {
        if (roles[i].role === "HOD" && roles[i].subjectId === null && roles[i].learningAreaId === null) roles.splice(i, 1);
      }
      const deptSubjects = await prisma.subject.findMany({
        where: { schoolId, departmentId: headedDept.id },
        select: { id: true },
      });
      for (const s of deptSubjects) {
        roles.push({
          id: `synthetic-hod-${headedDept.id}-${s.id}`,
          role: "HOD",
          subjectId: s.id,
          learningAreaId: null,
          competencyUnitId: null,
          frameworkId: "",
          teacherId: teacherRow.id,
          schoolId,
        });
      }
    }
  }

  // Same for class teachers: the Principal appoints them through
  // SchoolClass.classTeacherId and nothing creates a CLASS_TEACHER
  // AssessmentRole row. Synthesize one so the appointment counts; every check
  // below limits it to classTeacherOfId.
  if (teacherRow && classTeacherOfId && !roles.some((r) => r.role === "CLASS_TEACHER")) {
    roles.push({
      id: `synthetic-class-teacher-${classTeacherOfId}`,
      role: "CLASS_TEACHER",
      subjectId: null,
      learningAreaId: null,
      competencyUnitId: null,
      frameworkId: "",
      teacherId: teacherRow.id,
      schoolId,
    });
  }

  return {
    user,
    teacher: teacherRow ? { id: teacherRow.id } : null,
    roles,
    isPrincipal: user.role === "PRINCIPAL",
    classTeacherOfId,
    adminCanView,
    adminCanManage,
    assignedSubjectIds,
    assignedClassSubjectPairs,
    teacherFullAccess,
  };
}

// ---------------------------------------------------------------------------
// Role-check helpers
// ---------------------------------------------------------------------------

function hasRole(actor: AssessmentActor, ...types: AssessmentRoleType[]): boolean {
  return actor.roles.some((r) => types.includes(r.role));
}

function hasRoleForSubject(
  actor: AssessmentActor,
  role: AssessmentRoleType,
  subjectId: string
): boolean {
  return actor.roles.some(
    (r) => r.role === role && (r.subjectId === subjectId || r.subjectId === null)
  );
}

// ---------------------------------------------------------------------------
// Public guard functions
// ---------------------------------------------------------------------------

/**
 * @param classId The class the marks are being entered for. When supplied,
 *   the timetable fallback (assignedSubjectIds) is scoped to only the
 *   classes this teacher is actually assigned that subject in — being the
 *   Biology teacher for Form 2 East does not authorize entering Biology
 *   marks for Form 3 West. Omit only for subject-wide operations that are
 *   not tied to a specific class (e.g. defining a paper for a subject).
 */
export function canEnterMarks(actor: AssessmentActor, subjectId: string, classId?: string): boolean {
  if (actor.user.role === "ADMIN_STAFF") return actor.adminCanManage;
  if (actor.isPrincipal) return true;
  if (actor.teacherFullAccess) return true;
  if (hasRole(actor, "DIRECTOR", "EXAM_OFFICER")) return true;
  if (isClassTeacherFor(actor, classId)) return true;
  if (hasRoleForSubject(actor, "SUBJECT_TEACHER", subjectId)) return true;
  // Fallback: teacher assigned via timetable (ClassSubjectTeacher / elective group)
  if (classId) {
    if (actor.assignedClassSubjectPairs.has(`${classId}::${subjectId}`)) return true;
  } else if (actor.assignedSubjectIds.has(subjectId)) {
    return true;
  }
  return false;
}

/**
 * @param classId When supplied, class-teacher and timetable grants count only
 *   for that class: the Form 2 East Biology teacher may not read the Form 3
 *   West Biology marksheet. HODs keep subject-wide read access.
 */
export function canViewMarksheet(actor: AssessmentActor, subjectId?: string, classId?: string): boolean {
  if (actor.user.role === "ADMIN_STAFF") return actor.adminCanView || actor.adminCanManage;
  if (actor.isPrincipal) return true;
  if (actor.teacherFullAccess) return true;
  if (hasRole(actor, "DIRECTOR", "EXAM_OFFICER")) return true;
  if (isClassTeacherFor(actor, classId)) return true;
  if (subjectId && hasRoleForSubject(actor, "SUBJECT_TEACHER", subjectId)) return true;
  if (subjectId) {
    const isHodForSubject = actor.roles.some(
      (r) => r.role === "HOD" && (r.subjectId === subjectId || r.subjectId === null)
    );
    if (isHodForSubject) return true;
    // Fallback: teacher assigned via timetable (ClassSubjectTeacher / elective group)
    if (classId) return actor.assignedClassSubjectPairs.has(`${classId}::${subjectId}`);
    if (actor.assignedSubjectIds.has(subjectId)) return true;
  } else {
    if (hasRole(actor, "HOD")) return true;
    // Fallback: any timetable assignment (in this class, when one is given)
    if (classId) {
      for (const pair of actor.assignedClassSubjectPairs) if (pair.startsWith(`${classId}::`)) return true;
      return false;
    }
    if (actor.assignedSubjectIds.size > 0) return true;
  }
  return false;
}

/**
 * Class-teacher grant. With a classId it holds only for the teacher's own
 * class; without one (subject-wide actions such as adding a paper) it holds
 * for any appointed class teacher, since their class takes every subject.
 */
function isClassTeacherFor(actor: AssessmentActor, classId?: string): boolean {
  if (actor.classTeacherOfId === null || !hasRole(actor, "CLASS_TEACHER")) return false;
  return !classId || classId === actor.classTeacherOfId;
}

/**
 * CBE performance-level entry for one learning area in one class.
 *
 * Learning areas are not linked to subjects in the schema, so the timetable
 * fallback matches a subject the teacher is assigned in that class by name or
 * code (learning area "Mathematics" ↔ subject "Mathematics" / "MATH").
 * `subjects` maps subjectId → { name, code } for the teacher's assigned subjects.
 */
export function canEnterCbeMarks(
  actor: AssessmentActor,
  learningArea: { id: string; name: string; code: string | null },
  classId: string,
  subjects: Map<string, { name: string; code: string | null }>,
): boolean {
  if (actor.user.role === "ADMIN_STAFF") return actor.adminCanManage;
  if (actor.isPrincipal || actor.teacherFullAccess) return true;
  if (hasRole(actor, "DIRECTOR", "EXAM_OFFICER")) return true;
  if (isClassTeacherFor(actor, classId)) return true;
  if (actor.roles.some((r) =>
    (r.role === "SUBJECT_TEACHER" || r.role === "HOD") && r.learningAreaId === learningArea.id)) return true;
  const norm = (v: string | null | undefined) => (v ?? "").trim().toLowerCase();
  const areaKeys = new Set([norm(learningArea.name), norm(learningArea.code)].filter(Boolean));
  for (const pair of actor.assignedClassSubjectPairs) {
    const [cid, sid] = pair.split("::");
    if (cid !== classId) continue;
    const s = subjects.get(sid);
    if (s && (areaKeys.has(norm(s.name)) || areaKeys.has(norm(s.code)))) return true;
  }
  return false;
}

export function canAccessDashboard(actor: AssessmentActor): boolean {
  if (actor.user.role === "ADMIN_STAFF") return actor.adminCanView || actor.adminCanManage;
  if (actor.isPrincipal) return true;
  if (hasRole(actor, "DIRECTOR", "EXAM_OFFICER", "HOD")) return true;
  // Teachers can access dashboard analytics for their assigned classes/subjects.
  if (actor.teacher !== null) return true;
  return false;
}

export function canGenerateReportCard(actor: AssessmentActor, classId: string): boolean {
  if (actor.user.role === "ADMIN_STAFF") return actor.adminCanView || actor.adminCanManage;
  if (actor.isPrincipal) return true;
  if (actor.teacherFullAccess) return true;
  if (hasRole(actor, "DIRECTOR", "EXAM_OFFICER")) return true;
  if (actor.classTeacherOfId === classId && hasRole(actor, "CLASS_TEACHER")) return true;
  return false;
}

export function canReadPeriods(actor: AssessmentActor): boolean {
  // Any authenticated user may read the period list — it contains no sensitive
  // mark data and is needed to populate filter bars for all roles.
  // Principals are always permitted; for other roles we still require some
  // form of assessment access (own role, admin permission, or class-teacher
  // assignment) so that completely unrelated staff accounts are excluded.
  if (actor.isPrincipal) return true;
  if (actor.user.role === "ADMIN_STAFF") return actor.adminCanView || actor.adminCanManage;
  // Teachers: permit if they have any assessment role, are a class teacher,
  // or the school has no 8-4-4 framework yet (roles array will be empty but
  // the teacher is legitimately using a CBE framework).
  if (actor.teacher !== null) return true;
  return canViewMarksheet(actor) || canAccessDashboard(actor);
}

/**
 * Loads what canEnterCbeMarks needs for one learning area and returns a check
 * per class. Use it once per request, then call the result for each
 * student's class.
 */
export async function cbeEntryChecker(
  actor: AssessmentActor,
  learningAreaId: string,
  schoolId: string,
): Promise<(classId: string) => boolean> {
  const [area, subjects] = await Promise.all([
    prisma.learningArea.findFirst({
      where: { id: learningAreaId, schoolId },
      select: { id: true, name: true, code: true },
    }),
    actor.assignedSubjectIds.size
      ? prisma.subject.findMany({
          where: { id: { in: [...actor.assignedSubjectIds] }, schoolId },
          select: { id: true, name: true, code: true },
        })
      : Promise.resolve([] as Array<{ id: string; name: string; code: string | null }>),
  ]);
  if (!area) return () => false;
  const map = new Map(subjects.map((s) => [s.id, { name: s.name, code: s.code }]));
  return (classId: string) => canEnterCbeMarks(actor, area, classId, map);
}

/**
 * Adding, renaming or removing a paper changes the subject for every class,
 * so it takes subject-level authority: principal, full-access staff, exam
 * officer/director, the subject's HOD, or a teacher of that subject. Being a
 * class teacher is not enough.
 */
export function canManagePapers(actor: AssessmentActor, subjectId: string): boolean {
  if (actor.user.role === "ADMIN_STAFF") return actor.adminCanManage;
  if (actor.isPrincipal || actor.teacherFullAccess) return true;
  if (hasRole(actor, "DIRECTOR", "EXAM_OFFICER")) return true;
  if (actor.roles.some((r) => (r.role === "HOD" || r.role === "SUBJECT_TEACHER") &&
    (r.subjectId === subjectId || (r.role === "HOD" && r.subjectId === null)))) return true;
  return actor.assignedSubjectIds.has(subjectId);
}
