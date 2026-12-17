import { notFound, redirect } from "next/navigation";
import { getCurrentUser } from "@/lib/auth";

/**
 * Role-independent links for emails: /account/fees, /account/results,
 * /account/notifications, /account/profile, /account/home.
 *
 * An email can't know whether it is going to a parent, a bursar or a teacher,
 * so it links here and this page sends each person to their own page. Signed
 * out, it goes through login first and comes back. Because the links are on
 * app.bidiischools.co.ke, phones with the Bidii app installed open them in
 * the app; everyone else gets the website.
 *
 * (/account/security is its own page, see ../security.)
 */

export const dynamic = "force-dynamic";

type Section = "fees" | "results" | "notifications" | "profile" | "home";
const SECTIONS: readonly Section[] = ["fees", "results", "notifications", "profile", "home"];

function home(role: string): string {
  switch (role) {
    case "SUPER_ADMIN": return "/super-admin";
    case "PRINCIPAL":   return "/principal";
    case "TEACHER":     return "/teacher";
    case "ADMIN_STAFF":
    case "BURSAR":      return "/staff";
    case "PARENT":      return "/parent";
    default:            return "/login?notice=dashboard-not-ready";
  }
}

function destination(section: Section, role: string): string {
  const base = home(role);
  switch (section) {
    case "fees":
      if (role === "PARENT") return "/parent/fees";
      if (role === "PRINCIPAL") return "/principal/finance";
      if (role === "BURSAR" || role === "ADMIN_STAFF") return "/staff/finance";
      return base;
    case "results":
      if (role === "PARENT") return "/parent/results";
      if (role === "PRINCIPAL") return "/principal/results";
      if (role === "TEACHER") return "/teacher/results";
      return base;
    case "notifications":
      return role === "PARENT" ? "/parent/notifications" : base;
    case "profile":
      if (role === "SUPER_ADMIN") return "/super-admin/settings";
      return role === "BURSAR" || role === "ADMIN_STAFF" ? "/staff/profile" : `${base}/profile`;
    case "home":
      return base;
  }
}

export default async function AccountLink({
  params,
  searchParams,
}: {
  params: { section: string };
  searchParams?: { child?: string };
}) {
  const section = params.section as Section;
  if (!SECTIONS.includes(section)) notFound();

  // A child's id, passed through so a parent with several children lands on
  // the right one. Ids are cuid-like: letters, digits, - and _ only.
  const child = searchParams?.child && /^[A-Za-z0-9_-]{1,64}$/.test(searchParams.child) ? searchParams.child : null;
  const query = child ? `?child=${encodeURIComponent(child)}` : "";

  const user = await getCurrentUser();
  if (!user) {
    redirect(`/login?next=${encodeURIComponent(`/account/${section}${query}`)}`);
  }

  const target = destination(section, user.role);
  const passChild = child && user.role === "PARENT" && (section === "fees" || section === "results");
  redirect(passChild ? `${target}${query}` : target);
}
