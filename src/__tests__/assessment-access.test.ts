/**
 * Who may enter and view marks: the pure checks in lib/assessment/auth844.
 */
jest.mock("@/lib/prisma", () => ({ prisma: {} }));
jest.mock("@/lib/permissions", () => ({
  getEffectivePermissions: jest.fn(),
  getTeacherEffectivePermissions: jest.fn(),
}));

import {
  canEnterMarks, canViewMarksheet, canGenerateReportCard, canEnterCbeMarks, canManagePapers,
  type AssessmentActor,
} from "@/lib/assessment/auth844";

type Role = AssessmentActor["roles"][number];
const role = (r: Partial<Role> & Pick<Role, "role">): Role => ({
  id: "r", subjectId: null, learningAreaId: null, competencyUnitId: null,
  frameworkId: "", teacherId: "t1", schoolId: "s", ...r,
});

function actor(over: Partial<AssessmentActor> = {}): AssessmentActor {
  return {
    user: { id: "u1", role: "TEACHER" } as AssessmentActor["user"],
    teacher: { id: "t1" },
    roles: [],
    isPrincipal: false,
    classTeacherOfId: null,
    adminCanView: false,
    adminCanManage: false,
    assignedSubjectIds: new Set(),
    assignedClassSubjectPairs: new Set(),
    teacherFullAccess: false,
    ...over,
  };
}

const subjectTeacher = actor({
  assignedSubjectIds: new Set(["MAT"]),
  assignedClassSubjectPairs: new Set(["F1W::MAT"]),
});
const classTeacher = actor({
  classTeacherOfId: "F2E",
  roles: [role({ role: "CLASS_TEACHER" })],
});
const hod = actor({ roles: [role({ role: "HOD", subjectId: "BIO" })] });

describe("marks entry", () => {
  it("subject teacher: own class and subject only", () => {
    expect(canEnterMarks(subjectTeacher, "MAT", "F1W")).toBe(true);
    expect(canEnterMarks(subjectTeacher, "MAT", "F1E")).toBe(false);
    expect(canEnterMarks(subjectTeacher, "BIO", "F1W")).toBe(false);
  });
  it("class teacher: any subject, own class only", () => {
    expect(canEnterMarks(classTeacher, "BIO", "F2E")).toBe(true);
    expect(canEnterMarks(classTeacher, "BIO", "F3W")).toBe(false);
  });
  it("HOD does not enter marks for classes they do not teach", () => {
    expect(canEnterMarks(hod, "BIO", "F1E")).toBe(false);
  });
  it("principal and full-access staff may enter anywhere; view-only admin may not", () => {
    expect(canEnterMarks(actor({ isPrincipal: true, user: { role: "PRINCIPAL" } as AssessmentActor["user"] }), "X", "Y")).toBe(true);
    expect(canEnterMarks(actor({ teacherFullAccess: true }), "X", "Y")).toBe(true);
    const viewer = actor({ user: { role: "ADMIN_STAFF" } as AssessmentActor["user"], teacher: null, adminCanView: true });
    expect(canEnterMarks(viewer, "X", "Y")).toBe(false);
  });
});

describe("marksheet viewing", () => {
  it("scopes timetable and class-teacher grants to the class", () => {
    expect(canViewMarksheet(subjectTeacher, "MAT", "F1W")).toBe(true);
    expect(canViewMarksheet(subjectTeacher, "MAT", "F1E")).toBe(false);
    expect(canViewMarksheet(classTeacher, "CHE", "F2E")).toBe(true);
    expect(canViewMarksheet(classTeacher, "CHE", "F3W")).toBe(false);
  });
  it("HOD reads their subject in every class", () => {
    expect(canViewMarksheet(hod, "BIO", "F4W")).toBe(true);
    expect(canViewMarksheet(hod, "MAT", "F4W")).toBe(false);
  });
});

describe("report cards", () => {
  it("class teacher for own class only", () => {
    expect(canGenerateReportCard(classTeacher, "F2E")).toBe(true);
    expect(canGenerateReportCard(classTeacher, "F3W")).toBe(false);
    expect(canGenerateReportCard(subjectTeacher, "F1W")).toBe(false);
  });
});

describe("CBE performance levels", () => {
  const maths = { id: "LA1", name: "Mathematics", code: "MATH" };
  const subjects = new Map([["MAT", { name: "Mathematics", code: "MAT" }]]);
  it("subject teacher assigned the matching subject in that class", () => {
    expect(canEnterCbeMarks(subjectTeacher, maths, "F1W", subjects)).toBe(true);
    expect(canEnterCbeMarks(subjectTeacher, maths, "F1E", subjects)).toBe(false);
    expect(canEnterCbeMarks(subjectTeacher, { id: "LA2", name: "Science", code: "SCI" }, "F1W", subjects)).toBe(false);
  });
  it("explicit learning-area role, and class teacher for own class", () => {
    const scoped = actor({ roles: [role({ role: "SUBJECT_TEACHER", learningAreaId: "LA1" })] });
    expect(canEnterCbeMarks(scoped, maths, "ANY", new Map())).toBe(true);
    expect(canEnterCbeMarks(classTeacher, maths, "F2E", new Map())).toBe(true);
    expect(canEnterCbeMarks(classTeacher, maths, "F3W", new Map())).toBe(false);
  });
});

describe("papers", () => {
  it("subject authority only; a class teacher alone may not define papers", () => {
    expect(canManagePapers(hod, "BIO")).toBe(true);
    expect(canManagePapers(hod, "HIS")).toBe(false);
    expect(canManagePapers(subjectTeacher, "MAT")).toBe(true);
    expect(canManagePapers(classTeacher, "HIS")).toBe(false);
  });
});
