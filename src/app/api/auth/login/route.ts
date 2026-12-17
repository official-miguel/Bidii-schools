/**
 * POST /api/auth/login
 *
 * Password-based login for all roles.
 *
 * SUPER_ADMIN:
 *   Looked up via raw SQL (bypasses the Prisma-generated Role enum so the
 *   query works even before `prisma generate` picks up SUPER_ADMIN).
 *
 * First-login flow for parents:
 *   • Parents sign in with their phone number.
 *   • Initial password = the admission number of any of their children.
 *   • It is accepted only while they still have no personal password
 *     (mustChangePassword / empty hash), then the force-change modal makes them
 *     set one through the usual /api/auth/change-password form.
 *
 * First-login flow for teachers / staff:
 *   • Initial password = school slug (e.g. "kianyaga").
 *   • mustChangePassword=true forces a password set on first login.
 *   • School slug can never be reused as a password afterward.
 *
 * Per-school email model:
 *   Same email at two schools → requiresSchoolSlug=true until disambiguated.
 *
 * Accepts email OR phone number as the identifier.
 *
 * Brute-force protection:
 *   Only FAILED attempts are counted, and a successful login clears the count.
 *   Entering the right password is never rate limited, however many people
 *   have signed in from the same network beforehand — schools share one public
 *   IP, and the previous limiter counted every attempt against it, so ten
 *   logins in a quarter of an hour locked out the whole site.
 *   Counters live in Upstash Redis; when it is not configured the counting is
 *   skipped rather than refusing every login.
 */

import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import {
  verifyPassword,
  hashPassword,
  createSession,
  SESSION_COOKIE,
  SESSION_TTL_MS,
  buildOfflineToken,
} from "@/lib/auth";
import {
  checkLoginBlocked,
  recordFailedLogin,
  clearFailedLogins,
} from "@/lib/rateLimit";
import { phoneLookupVariants } from "@/lib/phone";
import { tdAuthEnabled, verifyWithTd } from "@/lib/td-auth";
import { alertFailedLogins, checkLoginDevice } from "@/lib/security-alerts";

// ── Explicit user shape (role as plain string — avoids generated-enum issues) ─
type UserRow = {
  id:                 string;
  /// Null for parent accounts — they sign in by phone, not email.
  email:              string | null;
  passwordHash:       string | null;
  role:               string;
  mustChangePassword: boolean;
  isActive:           boolean;
  schoolId:           string | null;   // null for SUPER_ADMIN
  staffRoleId:        string | null;
  createdAt:          Date;
  updatedAt:          Date;
  avatarUrl:          string | null;
  avatarStoragePath:  string | null;
  /// Super admins only: when their password started coming from the TD app.
  passwordFromTdAt?:  Date | null;
};

// ── Prisma select shape ───────────────────────────────────────────────────────
const userSelect = {
  id:                 true,
  email:              true,
  passwordHash:       true,
  role:               true,
  mustChangePassword: true,
  isActive:           true,
  schoolId:           true,
  staffRoleId:        true,
  createdAt:          true,
  updatedAt:          true,
  avatarUrl:          true,
  avatarStoragePath:  true,
} as const;

const schema = z.object({
  identifier: z.string().trim().min(1, "Enter your email or phone number."),
  password:   z.string().min(1, "Enter your password."),
  schoolSlug: z.string().trim().optional().or(z.literal("")),
});

// ── Extract real client IP (handles Vercel/reverse-proxy headers) ─────────────
function getClientIp(req: NextRequest): string {
  return (
    req.headers.get("x-real-ip") ??
    req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ??
    "unknown"
  );
}

