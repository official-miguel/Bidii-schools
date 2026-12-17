import type { ReactNode } from "react";
import { Logo } from "@/components/Logo";

/**
 * The centred card used by the account pages that emails link to
 * (/account/security, /unsubscribe). Same look as the login and
 * forgot-password pages, and it works for every role.
 */
export function AccountShell({ title, subtitle, children }: { title: string; subtitle?: string; children: ReactNode }) {
  return (
    <div
      className="min-h-screen flex items-center justify-center px-4 py-10 relative overflow-hidden
                 bg-gradient-to-br from-teal-50/60 via-white to-slate-50
                 dark:from-[#0A1628] dark:via-[#0D2035] dark:to-[#0A1628]"
    >
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 opacity-[0.06] dark:opacity-[0.04]"
        style={{ backgroundImage: "radial-gradient(circle, #2C7F7E 1px, transparent 1px)", backgroundSize: "32px 32px" }}
      />
      <div className="w-full max-w-md relative z-10">
        <div className="flex flex-col items-center mb-8">
          <div className="rounded-2xl bg-teal/10 dark:bg-card/10 ring-1 ring-teal/20 dark:ring-white/20 p-4 mb-5 shadow-md">
            <Logo height={64} width={64} alt="Bidii" className="object-contain" />
          </div>
          <h1 className="text-2xl font-bold text-foreground dark:text-white tracking-tight text-center">{title}</h1>
          {subtitle && <p className="text-slate dark:text-white/50 text-sm mt-1 text-center px-4">{subtitle}</p>}
        </div>
        <div className="bg-card dark:bg-[#162233] rounded-2xl overflow-hidden shadow-xl dark:shadow-2xl ring-1 ring-black/5 dark:ring-white/10">
          <div className="h-0.5" style={{ background: "linear-gradient(90deg, #2C7F7E, #3A9998, #2C7F7E)" }} />
          <div className="p-7 space-y-4">{children}</div>
        </div>
      </div>
    </div>
  );
}

export const buttonCls =
  "inline-flex w-full items-center justify-center rounded-xl bg-teal px-4 py-3 text-sm font-semibold text-white hover:bg-teal/90 transition";
export const secondaryCls =
  "inline-flex w-full items-center justify-center rounded-xl border border-black/10 dark:border-white/15 px-4 py-3 text-sm font-semibold text-foreground hover:bg-black/5 dark:hover:bg-white/5 transition";
