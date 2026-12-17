/**
 * Email links open the sign-in and reset pages with the person's email
 * already filled in, like big services do.
 *
 * The address travels in the URL fragment (`#email=…`), never the query
 * string: browsers don't send fragments to servers or in Referer headers, so
 * the address stays out of request logs. Fragments also survive the sign-in
 * redirect (/account/security#email=… → /login?next=…#email=…).
 */

/** Adds `#email=…` to a link. Leaves links without an address unchanged. */
export function withEmailPrefill(url: string, email?: string | null): string {
  if (!email || !email.includes("@")) return url;
  const base = url.split("#")[0];
  return `${base}#email=${encodeURIComponent(email.trim())}`;
}

/**
 * Browser only: reads `#email=…` from the address bar, then removes it so it
 * doesn't stay visible or end up in bookmarks and screenshots.
 */
export function takeEmailPrefill(): string | null {
  if (typeof window === "undefined") return null;
  const hash = window.location.hash;
  if (!hash.startsWith("#email=")) return null;
  let email: string;
  try {
    email = decodeURIComponent(hash.slice("#email=".length)).trim();
  } catch {
    return null;
  }
  window.history.replaceState(null, "", window.location.pathname + window.location.search);
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && email.length <= 254 ? email : null;
}