export async function POST(req: NextRequest) {
  let body: unknown;
  try { body = await req.json(); }
  catch { return NextResponse.json({ error: "Invalid request." }, { status: 400 }); }

  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.errors[0]?.message || "Invalid input." },
      { status: 400 }
    );
  }

  const { identifier, password, schoolSlug } = parsed.data;

  // ── Brute-force check (failed attempts only; consumes nothing) ────────────
  const ip      = getClientIp(req);
  const blocked = await checkLoginBlocked(ip, identifier);
  if (blocked.blocked) {
    const minutes = Math.max(1, Math.ceil(blocked.retryAfterSeconds / 60));
    const message =
      blocked.scope === "identifier"
        ? `Too many incorrect passwords for this account. Try again in ${minutes} minute${minutes === 1 ? "" : "s"}, or reset your password.`
        : `Too many failed sign-in attempts from this network. Try again in ${minutes} minute${minutes === 1 ? "" : "s"}.`;
    return NextResponse.json({ error: message }, {
      status:  429,
      headers: { "Retry-After": String(blocked.retryAfterSeconds) },
    });
  }

  // Every rejection for a bad credential goes through here, so recording the
  // failure in one place covers all of them.
  const invalid = async (forUser?: UserRow) => {
    const record = await recordFailedLogin(ip, identifier).catch(() => null);
    // A real account just got paused by repeated wrong passwords: tell its
    // owner (once per pause). Unknown identifiers alert nobody.
    if (forUser && record?.justLocked) {
      await alertFailedLogins(
        { id: forUser.id, email: forUser.email, role: forUser.role, schoolId: forUser.schoolId },
        req,
        record.identifierFailures,
        record.lockMinutes
      );
    }
    return NextResponse.json({ error: "Incorrect email/phone or password." }, { status: 401 });
  };

  const isEmail = identifier.includes("@");

  let user: UserRow | null = null;
  let passwordAlreadyVerified = false;

  try {
    // ── SUPER_ADMIN fast-path (raw SQL — bypasses Prisma enum validation) ──
    // Must run before the per-school flow. Uses $queryRaw so it works even
    // when the generated Prisma client was built before SUPER_ADMIN was added.
    if (isEmail) {
      const rows = await prisma.$queryRaw<UserRow[]>`
        SELECT
          id, email, "passwordHash", role::text AS role,
          "mustChangePassword", "isActive", "schoolId",
          "staffRoleId", "createdAt", "updatedAt",
          "avatarUrl", "avatarStoragePath", "passwordFromTdAt"
        FROM "User"
        WHERE email = ${identifier}
          AND role::text = 'SUPER_ADMIN'
          AND "isActive" = true
        LIMIT 1
      `;

      if (rows.length > 0) {
        const candidate = rows[0];

        // Shared login: the Trillionaire Designs app keeps super admins'
        // password. A match there is copied here, so the local hash only
        // matters if that app can't be reached. Until someone's password has
        // come from that app once, the password stored here still works, so
        // nobody is locked out while the two apps are being linked.
        if (tdAuthEnabled()) {
          const td = await verifyWithTd(identifier, password);
          if (td.ok) {
            const newHash = await hashPassword(password);
            await prisma.$executeRaw`
              UPDATE "User"
                 SET "passwordHash" = ${newHash},
                     "mustChangePassword" = false,
                     "passwordFromTdAt" = COALESCE("passwordFromTdAt", NOW())
               WHERE id = ${candidate.id}`;
            user = { ...candidate, mustChangePassword: false };
            passwordAlreadyVerified = true;
          } else if (td.reason !== "unavailable" && candidate.passwordFromTdAt) {
            return invalid(candidate);
          }
        }

        if (!user) {
          if (!candidate.passwordHash) return invalid();
          const ok = await verifyPassword(password, candidate.passwordHash).catch(() => false);
          if (!ok) return invalid(candidate);
          user = candidate;
          passwordAlreadyVerified = true;
        }
      }
    }

    // ── Per-school lookup (all other roles) ───────────────────────────────
    if (!user) {
      if (schoolSlug) {
        const school = await prisma.school.findUnique({
          where:  { slug: schoolSlug },
          select: { id: true },
        });
        if (!school) return invalid();

        if (isEmail) {
          user = await prisma.user.findFirst({
            where:  { schoolId: school.id, email: identifier, isActive: true },
            select: userSelect,
          });
        } else {
          const teacher = await prisma.teacher.findFirst({
            where:  { schoolId: school.id, phone: { in: phoneLookupVariants(identifier) }, archivedAt: null },
            select: { userId: true },
          });
          if (teacher?.userId) {
            user = await prisma.user.findUnique({
              where:  { id: teacher.userId },
              select: userSelect,
            });
          }
        }
      } else {
        // No slug — find all non-super-admin candidates
        let candidates: UserRow[] = [];

        if (isEmail) {
          // Use raw SQL to exclude SUPER_ADMIN without touching the enum type
          candidates = await prisma.$queryRaw<UserRow[]>`
            SELECT
              id, email, "passwordHash", role::text AS role,
              "mustChangePassword", "isActive", "schoolId",
              "staffRoleId", "createdAt", "updatedAt",
              "avatarUrl", "avatarStoragePath"
            FROM "User"
            WHERE email = ${identifier}
              AND role::text != 'SUPER_ADMIN'
              AND "isActive" = true
          `;
        } else {
          const teachers = await prisma.teacher.findMany({
            where:  { phone: { in: phoneLookupVariants(identifier) }, archivedAt: null },
            select: { userId: true },
          });
          const userIds = teachers.map((t) => t.userId).filter(Boolean) as string[];
          if (userIds.length > 0) {
            candidates = await prisma.user.findMany({
              where:  { id: { in: userIds }, isActive: true },
              select: userSelect,
            });
          }
        }

        if (candidates.length === 1) {
          user = candidates[0];
        } else {
          // Multiple schools — verify password to find the right candidate
          const matched: UserRow[] = [];
          for (const candidate of candidates) {
            if (!candidate.passwordHash) {
              if (!candidate.schoolId) continue; // SUPER_ADMIN has no school
              const school = await prisma.school.findUnique({
                where:  { id: candidate.schoolId },
                select: { slug: true },
              });
              if (school) {
                const norm = password.replace(/^@/, "");
                if (norm === school.slug || password === school.slug) {
                  matched.push(candidate);
                }
              }
              continue;
            }
            const ok = await verifyPassword(password, candidate.passwordHash);
            if (ok) matched.push(candidate);
          }

          if (matched.length === 0) {
            // No staff match — fall through to parent fallback below
          } else if (matched.length === 1) {
            user = matched[0];
            passwordAlreadyVerified = true;
          } else {
            return NextResponse.json(
              {
                error: "Your account is linked to more than one school. Please enter your school identifier to continue.",
                requiresSchoolSlug: true,
              },
              { status: 409 }
            );
          }
        }
      }
    }
  } catch (err) {
    console.error("[LOGIN] DB lookup failed:", { code: (err as NodeJS.ErrnoException)?.code ?? "UNKNOWN" });
    return NextResponse.json(
      { error: "Authentication service temporarily unavailable." },
      { status: 503 }
    );
  }

  // ── Parent fallback — phone number + admission number (or personal password) ──
  if (!user) {
    // Parents always log in by phone number (never by email address)
    if (!isEmail) {
      const parent = await prisma.parent.findFirst({
        where: { phone: { in: phoneLookupVariants(identifier) }, user: { isActive: true } },
        include: {
          user: {
            select: {
              id: true, email: true, passwordHash: true, role: true,
              mustChangePassword: true, isActive: true, schoolId: true,
              staffRoleId: true, createdAt: true, updatedAt: true,
              avatarUrl: true, avatarStoragePath: true,
            },
          },
        },
      });

      if (parent?.user) {
        const ok = await verifyPassword(password, parent.user.passwordHash ?? "").catch(() => false);
        if (ok) {
          user = parent.user as unknown as UserRow;
          passwordAlreadyVerified = true;
        } else if (parent.user.mustChangePassword || !parent.user.passwordHash) {
          // First login: the admission number of any of their children is the
          // initial password. It only works while the parent has not yet set a
          // personal password, so it is retired the moment they do.
          const links = await prisma.parentStudent.findMany({
            where:  { parentId: parent.id },
            select: { student: { select: { admissionNumber: true } } },
          });
          const typed = password.trim().toLowerCase();
          const matchesAdmission = links.some(
            (l) => (l.student.admissionNumber ?? "").trim().toLowerCase() === typed && typed.length > 0
          );
          if (matchesAdmission) {
            // Persist the flag so the force-change gate also fires on the
            // server-rendered portal, not just on this response.
            if (!parent.user.mustChangePassword) {
              await prisma.user.update({
                where: { id: parent.user.id },
                data:  { mustChangePassword: true },
              }).catch(() => {});
            }
            user = { ...(parent.user as unknown as UserRow), mustChangePassword: true };
            passwordAlreadyVerified = true;
          }
        }
      }
    }
  }

  if (!user || !user.isActive) return invalid();

  // ── Password verification ─────────────────────────────────────────────────
  if (!passwordAlreadyVerified) {
    if (!user.passwordHash) return invalid(user);
    // Try the password as-is first. If that fails, also try without a leading
    // "@" — first-login accounts have the school slug hashed as the password
    // (e.g. "bidii"), but the UI hint and welcome email show "@bidii", so
    // users naturally type the "@" variant. Trying both covers both cases.
    const valid =
      (await verifyPassword(password, user.passwordHash).catch(() => false)) ||
      (password.startsWith("@") &&
        (await verifyPassword(password.slice(1), user.passwordHash).catch(() => false)));
    if (!valid) return invalid(user);
  }

  // ── Correct password: wipe the failure counters ───────────────────────────
  // Clears both the account and the network counters, so earlier fumbles never
  // count against this user or the next person on the same connection.
  await clearFailedLogins(ip, identifier).catch(() => {});

  // ── Session + offline token ───────────────────────────────────────────────
  let token: string;
  let offlineToken: ReturnType<typeof buildOfflineToken>;
  try {
    token        = await createSession(user.id);
    offlineToken = buildOfflineToken(user as unknown as Parameters<typeof buildOfflineToken>[0]);
  } catch (err) {
    console.error("[LOGIN] Session creation failed:", { code: (err as NodeJS.ErrnoException)?.code ?? "UNKNOWN" });
    return NextResponse.json(
      { error: "Failed to create session. Please try again." },
      { status: 500 }
    );
  }

  const res = NextResponse.json({
    role:               user.role,
    mustChangePassword: user.mustChangePassword,
    offlineToken,
  });

  res.cookies.set(SESSION_COOKIE, token, {
    httpOnly: true,
    secure:   process.env.NODE_ENV === "production",
    sameSite: "lax",
    path:     "/",
    maxAge:   Math.floor(SESSION_TTL_MS / 1000),
  });

  // Remember this device; alert the owner if it is one they've never used.
  await checkLoginDevice(
    { id: user.id, email: user.email, role: user.role, schoolId: user.schoolId },
    req,
    res
  );

  return res;
}
