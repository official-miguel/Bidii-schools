import { NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth";
import { prisma } from "@/lib/prisma";

/**
 * GET /api/me
 *
 * Returns the current user's own profile data — safe, read-only snapshot.
 * Used by the My Profile page across all non-parent dashboards.
 */
export async function GET() {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  // For TEACHER: also fetch their staff record for richer profile info.
  const teacher =
    user.role === "TEACHER"
      ? await prisma.teacher.findUnique({
          where: { userId: user.id },
          select: {
            fullName: true,
            designation: true,
            email: true,
            phone: true,
            staffId: true,
            employmentStartDate: true,
            primaryDepartment: { select: { name: true } },
            classTeacherOf: { select: { name: true } },
          },
        })
      : null;

  // Parents have no email address (they sign in by phone); their name and
  // phone live on the Parent row.
  const parent =
    user.role === "PARENT"
      ? await prisma.parent.findFirst({
          where: { userId: user.id },
          select: { name: true, phone: true },
        })
      : null;

  const extra = user as unknown as { name?: string | null; phone?: string | null };

  return NextResponse.json({
    id:        user.id,
    email:     user.email ?? null,
    name:      parent?.name ?? extra.name ?? null,
    phone:     parent?.phone ?? extra.phone ?? null,
    role:      user.role,
    avatarUrl: user.avatarUrl ?? null,
    teacher,
  });
}
