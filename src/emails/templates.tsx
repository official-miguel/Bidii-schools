/**
 * Bidii Schools account and security emails.
 *
 * Each template exports its component, its subject line and which sender
 * address it uses (security@ / notification@), following the Trillionaire
 * Designs naming guide: product name as sender, sentence-case subjects,
 * key information first.
 */

import * as React from "react";
import {
  AppCTA,
  BRAND,
  CTA,
  Code,
  Details,
  FallbackLink,
  Greeting,
  Layout,
  P,
  SecuritySettingsLink,
  SignOff,
  Title,
  WasntYou,
} from "./components";
import { withEmailPrefill } from "../lib/email-prefill";

/** security@ and notification@ always send; news@ honours unsubscribes. */
export type SenderKind = "security" | "notification" | "news";

// ---------------------------------------------------------------------------
// Staff welcome: account created by the school
// ---------------------------------------------------------------------------

export interface StaffWelcomeProps {
  name: string;
  schoolName: string;
  /** What they sign in with: their email address. */
  email: string;
  /** First-time password shown to them, e.g. "@riverside". */
  firstPassword: string;
  loginUrl: string;
}

export const staffWelcome = {
  sender: "notification" as SenderKind,
  subject: (p: StaffWelcomeProps) => `Your ${p.schoolName} account on ${BRAND.name} is ready`,
  Component: function StaffWelcome(p: StaffWelcomeProps) {
    return (
      <Layout
        preview={`Sign in with your email and the first-time password inside. You'll choose your own right after.`}
        reason={`You're receiving this because ${p.schoolName} created a staff account for this email on ${BRAND.name}.`}
      >
        <Title>Welcome to {p.schoolName}</Title>
        <Greeting name={p.name} />
        <P>
          {p.schoolName} has created your staff account on {BRAND.name}. Sign in with the details below. You&apos;ll be
          asked to choose your own password straight away.
        </P>
        <Details
          rows={[
            ["Email", p.email],
            ["First-time password", <span key="pw" style={{ fontFamily: "'Courier New', monospace" }}>{p.firstPassword}</span>],
          ]}
        />
        <CTA href={withEmailPrefill(p.loginUrl, p.email)}>Sign in to {BRAND.name}</CTA>
        <P muted>
          The first-time password stops working once you set your own. If you weren&apos;t expecting this email,
          contact {p.schoolName}.
        </P>
        <FallbackLink href={withEmailPrefill(p.loginUrl, p.email)} />
        <SignOff />
      </Layout>
    );
  },
};

// ---------------------------------------------------------------------------
// Password reset code (email version of the SMS code)
// ---------------------------------------------------------------------------

export interface PasswordResetCodeProps {
  name?: string | null;
  code: string;
  expiresInMinutes: number;
}

export const passwordResetCode = {
  sender: "security" as SenderKind,
  subject: (p: PasswordResetCodeProps) => `${p.code} is your ${BRAND.name} password reset code`,
  Component: function PasswordResetCode(p: PasswordResetCodeProps) {
    return (
      <Layout
        preview={`Your ${BRAND.name} password reset code is ${p.code}. It expires in ${p.expiresInMinutes} minutes.`}
        reason={`You're receiving this because a password reset was requested for your ${BRAND.name} account.`}
      >
        <Title>Reset your password</Title>
        <Greeting name={p.name} />
        <P>Enter this code on the {BRAND.name} reset page to choose a new password:</P>
        <Code code={p.code} />
        <P muted>
          It expires in {p.expiresInMinutes} minutes. {BRAND.name} will never ask you for this code by phone, SMS or
          WhatsApp. Don&apos;t share it with anyone.
        </P>
        <P muted>If you didn&apos;t ask to reset your password, ignore this email. Your password won&apos;t change.</P>
        <SignOff />
      </Layout>
    );
  },
};

// ---------------------------------------------------------------------------
// Security alerts
// ---------------------------------------------------------------------------

export interface PasswordChangedProps {
  name?: string | null;
  changedAt: string;
  device?: string;
  location?: string;
}

export const passwordChanged = {
  sender: "security" as SenderKind,
  subject: () => `Your ${BRAND.name} password was changed`,
  Component: function PasswordChanged(p: PasswordChangedProps) {
    const rows: Array<[string, string]> = [["When", p.changedAt]];
    if (p.device) rows.push(["Device", p.device]);
    if (p.location) rows.push(["Location", `${p.location} (approximate)`]);
    return (
      <Layout
        preview={`${p.changedAt}. If this was you, there's nothing else to do.`}
        reason={`You're receiving this security notice because of a change to your ${BRAND.name} account.`}
      >
        <Title>Your password was changed</Title>
        <Greeting name={p.name} />
        <P>The password for your {BRAND.name} account was just changed, and every other device was signed out.</P>
        <Details rows={rows} />
        <P muted>If this was you, there&apos;s nothing else to do.</P>
        <WasntYou />
        <SecuritySettingsLink />
        <SignOff />
      </Layout>
    );
  },
};

export interface NewLoginProps {
  name?: string | null;
  device: string;
  location?: string;
  loggedInAt: string;
}

export const newLogin = {
  sender: "security" as SenderKind,
  subject: (p: NewLoginProps) => `New login to ${BRAND.name} from ${p.device}`,
  Component: function NewLogin(p: NewLoginProps) {
    const rows: Array<[string, string]> = [["Device", p.device]];
    if (p.location) rows.push(["Location", `${p.location} (approximate)`]);
    rows.push(["When", p.loggedInAt]);
    return (
      <Layout
        preview={`${p.location ? `${p.location} · ` : ""}${p.loggedInAt}. Wasn't you? Reset your password.`}
        reason={`You're receiving this security notice because of a login to your ${BRAND.name} account.`}
      >
        <Title>New login to your account</Title>
        <Greeting name={p.name} />
        <P>Your {BRAND.name} account was just accessed from a device we haven&apos;t seen before.</P>
        <Details rows={rows} />
        <P muted>If this was you, you can ignore this email.</P>
        <WasntYou />
        <SecuritySettingsLink />
        <SignOff />
      </Layout>
    );
  },
};

export interface FailedLoginProps {
  name?: string | null;
  attempts: number;
  location?: string;
  lastAttemptAt: string;
  lockMinutes: number;
}

export const failedLogin = {
  sender: "security" as SenderKind,
  subject: () => `Someone tried to log in to your ${BRAND.name} account`,
  Component: function FailedLogin(p: FailedLoginProps) {
    const rows: Array<[string, string]> = [["Wrong passwords", String(p.attempts)]];
    if (p.location) rows.push(["Location", `${p.location} (approximate)`]);
    rows.push(["Last attempt", p.lastAttemptAt]);
    return (
      <Layout
        preview={`${p.attempts} wrong passwords. Sign-in is paused for ${p.lockMinutes} minutes. Nobody got in.`}
        reason={`You're receiving this security notice about your ${BRAND.name} account.`}
      >
        <Title>Someone tried to log in</Title>
        <Greeting name={p.name} />
        <P>
          We stopped {p.attempts} sign-in attempts with the wrong password on your {BRAND.name} account. Your account is
          safe and nobody got in. Sign-in is paused for {p.lockMinutes} minutes.
        </P>
        <Details rows={rows} />
        <P>If this wasn&apos;t you, reset your password to keep your account safe.</P>
        <AppCTA path="/forgot-password">Reset password</AppCTA>
        <SecuritySettingsLink />
        <SignOff />
      </Layout>
    );
  },
};
