/**
 * src/lib/security-alerts.ts
 *
 * Tells people about security events on their account, the way big apps do:
 *
 *   • Password changed (after a reset)      → email + in-app/push
 *   • Login from a device not seen before   → email + in-app/push
 *   • Sign-in paused after wrong passwords  → email + in-app/push
 *
 * Email goes to the account's email address when it has one (parents sign in
 * by phone and have none, so they get the in-app/push notice only). The
 * in-app notice needs a school, so super admins get the email only.
 *
 * Every function here is best-effort and never throws: an alert must never
 * block a login or a password change.
 */

import { randomUUID } from "crypto";
import type { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getRedis } from "@/lib/rateLimit";
import { notifyUser } from "@/lib/notifications";
import { resolveDisplayName } from "@/lib/identity";
import { sendTemplate } from "@/lib/mailer";
import { failedLogin, newLogin, passwordChanged } from "@/emails/templates";

export interface AlertUser {
  id: string;
  email: string | null;
  role: string;
  schoolId: string | null;
}

// ---------------------------------------------------------------------------
// Describing the request: device, place, time
// ---------------------------------------------------------------------------

/** "Chrome on Windows", "Safari on iPhone", "Bidii app on Android"… */
export function describeDevice(userAgent: string | null): string {
  const ua = userAgent ?? "";
  if (!ua) return "an unknown device";

  const os =
    /iPhone/i.test(ua) ? "iPhone" :
    /iPad/i.test(ua) ? "iPad" :
    /Android/i.test(ua) ? "Android" :
    /Windows/i.test(ua) ? "Windows" :
    /Mac OS X|Macintosh/i.test(ua) ? "Mac" :
    /CrOS/i.test(ua) ? "Chromebook" :
    /Linux/i.test(ua) ? "Linux" :
    null;

  const browser =
    /okhttp|Expo|ReactNative|CFNetwork|Dart/i.test(ua) ? "Bidii app" :
    /Edg(A|iOS)?\//i.test(ua) ? "Edge" :
    /OPR\/|Opera/i.test(ua) ? "Opera" :
    /SamsungBrowser/i.test(ua) ? "Samsung Internet" :
    /Firefox|FxiOS/i.test(ua) ? "Firefox" :
    /Chrome|CriOS/i.test(ua) ? "Chrome" :
    /Safari/i.test(ua) ? "Safari" :
    "A browser";

  return os ? `${browser} on ${os}` : browser;
}

/** "Nairobi, Kenya" from Vercel's geo headers; undefined when unknown. */
export function describeLocation(req: NextRequest): string | undefined {
  const city = req.headers.get("x-vercel-ip-city");
  const country = req.headers.get("x-vercel-ip-country");
  const cityName = city ? safeDecode(city) : undefined;
  let countryName: string | undefined;
  if (country) {
    try {
      countryName = new Intl.DisplayNames(["en"], { type: "region" }).of(country.toUpperCase()) ?? country;
    } catch {
      countryName = country;
    }
  }
  return [cityName, countryName].filter(Boolean).join(", ") || undefined;
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** "16 Dec 2026 at 9:42 PM EAT" — schools are in Kenya. */
export function formatEat(date: Date = new Date()): string {
  const day = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Africa/Nairobi",
    day: "numeric",
    month: "short",
    year: "numeric",
  }).format(date);
  const time = new Intl.DateTimeFormat("en-US", {
    timeZone: "Africa/Nairobi",
    hour: "numeric",
    minute: "2-digit",
  }).format(date);
  return `${day} at ${time} EAT`;
}

async function notifyInApp(user: AlertUser, title: string, body: string, dedupKey: string) {
  if (!user.schoolId) return;
  await notifyUser({
    schoolId: user.schoolId,
    userId: user.id,
    type: "SECURITY_ALERT",
    title,
    body,
    href: "/forgot-password",
    dedupKey,
  });
}

// ---------------------------------------------------------------------------
// Password changed
// ---------------------------------------------------------------------------

/**
 * Whether this password change follows a password reset (a reset code was
 * verified in the last 30 minutes). A first-login change from the starter
 * password is the person setting up their account, not a change worth an
 * alarm, so it gets no alert.
 */
export async function changeFollowsReset(userId: string): Promise<boolean> {
  try {
    const recent = await prisma.passwordResetOtp.findFirst({
      where: { userId, verifiedAt: { gte: new Date(Date.now() - 30 * 60 * 1000) } },
      select: { id: true },
    });
    return Boolean(recent);
  } catch {
    return false;
  }
}

