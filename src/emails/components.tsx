/**
 * Shared building blocks for Bidii Schools emails.
 *
 * Same design as the Trillionaire Designs email kit (one layout for every
 * app, each in its own branding), written with inline styles so it needs no
 * Tailwind build step. Colours, logo and wordmark match bidiischools.co.ke.
 */

import * as React from "react";
import { withEmailPrefill } from "../lib/email-prefill";
import { Body } from "@react-email/body";
import { Button } from "@react-email/button";
import { Column } from "@react-email/column";
import { Container } from "@react-email/container";
import { Head } from "@react-email/head";
import { Heading } from "@react-email/heading";
import { Hr } from "@react-email/hr";
import { Html } from "@react-email/html";
import { Img } from "@react-email/img";
import { Link } from "@react-email/link";
import { Preview } from "@react-email/preview";
import { Row } from "@react-email/row";
import { Section } from "@react-email/section";
import { Text } from "@react-email/text";

export const BRAND = {
  name: "Bidii Schools",
  company: "Trillionaire Designs",
  address: "Nairobi, Kenya",
  appUrl: (process.env.NEXT_PUBLIC_APP_URL ?? "https://app.bidiischools.co.ke").replace(/\/$/, ""),
  websiteUrl: "https://www.bidiischools.co.ke",
  /** The website is one page: Help is its FAQ, legal pages open by ?legal=. */
  helpUrl: "https://www.bidiischools.co.ke/#faq",
  privacyUrl: "https://www.bidiischools.co.ke/?legal=privacy",
  logoContentId: "bidii-logo",
  colors: {
    primary: "#2c7f7e",
    onPrimary: "#ffffff",
    ink: "#25343a",
    muted: "#68757b",
    line: "#e4ecee",
    page: "#f8fafb",
    card: "#ffffff",
    soft: "#eef5f4",
  },
  font: "Inter, -apple-system, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif",
};

const c = BRAND.colors;

/**
 * Who the email is going to. The mailer provides it so links to pages that
 * ask for an email (sign-in, password reset) open with it filled in.
 */
export const RecipientEmail = React.createContext<string | null>(null);

/** An app link that opens with the recipient's email filled in. Use inside rendered components. */
export function usePrefilledLink(path: string): string {
  return withEmailPrefill(appLink(path), React.useContext(RecipientEmail));
}

export function appLink(path: string): string {
  return path.startsWith("http") ? path : `${BRAND.appUrl}${path}`;
}

export interface LayoutProps {
  /** Grey inbox preview line. Adds to the subject, never repeats it. */
  preview: string;
  /** Why the person got this email, shown in the footer. */
  reason: string;
  /** News and update emails only: adds the Unsubscribe link (see src/lib/email-preferences.ts). */
  unsubscribeUrl?: string;
  children: React.ReactNode;
}

export function Layout({ preview, reason, unsubscribeUrl, children }: LayoutProps) {
  const footerText: React.CSSProperties = { margin: "8px 0 0", fontSize: 12, lineHeight: "18px", color: c.muted };
  return (
    <Html lang="en">
      <Head>
        {/* An email, not a Next.js page: the font link belongs in its own <head>. */}
        {/* eslint-disable-next-line @next/next/no-page-custom-font */}
        <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter:wght@400;600;700&display=swap" />
      </Head>
      <Body style={{ margin: 0, padding: "32px 0", backgroundColor: c.page, fontFamily: BRAND.font }}>
        <Preview>{preview}</Preview>
        <Container style={{ maxWidth: 560, margin: "0 auto", padding: "0 16px" }}>
          <Section style={{ paddingBottom: 20 }}>
            <Row>
              <Column style={{ width: 48, verticalAlign: "middle" }}>
                {/* cid: = the logo travels inside the email (see src/lib/mailer.ts). */}
                <Img
                  src={`cid:${BRAND.logoContentId}`}
                  alt=""
                  width="40"
                  height="40"
                  style={{ display: "block", borderRadius: 10, backgroundColor: c.soft }}
                />
              </Column>
              <Column style={{ verticalAlign: "middle" }}>
                <Text style={{ margin: 0, fontSize: 24, lineHeight: "28px", fontWeight: 700, letterSpacing: "-0.5px", color: c.ink }}>
                  bidii
                </Text>
              </Column>
            </Row>
          </Section>

          <Section
            style={{
              backgroundColor: c.card,
              border: `1px solid ${c.line}`,
              borderTop: `4px solid ${c.primary}`,
              borderRadius: 12,
              padding: 32,
            }}
          >
            {children}
          </Section>

          <Section style={{ padding: "24px 8px 0" }}>
            <Text style={{ ...footerText, margin: 0 }}>
              {BRAND.name} · from {BRAND.company}
              <br />
              {BRAND.address}
            </Text>
            <Text style={footerText}>{reason}</Text>
            <Text style={footerText}>
              <Link href={BRAND.helpUrl} style={{ color: c.muted, textDecoration: "underline" }}>
                Help
              </Link>
              {" · "}
              <Link href={BRAND.privacyUrl} style={{ color: c.muted, textDecoration: "underline" }}>
                Privacy
              </Link>
              {unsubscribeUrl ? (
                <>
                  {" · "}
                  <Link href={unsubscribeUrl} style={{ color: c.muted, textDecoration: "underline" }}>
                    Unsubscribe
                  </Link>
                </>
              ) : null}
            </Text>
          </Section>
        </Container>
      </Body>
    </Html>
  );
}

