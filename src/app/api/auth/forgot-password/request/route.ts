/**
 * POST /api/auth/forgot-password/request
 *
 * Step 1 of the forgot-password OTP flow.
 *
 * • Resolves the identifier to a User (same logic as login).
 * • Rate-limits: max 3 requests per 15 min per identifier (fail-closed).
 * • Generates a 6-digit OTP, bcrypt-hashes it, stores in PasswordResetOtp.
 * • Sends it where the person asked from: typed an email → the code is
 *   emailed (Resend, Bidii's own domain); typed a phone → SMS via
 *   dispatchPlatformSms (the platform OTP account, never the school's own
 *   SMS credentials) to Teacher.phone / Parent.phone.
 * • Always returns the same generic success response to prevent enumeration.
 */

import { NextRequest, NextResponse }            from "next/server";
import { z }                                    from "zod";
import bcrypt                                   from "bcryptjs";
import { randomInt }                            from "crypto";
import { prisma }                               from "@/lib/prisma";
import { resolveUserByIdentifier, resolveUserPhone, resolveDisplayName } from "@/lib/identity";
import { maskEmail, resendConfigured, sendTemplate } from "@/lib/mailer";
import { passwordResetCode }                    from "@/emails/templates";
import { checkOtpRequestRateLimit }             from "@/lib/rateLimit";
import { dispatchPlatformSms }                  from "@/lib/messaging/dispatch";
import { tdAuthEnabled }                        from "@/lib/td-auth";

const schema = z.object({
  identifier: z.string().trim().min(1),
  schoolSlug: z.string().trim().optional().or(z.literal("")),
});

// Generic response — returned regardless of outcome to prevent enumeration.
// Built fresh per call: a Response body can only be sent once, so a shared
// module-level instance failed every request after the first.
const GENERIC_OK = () => NextResponse.json(
  { message: "If an account matches, a code has been sent." },
  { status: 200 }
);

export async function POST(req: NextRequest) {
  let body: unknown;
  try { body = await req.json(); }
  catch { return NextResponse.json({ error: "Invalid request." }, { status: 400 }); }

  const parsed = schema.safeParse(body);
  if (!parsed.success) return GENERIC_OK(); // never reveal parse errors

  const { identifier, schoolSlug } = parsed.data;

  // ── Rate limit (fail-open) ────────────────────────────────────────────────
  const rl = await checkOtpRequestRateLimit(identifier);
  if (!rl.allowed) {
    // Rate-limited — return generic to avoid timing oracle
    return GENERIC_OK();
  }

  // ── Resolve user ──────────────────────────────────────────────────────────
  const result = await resolveUserByIdentifier(
    identifier,
    schoolSlug || undefined
  );

  // Any non-found outcome: return generic (never reveal account existence)
  if (result.kind !== "found") return GENERIC_OK();

  const { user } = result;

  // Super admins reset their shared password in the Trillionaire Designs app.
  if (user.role === "SUPER_ADMIN" && tdAuthEnabled()) return GENERIC_OK();

  // ── Generate the OTP ──────────────────────────────────────────────────────
  const otp       = String(randomInt(100000, 1000000)); // 6 digits, CSPRNG
  const otpHash   = await bcrypt.hash(otp, 12);
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000); // 10 minutes

  // ── Email channel: the person typed their email address ──────────────────
  // The code goes to the address they typed, the same way the SMS path sends
  // it to the phone they typed. Parents have no email, so they always get SMS.
  const userEmail = user.email?.trim();
  if (identifier.includes("@") && userEmail && resendConfigured()) {
    const [, emailResult] = await Promise.all([
      prisma.passwordResetOtp.create({
        // `phone` holds the recipient this code went to (here, the email).
        data: { userId: user.id, phone: userEmail, otpHash, expiresAt },
      }),
      sendTemplate(
        passwordResetCode,
        userEmail,
        { name: await resolveDisplayName(user.id, user.role), code: otp, expiresInMinutes: 10 },
        { tag: "security_password-reset" }
      ),
    ]);
    if (emailResult.status === "FAILED") {
      console.error(`[forgot-password] OTP email to ${maskEmail(userEmail)} failed: ${emailResult.error}`);
    }
    return GENERIC_OK();
  }

  // ── SMS channel ───────────────────────────────────────────────────────────
  const phone = await resolveUserPhone(user.id, user.role);
  if (!phone) return GENERIC_OK(); // no phone on file — generic response

  // Storing the OTP and sending the SMS don't depend on each other's result,
  // so they run concurrently instead of back-to-back — the DB write used to
  // sit entirely in front of the (much slower) provider call for no reason.
  const [, dispatchResult] = await Promise.all([
    prisma.passwordResetOtp.create({
      data: { userId: user.id, phone, otpHash, expiresAt },
    }),
    // dispatchPlatformSms has its own bounded timeout (see dispatch.ts) —
    // it never throws, so a slow/unreachable gateway can't hang this route.
    dispatchPlatformSms(
      phone,
      `Your Bidii password reset code is ${otp}. It expires in 10 minutes. ` +
      `If you didn't request this, ignore this message.`
    ),
  ]);

  // The response is always generic (anti-enumeration), but a failed send is
  // still worth a server-side trace — otherwise "my OTP never arrived" is
  // undiagnosable. This never reaches the client.
  if (dispatchResult.status === "FAILED") {
    console.error(`[forgot-password] OTP SMS to ${phone.slice(-4).padStart(phone.length, "*")} failed: ${dispatchResult.errorDetail}`);
  }

  return GENERIC_OK();
}
