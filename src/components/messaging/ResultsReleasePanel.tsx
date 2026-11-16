"use client";

import { useCallback, useEffect, useState } from "react";
import { CheckCircle2, Clock, EyeOff, Send } from "lucide-react";
import { royalCardClass } from "@/components/ui";

export interface ReleasePeriod {
  id: string;
  name: string;
  academicYear: string;
  term: number | null;
  isCurrent: boolean;
  hasMarks: boolean;
  releasedAt: string | null;
  releasedBy: string | null;
}

interface Props {
  /** Called whenever the list loads or a period's status changes. */
  onChange?: (periods: ReleasePeriod[]) => void;
}

const fmt = (iso: string) =>
  new Date(iso).toLocaleString(undefined, { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });

/**
 * Release exam results to the parent portal. Everyone on staff sees which
 * exams are released; only the Principal and staff with the "Release exam
 * results" permission get the buttons.
 */
export default function ResultsReleasePanel({ onChange }: Props) {
  const [periods, setPeriods] = useState<ReleasePeriod[]>([]);
  const [canRelease, setCanRelease] = useState(false);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const load = useCallback(async () => {
    const r = await fetch("/api/messaging/exam-results/release").catch(() => null);
    if (r?.ok) {
      const d = (await r.json()) as { periods: ReleasePeriod[]; canRelease: boolean };
      setPeriods(d.periods);
      setCanRelease(d.canRelease);
      onChange?.(d.periods);
    }
    setLoading(false);
  }, [onChange]);

  useEffect(() => { load(); }, [load]);

  async function setRelease(p: ReleasePeriod, release: boolean) {
    setBusyId(p.id); setError(""); setNotice(""); setConfirmId(null);
    const r = await fetch("/api/messaging/exam-results/release", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ periodId: p.id, release }),
    }).catch(() => null);
    if (r?.ok) {
      setNotice(release
        ? `${p.name} results are now visible to parents. Parents have been notified in the app.`
        : `${p.name} results are hidden from parents again.`);
      await load();
    } else {
      const d = r ? ((await r.json().catch(() => ({}))) as { error?: string }) : {};
      setError(d.error ?? "Could not update the release. Check your connection and try again.");
    }
    setBusyId(null);
  }

  const shown = periods.filter((p) => p.hasMarks || p.releasedAt);

  return (
    <div className={`${royalCardClass} p-5 space-y-4`}>
      <div>
        <h2 className="font-display text-lg font-semibold text-foreground">Release results to parents</h2>
        <p className="text-sm text-slate mt-0.5">
          Parents see an exam&apos;s results in their portal only after it is released.
          {!canRelease && " Only the Principal or staff given permission can release results."}
        </p>
      </div>

      {notice && <p className="text-sm text-emerald-700" role="status">{notice}</p>}
      {error && <p className="text-sm text-danger" role="alert">{error}</p>}

      {loading ? (
        <div className="space-y-2">
          {[0, 1].map((i) => <div key={i} className="h-12 rounded-lg bg-line/40 animate-pulse" />)}
        </div>
      ) : shown.length === 0 ? (
        <p className="text-sm text-slate">No exam has marks entered yet.</p>
      ) : (
        <ul className="divide-y divide-border rounded-lg border border-border">
          {shown.map((p) => {
            const released = !!p.releasedAt;
            return (
              <li key={p.id} className="flex flex-col gap-3 p-3 sm:flex-row sm:items-center sm:justify-between">
                <div className="min-w-0">
                  <p className="text-sm font-medium text-foreground">
                    {p.name} · {p.academicYear}{p.term ? ` Term ${p.term}` : ""}
                    {p.isCurrent && <span className="ml-2 rounded bg-royal-50 px-1.5 py-0.5 text-xs text-royal">Current</span>}
                  </p>
                  {released ? (
                    <p className="mt-0.5 flex items-center gap-1 text-xs text-emerald-700">
                      <CheckCircle2 className="h-3.5 w-3.5" aria-hidden />
                      Visible to parents · released {fmt(p.releasedAt!)}{p.releasedBy ? ` by ${p.releasedBy}` : ""}
                    </p>
                  ) : (
                    <p className="mt-0.5 flex items-center gap-1 text-xs text-slate">
                      <Clock className="h-3.5 w-3.5" aria-hidden />
                      Not released · parents cannot see these results yet
                    </p>
                  )}
                </div>

                {canRelease && (
                  confirmId === p.id ? (
                    <div className="flex shrink-0 items-center gap-2">
                      <span className="text-xs text-slate">{released ? "Hide from parents?" : "Show to all parents?"}</span>
                      <button
                        type="button"
                        onClick={() => setRelease(p, !released)}
                        className={`rounded-md px-3 py-1.5 text-sm font-medium text-white ${released ? "bg-danger hover:opacity-90" : "bg-royal hover:bg-royal-light"}`}
                      >
                        {released ? "Withdraw" : "Release"}
                      </button>
                      <button type="button" onClick={() => setConfirmId(null)} className="rounded-md border border-border px-3 py-1.5 text-sm text-slate hover:bg-background">
                        Cancel
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      disabled={busyId === p.id}
                      onClick={() => setConfirmId(p.id)}
                      className={`flex shrink-0 items-center justify-center gap-1.5 rounded-md px-4 py-2 text-sm font-medium transition-colors disabled:opacity-60 ${
                        released
                          ? "border border-border text-slate hover:bg-background"
                          : "bg-royal text-white shadow-sm hover:bg-royal-light"
                      }`}
                    >
                      {released ? <EyeOff className="h-4 w-4" aria-hidden /> : <Send className="h-4 w-4" aria-hidden />}
                      {busyId === p.id ? "Saving…" : released ? "Withdraw" : "Release results"}
                    </button>
                  )
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