export function Title({ children }: { children: React.ReactNode }) {
  return (
    <Heading as="h1" style={{ margin: "0 0 16px", fontSize: 22, lineHeight: "30px", fontWeight: 700, color: c.ink }}>
      {children}
    </Heading>
  );
}

export function P({ children, muted }: { children: React.ReactNode; muted?: boolean }) {
  return (
    <Text style={{ margin: "12px 0", fontSize: 15, lineHeight: "24px", color: muted ? c.muted : c.ink }}>
      {children}
    </Text>
  );
}

export function Greeting({ name }: { name?: string | null }) {
  return <P>{name ? `Hi ${name},` : "Hi,"}</P>;
}

export function SignOff() {
  return (
    <P>
      Thanks,
      <br />
      The {BRAND.name} team
    </P>
  );
}

export function CTA({ href, children }: { href: string; children: React.ReactNode }) {
  return (
    <Section style={{ margin: "24px 0" }}>
      <Button
        href={href}
        style={{
          boxSizing: "border-box",
          backgroundColor: c.primary,
          color: c.onPrimary,
          borderRadius: 8,
          padding: "12px 24px",
          fontSize: 15,
          fontWeight: 600,
          textDecoration: "none",
          textAlign: "center",
        }}
      >
        {children}
      </Button>
    </Section>
  );
}

export function Code({ code }: { code: string }) {
  return (
    <Section style={{ margin: "24px 0", padding: "16px 0", backgroundColor: c.soft, borderRadius: 8, textAlign: "center" }}>
      {/* Codes are one unbroken number (spacing is CSS only), so copying gives
          "372533", never "3 7 2 5 3 3"; user-select:all makes one tap select it
          all in the mail apps that honour it (Apple Mail, iOS, Outlook). */}
      <Text
        style={{
          margin: 0,
          fontFamily: "'Courier New', monospace",
          fontSize: 32,
          fontWeight: 700,
          letterSpacing: 8,
          color: c.ink,
          WebkitUserSelect: "all",
          userSelect: "all",
        }}
      >
        {code}
      </Text>
    </Section>
  );
}

export function Details({ rows }: { rows: Array<[label: string, value: React.ReactNode]> }) {
  return (
    <Section style={{ margin: "20px 0", border: `1px solid ${c.line}`, borderRadius: 8, padding: "8px 16px" }}>
      {rows.map(([label, value], i) => {
        const cell: React.CSSProperties = {
          padding: "8px 0",
          verticalAlign: "top",
          fontSize: 14,
          borderTop: i > 0 ? `1px solid ${c.line}` : "none",
        };
        return (
          <Row key={label}>
            <Column style={{ ...cell, width: "40%", color: c.muted }}>{label}</Column>
            <Column style={{ ...cell, fontWeight: 500, color: c.ink }}>{value}</Column>
          </Row>
        );
      })}
    </Section>
  );
}

/** "Wasn't you?" box used by every security email. */
export function WasntYou() {
  return (
    <Section
      style={{
        margin: "24px 0",
        backgroundColor: "#fef2f2",
        borderLeft: "4px solid #dc2626",
        borderRadius: 8,
        padding: "4px 16px",
      }}
    >
      <Text style={{ margin: "10px 0", fontSize: 14, lineHeight: "22px", color: "#7f1d1d" }}>
        <strong>Wasn&apos;t you?</strong> Someone may have your password.{" "}
        <Link href={usePrefilledLink("/forgot-password")} style={{ fontWeight: 600, color: "#b91c1c", textDecoration: "underline" }}>
          Reset your password
        </Link>{" "}
        now and tell your school administrator.
      </Text>
    </Section>
  );
}

/** "Review your security settings": the account page every role can open. */
export function SecuritySettingsLink() {
  return (
    <Text style={{ margin: "12px 0", fontSize: 14, lineHeight: "22px", color: c.muted }}>
      You can{" "}
      <Link href={usePrefilledLink("/account/security")} style={{ color: c.primary, fontWeight: 600, textDecoration: "underline" }}>
        review your security settings
      </Link>{" "}
      at any time.
    </Text>
  );
}

/** A button to an app page that opens with the recipient's email filled in. */
export function AppCTA({ path, children }: { path: string; children: React.ReactNode }) {
  return <CTA href={usePrefilledLink(path)}>{children}</CTA>;
}

export function Divider() {
  return <Hr style={{ margin: "24px 0", border: "none", borderTop: `1px solid ${c.line}` }} />;
}

export function FallbackLink({ href }: { href: string }) {
  return (
    <Text style={{ margin: "12px 0", fontSize: 13, lineHeight: "20px", color: c.muted, wordBreak: "break-all" }}>
      Button not working? Paste this link into your browser:
      <br />
      <Link href={href} style={{ color: c.muted, textDecoration: "underline" }}>
        {/* Show the link without the #email=… prefill; the link itself keeps it. */}
        {href.split("#")[0]}
      </Link>
    </Text>
  );
}