export async function alertPasswordChanged(user: AlertUser, req: NextRequest): Promise<void> {
  try {
    const changedAt = formatEat();
    const device = describeDevice(req.headers.get("user-agent"));
    const location = describeLocation(req);
    await Promise.all([
      user.email
        ? sendTemplate(
            passwordChanged,
            user.email,
            { name: await resolveDisplayName(user.id, user.role), changedAt, device, location },
            { tag: "security_password-changed" }
          )
        : null,
      notifyInApp(
        user,
        "Your password was changed",
        `Changed ${changedAt} from ${device}. If this wasn't you, reset your password now.`,
        `security:password-changed:${Date.now()}`
      ),
    ]);
  } catch (err) {
    console.error("[security-alerts] password-changed alert failed", err);
  }
}

// ---------------------------------------------------------------------------
// Login from a new device
// ---------------------------------------------------------------------------

/** Long-lived random id for this browser/app install. Not tied to a person. */
export const DEVICE_COOKIE = "bidii_device";
const DEVICE_COOKIE_MAX_AGE = 400 * 24 * 60 * 60; // browsers cap cookies at 400 days
const KNOWN_DEVICES_TTL = 400 * 24 * 60 * 60;

function knownDevicesKey(userId: string) {
  return `security:known-devices:${userId}`;
}

/**
 * Call after a successful login. Remembers this device for the user and, if
 * they have signed in before on other devices but never on this one, sends a
 * "new login" alert. The very first login on an account sends nothing.
 *
 * Needs Redis (the same Upstash instance as the login lockout); without it,
 * no alerts are sent rather than alerting on every login.
 */
export async function checkLoginDevice(user: AlertUser, req: NextRequest, res: NextResponse): Promise<void> {
  try {
    let deviceId = req.cookies.get(DEVICE_COOKIE)?.value;
    if (!deviceId || !/^[0-9a-f-]{36}$/i.test(deviceId)) deviceId = randomUUID();
    res.cookies.set(DEVICE_COOKIE, deviceId, {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "lax",
      path: "/",
      maxAge: DEVICE_COOKIE_MAX_AGE,
    });

    const redis = getRedis();
    if (!redis) return;

    const key = knownDevicesKey(user.id);
    const [knownCount, added] = await Promise.all([redis.scard(key), redis.sadd(key, deviceId)]);
    await redis.expire(key, KNOWN_DEVICES_TTL);

    // added === 0 → already known; knownCount === 0 → first device ever.
    if (added === 0 || knownCount === 0) return;

    const device = describeDevice(req.headers.get("user-agent"));
    const location = describeLocation(req);
    const loggedInAt = formatEat();
    await Promise.all([
      user.email
        ? sendTemplate(
            newLogin,
            user.email,
            { name: await resolveDisplayName(user.id, user.role), device, location, loggedInAt },
            { tag: "security_new-login" }
          )
        : null,
      notifyInApp(
        user,
        "New login to your account",
        `${device}${location ? ` in ${location}` : ""}, ${loggedInAt}. If this wasn't you, reset your password now.`,
        `security:new-login:${deviceId}`
      ),
    ]);
  } catch (err) {
    console.error("[security-alerts] new-login check failed", err);
  }
}

// ---------------------------------------------------------------------------
// Sign-in paused after repeated wrong passwords
// ---------------------------------------------------------------------------

export async function alertFailedLogins(
  user: AlertUser,
  req: NextRequest,
  attempts: number,
  lockMinutes: number
): Promise<void> {
  try {
    const lastAttemptAt = formatEat();
    const location = describeLocation(req);
    await Promise.all([
      user.email
        ? sendTemplate(
            failedLogin,
            user.email,
            { name: await resolveDisplayName(user.id, user.role), attempts, location, lastAttemptAt, lockMinutes },
            { tag: "security_failed-login" }
          )
        : null,
      notifyInApp(
        user,
        "Someone tried to log in to your account",
        `${attempts} wrong passwords${location ? ` from ${location}` : ""}. Sign-in is paused for ${lockMinutes} minutes. Nobody got in.`,
        // One notice per pause window.
        `security:failed-login:${Math.floor(Date.now() / (lockMinutes * 60 * 1000))}`
      ),
    ]);
  } catch (err) {
    console.error("[security-alerts] failed-login alert failed", err);
  }
}
