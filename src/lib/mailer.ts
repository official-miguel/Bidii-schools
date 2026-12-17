/**
 * src/lib/mailer.ts
 *
 * Sends Bidii's own account and security emails through Resend, from
 * Bidii's sending domain (security@ / notification@ on EMAIL_SENDING_DOMAIN,
 * default mail.bidiischools.co.ke), with the Bidii logo embedded as an inline
 * attachment so it shows even when images from the internet are blocked.
 *
 * Env:
 *   RESEND_API_KEY        required to send; when missing, sends are skipped
 *                         (non-fatal) exactly like the old SMTP helper
 *   EMAIL_SENDING_DOMAIN  optional, default "mail.bidiischools.co.ke"
 *   EMAIL_REPLY_TO        optional, default "support@bidiischools.co.ke"
 *
 * News emails (sender "news"): skipped for anyone who unsubscribed (and when
 * that can't be checked), and sent with an Unsubscribe link in the footer plus
 * List-Unsubscribe headers. Security and notification emails always send.
 *
 * Never throws: email is a side effect of login/reset/etc. and must not break
 * the request that triggered it.
 */

import * as React from "react";
import { Resend } from "resend";
import { BRAND, RecipientEmail } from "@/emails/components";
import { BIDII_LOGO_PNG_BASE64 } from "@/emails/logo";
import type { SenderKind } from "@/emails/templates";
import { isUnsubscribedFromNews, listUnsubscribeHeaders, unsubscribeUrl } from "@/lib/email-preferences";

let client: Resend | null | undefined;
function getClient(): Resend | null {
  if (client !== undefined) return client;
  const key = process.env.RESEND_API_KEY?.trim();
  client = key ? new Resend(key) : null;
  return client;
}

export function resendConfigured(): boolean {
  return getClient() !== null;
}

export interface MailTemplate<P> {
  sender: SenderKind;
  subject: (props: P) => string;
  Component: (props: P) => React.ReactElement;
}

export interface SendResult {
  status: "SENT" | "SKIPPED" | "FAILED";
  id?: string;
  error?: string;
}

/** Hide most of an address in logs: "wa****@gmail.com". */
export function maskEmail(email: string): string {
  const [local, domain] = email.split("@");
  return `${(local ?? "").slice(0, 2)}****@${domain ?? ""}`;
}

export async function sendTemplate<P>(
  template: MailTemplate<P>,
  to: string,
  props: P,
  options: { tag: string; replyTo?: string; idempotencyKey?: string } = { tag: "general" }
): Promise<SendResult> {
  const resend = getClient();
  if (!resend) return { status: "SKIPPED", error: "RESEND_API_KEY not set" };

  // News emails: respect unsubscribes, and give mail apps an Unsubscribe button.
  let headers: Record<string, string> | undefined;
  if (template.sender === "news") {
    const unsubscribed = await isUnsubscribedFromNews(to);
    if (unsubscribed !== false) {
      return { status: "SKIPPED", error: unsubscribed ? "unsubscribed" : "unsubscribe status unavailable" };
    }
    const url = unsubscribeUrl(to);
    headers = listUnsubscribeHeaders(to) ?? undefined;
    if (!url || !headers) return { status: "SKIPPED", error: "unsubscribe links unavailable (SESSION_SECRET not set)" };
    props = { ...props, unsubscribeUrl: url };
  }

  const domain = process.env.EMAIL_SENDING_DOMAIN?.trim() || "mail.bidiischools.co.ke";
  const replyTo = options.replyTo ?? (process.env.EMAIL_REPLY_TO?.trim() || "support@bidiischools.co.ke");

  try {
    const { data, error } = await resend.emails.send(
      {
        from: `${BRAND.name} <${template.sender}@${domain}>`,
        to,
        replyTo,
        subject: template.subject(props),
        // The recipient, so links to sign-in/reset pages open with their email filled in.
        react: React.createElement(RecipientEmail.Provider, { value: to }, template.Component(props)),
        headers,
        attachments: [
          {
            filename: "bidii-logo.png",
            content: BIDII_LOGO_PNG_BASE64,
            contentType: "image/png",
            contentId: BRAND.logoContentId,
          },
        ],
        tags: [
          { name: "app", value: "bidii" },
          { name: "category", value: template.sender },
          { name: "template", value: options.tag.replace(/[^A-Za-z0-9_-]/g, "_") },
        ],
      },
      options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : undefined
    );
    if (error) {
      console.error(`[mailer] ${options.tag} to ${maskEmail(to)} failed: ${error.message}`);
      return { status: "FAILED", error: error.message };
    }
    return { status: "SENT", id: data?.id };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[mailer] ${options.tag} to ${maskEmail(to)} failed: ${message}`);
    return { status: "FAILED", error: message };
  }
}
