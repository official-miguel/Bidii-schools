/**
 * POST /api/auth/change-password
 *
 * First-login mandatory password change.
 *
 * Flow:
 *   • Teacher logs in for the first time using the school slug as their password.
 *   • mustChangePassword === true, so the ForcePasswordChangeModal is shown.
 *   • The modal submits ONLY { newPassword, confirmPassword } — no "current password"
 *     field is needed because the user already proved identity at login.
 *   • This route hashes and saves the new password, clears mustChangePassword,
 *     and rotates the session.
 *
 * Guard: the new password CANNOT equal the school's slug (with or without a
 * leading "@").  This ensures the initial shared password is permanently retired.
 */

import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import {
  hashPassword,
  createSession,
  SESSION_COOKIE,
  SESSION_TTL_MS,
  getCurrentUser,
} from "@/lib/auth";
import { tdAuthEnabled } from "@/lib/td-auth";
import { alertPasswordChanged, changeFollowsReset } from "@/lib/security-alerts";

const schema = z.object({
  newPassword: z
    .string()
    .min(8, "New password must be at least 8 characters.")
    .regex(/[A-Z]/, "Include at least one uppercase letter.")
    .regex(/[0-9]/, "Include at least one number."),
  confirmPassword: z.string(),
}).superRefine((data, ctx) => {
  if (data.newPassword !== data.confirmPassword) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "Passwords do not match.",
      path: ["confirmPassword"],
    });
  }
});

export async function POST(req: NextRequest) {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ error: "Not authenticated." }, { status: 401 });
  }

  // Super admins share one password with the Trillionaire Designs app, and it
  // is changed there; a change here would make the two disagree.
  if (user.role === "SUPER_ADMIN" && tdAuthEnabled()) {
    return NextResponse.json(
      { error: "Your password is shared with the Trillionaire Designs app. Change it there." },
      { status: 409 }
    );
  }

  const body = await req.json().catch(() => null);
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.errors[0]?.message || "Invalid input." },
      { status: 400 }
    );
  }

  const { newPassword } = parsed.data;

  // ── Guard: new password cannot be the school's slug ─────────────────────
  // Super admins have no schoolId, so skip this check for them.
  const school = user.schoolId
    ? await prisma.school.findUnique({
        where:  { id: user.schoolId },
        select: { slug: true },
      })
    : null;

  if (school) {
    const normNew  = newPassword.replace(/^@/, "").toLowerCase();
    const normSlug = school.slug.replace(/^@/, "").toLowerCase();
    if (normNew === normSlug) {
      return NextResponse.json(
        {
          error:
            "You cannot use the school identifier as your password. " +
            "Please choose a personal password.",
        },
        { status: 400 }
      );
    }
  }

  // ── Guard: a parent cannot keep a child's admission number as the password ──
  // That number is their first-login password and must be retired here, exactly
  // like the school slug is for staff.
  if (user.role === "PARENT") {
    const parent = await prisma.parent.findUnique({
      where:  { userId: user.id },
      select: { students: { select: { student: { select: { admissionNumber: true } } } } },
    });
    const typed = newPassword.trim().toLowerCase();
    const reusesAdmission = (parent?.students ?? []).some(
      (l) => (l.student.admissionNumber ?? "").trim().toLowerCase() === typed
    );
    if (reusesAdmission) {
      return NextResponse.json(
        {
          error:
            "You cannot use your child's admission number as your password. " +
            "Please choose a personal password.",
        },
        { status: 400 }
      );
    }
  }

  const newHash = await hashPassword(newPassword);

  // Alert the owner unless this is them setting their first password: a
  // change after a reset (or a voluntary one) is the event worth knowing about.
  const shouldAlert = !user.mustChangePassword || (await changeFollowsReset(user.id));

  // Save new password and clear the force-change flag
  await prisma.user.update({
    where: { id: user.id },
    data:  { passwordHash: newHash, mustChangePassword: false },
  });

  // Rotate sessions — end every session on the old password (this device and
  // any other: someone who signed in with the starter password must not stay
  // signed in), then issue a fresh one for this device.
  await prisma.session.deleteMany({ where: { userId: user.id } }).catch(() => {});
  const newToken = await createSession(user.id);

  const res = NextResponse.json({ ok: true });
  res.cookies.set(SESSION_COOKIE, newToken, {
    httpOnly: true,
    secure:   process.env.NODE_ENV === "production",
    sameSite: "lax",
    path:     "/",
    maxAge:   Math.floor(SESSION_TTL_MS / 1000),
  });

  if (shouldAlert) {
    await alertPasswordChanged(
      { id: user.id, email: user.email, role: user.role, schoolId: user.schoolId },
      req
    );
  }
  return res;
}
