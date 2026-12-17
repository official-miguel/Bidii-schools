import Link from "next/link";
import { redirect } from "next/navigation";
import type { Metadata } from "next";
import { getCurrentUser } from "@/lib/auth";
import { resolveDisplayName } from "@/lib/identity";
import { AccountShell, buttonCls, secondaryCls } from "../AccountShell";
import { SignOutButton } from "./SignOutButton";

/**
 * /account/security: where "Review your security settings" in Bidii's
 * security emails (new login, failed logins, password changed) lands.
 * Works for every role; signed out, it goes through login first.
 */

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Security · Bidii Schools" };

function home(role: string): string {
  switch (role) {
    case "SUPER_ADMIN": return "/super-admin";
    case "PRINCIPAL":   return "/principal";
    case "TEACHER":     return "/teacher";
    case "ADMIN_STAFF":
    case "BURSAR":      return "/staff";
    case "PARENT":      return "/parent";
    default:            return "/login";
  }
}

export default async function SecurityPage() {
  const user = await getCurrentUser();
  if (!user) redirect(`/login?next=${encodeURIComponent("/account/security")}`);

  const name = (await resolveDisplayName(user.id, user.role).catch(() => null)) ?? null;
  const signedInAs = user.email ?? user.phone ?? null;

  return (
    <AccountShell title="Security" subtitle="Keep your Bidii Schools account safe.">
      <div className="rounded-xl bg-teal/5 dark:bg-white/5 px-4 py-3 text-sm">
        <div className="text-slate dark:text-white/50">Signed in as</div>
        <div className="font-semibold text-foreground dark:text-white break-all">
          {name ? `${name}${signedInAs ? ` · ${signedInAs}` : ""}` : signedInAs ?? "Your account"}
        </div>
      </div>

      <section className="space-y-2">
        <h2 className="text-sm font-semibold text-foreground dark:text-white">Password</h2>
        <p className="text-sm text-slate dark:text-white/60">
          Change your password with a one-time code sent to your email or phone. Do this straight away if you got an
          email about a sign-in or password change you don&apos;t recognise.
        </p>
        <Link href="/forgot-password" className={buttonCls}>
          Change password
        </Link>
      </section>

      <section className="space-y-2 pt-2">
        <h2 className="text-sm font-semibold text-foreground dark:text-white">Sign-in alerts</h2>
        <p className="text-sm text-slate dark:text-white/60">
          We email you when your account is used on a new device, after repeated failed sign-in attempts, and when your
          password changes. These alerts can&apos;t be turned off.
        </p>
      </section>

      <section className="space-y-2 pt-2">
        <h2 className="text-sm font-semibold text-foreground dark:text-white">This device</h2>
        <SignOutButton className={secondaryCls} />
      </section>

      <p className="pt-2 text-center text-sm">
        <Link href={home(user.role)} className="font-medium text-teal hover:underline">
          Back to Bidii
        </Link>
      </p>
    </AccountShell>
  );
}
