/**
 * Releasing exam results to the parent portal.
 *
 * GET  /api/messaging/exam-results/release
 *   Every exam period with its release status, and whether the caller may
 *   release. Any signed-in staff member may read it: the status is shown to
 *   everyone on the Exam Results page.
 *
 * POST /api/messaging/exam-results/release   { periodId, release: boolean }
 *   Releases (or withdraws) one period's results. Principal, or a staff role
 *   granted "Release exam results" (RESULTS_RELEASE manage). Releasing tells
 *   each parent in the app that their child's results are ready.
 */
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { waitUntil } from "@vercel/functions";
import { prisma } from "@/lib/prisma";
import { getCurrentUser, requireSchoolRole } from "@/lib/auth";
import { requireSchoolPermission } from "@/lib/permissions";
import { notifyParents } from "@/lib/parentNotifications";

async function releaser() {
  return (await requireSchoolRole("PRINCIPAL")) ?? (await requireSchoolPermission("RESULTS_RELEASE", "manage"));
}

export async function GET() {
  const user = await getCurrentUser();
  if (!user?.schoolId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (user.role === "PARENT" || user.role === "STUDENT") {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const [periods, canRelease] = await Promise.all([
    prisma.assessmentPeriod.findMany({
      where: { schoolId: user.schoolId },
      orderBy: [{ academicYear: "desc" }, { term: "desc" }, { createdAt: "desc" }],
      select: { id: true, name: true, academicYear: true, term: true, isCurrent: true, resultsReleasedAt: true, resultsReleasedById: true },
    }),
    releaser().then(Boolean),
  ]);

  const byIds = [...new Set(periods.map((p) => p.resultsReleasedById).filter((v): v is string => !!v))];
  const [releasedBy, counts] = await Promise.all([
    byIds.length
      ? prisma.user.findMany({ where: { id: { in: byIds } }, select: { id: true, email: true, teacher: { select: { fullName: true } } } })
      : Promise.resolve([]),
    prisma.assessmentItem.groupBy({
      by: ["periodId"],
      where: { schoolId: user.schoolId, periodId: { in: periods.map((p) => p.id) } },
      _count: { _all: true },
    }),
  ]);
  const nameOf = new Map(releasedBy.map((u) => [u.id, u.teacher?.fullName ?? u.email ?? "Staff"]));
  const hasMarks = new Set(counts.filter((c) => c._count._all > 0).map((c) => c.periodId));

  return NextResponse.json({
    canRelease,
    periods: periods.map((p) => ({
      id: p.id,
      name: p.name,
      academicYear: p.academicYear,
      term: p.term,
      isCurrent: p.isCurrent,
      hasMarks: hasMarks.has(p.id),
      releasedAt: p.resultsReleasedAt?.toISOString() ?? null,
      releasedBy: p.resultsReleasedById ? nameOf.get(p.resultsReleasedById) ?? "Staff" : null,
    })),
  });
}

const schema = z.object({
  periodId: z.string().min(1),
  release: z.boolean(),
});

export async function POST(req: NextRequest) {
  const user = await releaser();
  if (!user) return NextResponse.json({ error: "Only the Principal or staff allowed to release results can do this." }, { status: 403 });

  const parsed = schema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: parsed.error.errors[0]?.message ?? "Invalid input." }, { status: 400 });
  const { periodId, release } = parsed.data;

  const period = await prisma.assessmentPeriod.findFirst({ where: { id: periodId, schoolId: user.schoolId } });
  if (!period) return NextResponse.json({ error: "Exam period not found." }, { status: 404 });

  if (release && period.resultsReleasedAt) {
    return NextResponse.json({ ok: true, releasedAt: period.resultsReleasedAt.toISOString(), alreadyReleased: true });
  }
  if (release) {
    const marks = await prisma.assessmentItem.count({ where: { periodId, schoolId: user.schoolId } });
    if (marks === 0) {
      return NextResponse.json({ error: `No marks have been entered for ${period.name} yet.` }, { status: 409 });
    }
  }

  const now = new Date();
  await prisma.$transaction([
    prisma.assessmentPeriod.update({
      where: { id: periodId },
      data: release
        ? { resultsReleasedAt: now, resultsReleasedById: user.id }
        : { resultsReleasedAt: null, resultsReleasedById: null },
    }),
    prisma.auditLog.create({
      data: {
        schoolId: user.schoolId,
        action: release ? "RESULTS_RELEASED" : "RESULTS_WITHDRAWN",
        performedById: user.id,
        performedAt: now,
        detail: { periodId, periodName: period.name, academicYear: period.academicYear },
      },
    }),
  ]);

  if (release) {
    const students = await prisma.assessmentItem.findMany({
      where: { periodId, schoolId: user.schoolId },
      select: { studentId: true },
      distinct: ["studentId"],
    });
    waitUntil((async () => {
      for (const { studentId } of students) {
        await notifyParents({
          schoolId: user.schoolId,
          studentId,
          module: "ACADEMIC",
          priority: "NORMAL",
          title: `${period.name} results are out`,
          body: `Your child's results for ${period.name} (${period.academicYear}) are now available in the app.`,
          dedupKey: `results-released:${periodId}:${studentId}`,
        });
      }
    })());
  }

  return NextResponse.json({ ok: true, releasedAt: release ? now.toISOString() : null });
}
