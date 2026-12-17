/**
 * Where to send someone after they sign in, taken from a `?next=` link.
 *
 * Email links send people to /login?next=/parent/fees and so on, so the value
 * is attacker-controllable: a crafted link could otherwise bounce a user to
 * another site after a real sign-in (phishing) or run a `javascript:` URL.
 * Only same-site paths are allowed: they must start with a single "/".
 */
export function safeNextPath(next: string | null | undefined): string | null {
  if (!next) return null;
  const value = next.trim();
  if (!value.startsWith("/")) return null;
  // "//evil.com" and "/\evil.com" are treated by browsers as other sites.
  if (value.startsWith("//") || value.startsWith("/\\")) return null;
  // No control characters or whitespace tricks.
  if (/[\u0000-\u001f\u007f\s]/.test(value)) return null;
  if (value.length > 512) return null;
  return value;
}
