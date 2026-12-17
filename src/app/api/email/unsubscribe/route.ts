/**
 * POST /api/email/unsubscribe?token=…
 *
 * - One-click unsubscribe from mail apps (RFC 8058): Gmail/Apple Mail POST
 *   `List-Unsubscribe=One-Click` here with the token in the URL.
 * - The /unsubscribe page posts JSON { token, subscribed } to unsubscribe or
 *   re-subscribe.
 *
 * Deliberately no GET: link scanners in mail systems open links
 * automatically, and must not unsubscribe people by doing so.
 */
import { NextRequest, NextResponse } from "next/server";
import { setNewsSubscription, verifyUnsubscribeToken } from "@/lib/email-preferences";

export async function POST(req: NextRequest) {
  let token = req.nextUrl.searchParams.get("token");
  let subscribed = false;

  const type = req.headers.get("content-type") ?? "";
  if (type.includes("application/json")) {
    const body = (await req.json().catch(() => null)) as { token?: unknown; subscribed?: unknown } | null;
    if (typeof body?.token === "string") token = body.token;
    subscribed = body?.subscribed === true;
  }

  const email = verifyUnsubscribeToken(token);
  if (!email) {
    return NextResponse.json({ error: "This unsubscribe link isn't valid." }, { status: 400 });
  }

  const ok = await setNewsSubscription(email, subscribed);
  if (!ok) {
    return NextResponse.json({ error: "We couldn't save that right now. Please try again in a minute." }, { status: 503 });
  }
  return NextResponse.json({ ok: true, subscribed });
}
