/**
 * Email unsubscribes for Bidii's news and update emails.
 *
 * Only "news" emails (product updates, announcements, digests) can be
 * unsubscribed from. Security and account emails (codes, password changes,
 * sign-in alerts, welcome emails) always send, as with every big service.
 *
 * - The unsubscribe link carries a signed token, so nobody can unsubscribe
 *   someone else by guessing a link.
 * - Choices are stored in Upstash Redis (already used for login protection),
 *   keyed by a hash of the address, so no database change is needed and no
 *   plain email addresses sit in Redis.
 * - Emails also carry List-Unsubscribe headers, so Gmail and Apple Mail can
 *   show their own "Unsubscribe" button (one-click, RFC 8058).
 */
import { createHash, createHmac, timingSafeEqual } from "crypto";
import { getRedis } from "@/lib/rateLimit";
import { BRAND } from "@/emails/components";

const KEY_PREFIX = "email:unsubscribed:news:";

function normalise(email: string): string {
  return email.trim().toLowerCase();
}

function signingKey(): Buffer | null {
  const secret = process.env.EMAIL_UNSUBSCRIBE_SECRET || process.env.SESSION_SECRET;
  if (!secret) return null;
  // Derive a separate key so the session secret itself never signs public links.
  return createHmac("sha256", secret).update("bidii-email-unsubscribe-v1").digest();
}

function signature(email: string): string | null {
  const key = signingKey();
  if (!key) return null;
  return createHmac("sha256", key).update(normalise(email)).digest("base64url").slice(0, 32);
}

/** `<base64url email>.<signature>` */
export function unsubscribeToken(email: string): string | null {
  const sig = signature(email);
  if (!sig) return null;
  return `${Buffer.from(normalise(email)).toString("base64url")}.${sig}`;
}

/** The email address a token is for, or null if it's forged or malformed. */
export function verifyUnsubscribeToken(token: string | null | undefined): string | null {
  if (!token || token.length > 600) return null;
  const [encoded, sig] = token.split(".");
  if (!encoded || !sig) return null;
  let email: string;
  try {
    email = Buffer.from(encoded, "base64url").toString("utf8");
  } catch {
    return null;
  }
  if (!email.includes("@")) return null;
  const expected = signature(email);
  if (!expected || expected.length !== sig.length) return null;
  return timingSafeEqual(Buffer.from(expected), Buffer.from(sig)) ? normalise(email) : null;
}

export function unsubscribeUrl(email: string): string | null {
  const token = unsubscribeToken(email);
  return token ? `${BRAND.appUrl}/unsubscribe?token=${encodeURIComponent(token)}` : null;
}

/** Headers that give mail apps their own one-click Unsubscribe button. */
export function listUnsubscribeHeaders(email: string): Record<string, string> | null {
  const token = unsubscribeToken(email);
  if (!token) return null;
  return {
    "List-Unsubscribe": `<${BRAND.appUrl}/api/email/unsubscribe?token=${encodeURIComponent(token)}>`,
    "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
  };
}

function redisKey(email: string): string {
  return KEY_PREFIX + createHash("sha256").update(normalise(email)).digest("hex");
}

/**
 * Whether this address has unsubscribed from news emails. Returns null when
 * it can't be checked (Redis not configured or down): callers must then NOT
 * send news emails, so nobody gets mail they opted out of.
 */
export async function isUnsubscribedFromNews(email: string): Promise<boolean | null> {
  const redis = getRedis();
  if (!redis) return null;
  try {
    return (await redis.exists(redisKey(email))) === 1;
  } catch {
    return null;
  }
}

export async function setNewsSubscription(email: string, subscribed: boolean): Promise<boolean> {
  const redis = getRedis();
  if (!redis) return false;
  try {
    if (subscribed) await redis.del(redisKey(email));
    else await redis.set(redisKey(email), new Date().toISOString());
    return true;
  } catch {
    return false;
  }
}
