import type { Metadata } from "next";
import { isUnsubscribedFromNews, verifyUnsubscribeToken } from "@/lib/email-preferences";
import { maskEmail } from "@/lib/mailer";
import { AccountShell } from "../account/AccountShell";
import { UnsubscribeForm } from "./UnsubscribeForm";

/**
 * /unsubscribe?token=…: the "Unsubscribe" link at the bottom of Bidii's news
 * and update emails. No sign-in needed: the signed token proves which address
 * it's for. People confirm with a button (link scanners can't unsubscribe
 * anyone by opening the link) and can re-subscribe from the same page.
 */

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Email preferences · Bidii Schools", robots: { index: false } };

export default async function UnsubscribePage({ searchParams }: { searchParams?: { token?: string } }) {
  const token = searchParams?.token ?? "";
  const email = verifyUnsubscribeToken(token);

  if (!email) {
    return (
      <AccountShell title="Link not valid" subtitle="This unsubscribe link is incomplete or has been changed.">
        <p className="text-sm text-slate dark:text-white/60">
          Open the link from the bottom of the email again, or reply to any Bidii Schools email and we&apos;ll take you
          off the list.
        </p>
      </AccountShell>
    );
  }

  const unsubscribed = (await isUnsubscribedFromNews(email)) === true;
  return (
    <AccountShell title="Email preferences" subtitle={`For ${maskEmail(email)}`}>
      <UnsubscribeForm token={token} initiallyUnsubscribed={unsubscribed} />
    </AccountShell>
  );
}
