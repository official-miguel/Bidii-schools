"use client";

import { useState } from "react";
import { buttonCls, secondaryCls } from "../account/AccountShell";

export function UnsubscribeForm({ token, initiallyUnsubscribed }: { token: string; initiallyUnsubscribed: boolean }) {
  const [unsubscribed, setUnsubscribed] = useState(initiallyUnsubscribed);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function save(subscribed: boolean) {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/email/unsubscribe", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token, subscribed }),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) throw new Error(data.error ?? "Something went wrong. Please try again.");
      setUnsubscribed(!subscribed);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Something went wrong. Please try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-4">
      {unsubscribed ? (
        <>
          <div role="status" className="rounded-xl bg-teal/10 px-4 py-3 text-sm text-foreground dark:text-white">
            You&apos;re unsubscribed. You won&apos;t get Bidii Schools news and update emails any more.
          </div>
          <p className="text-sm text-slate dark:text-white/60">
            You&apos;ll still get emails about your account and its security, like sign-in codes and password changes.
          </p>
          <button type="button" className={secondaryCls} disabled={busy} onClick={() => save(true)}>
            {busy ? "Saving…" : "Subscribe again"}
          </button>
        </>
      ) : (
        <>
          <p className="text-sm text-slate dark:text-white/60">
            Stop getting Bidii Schools news and update emails? You&apos;ll still get emails about your account and its
            security, like sign-in codes and password changes.
          </p>
          <button type="button" className={buttonCls} disabled={busy} onClick={() => save(false)}>
            {busy ? "Saving…" : "Unsubscribe"}
          </button>
        </>
      )}
      {error && (
        <div role="alert" className="rounded-xl bg-danger-bg border border-danger/20 text-danger text-sm px-4 py-3">
          {error}
        </div>
      )}
    </div>
  );
}
