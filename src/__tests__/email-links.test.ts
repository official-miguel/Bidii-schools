/**
 * Links that Bidii's emails rely on: safe post-login redirects and signed
 * unsubscribe links.
 */
import { safeNextPath } from "@/lib/safe-redirect";

describe("safeNextPath", () => {
  it("allows same-site paths, including query strings", () => {
    expect(safeNextPath("/parent/fees")).toBe("/parent/fees");
    expect(safeNextPath("/account/fees?child=abc123")).toBe("/account/fees?child=abc123");
  });

  it("rejects other sites and script URLs", () => {
    for (const bad of [
      "https://evil.example",
      "//evil.example",
      "/\\evil.example",
      "javascript:alert(1)",
      " /\t/evil.example",
      "/\n/evil.example",
      "",
      null,
      undefined,
    ]) {
      expect(safeNextPath(bad as string | null | undefined)).toBeNull();
    }
  });
});

describe("unsubscribe tokens", () => {
  const OLD = process.env.SESSION_SECRET;
  beforeAll(() => {
    process.env.SESSION_SECRET = "test-secret-for-unsubscribe-links";
  });
  afterAll(() => {
    process.env.SESSION_SECRET = OLD;
  });

  // Imported lazily so the secret above is in place.
  const load = () => require("@/lib/email-preferences") as typeof import("@/lib/email-preferences");

  it("round-trips an address, case-insensitively", () => {
    const { unsubscribeToken, verifyUnsubscribeToken } = load();
    const token = unsubscribeToken("Parent@Example.com");
    expect(token).toBeTruthy();
    expect(verifyUnsubscribeToken(token)).toBe("parent@example.com");
  });

  it("rejects forged or altered tokens", () => {
    const { unsubscribeToken, verifyUnsubscribeToken } = load();
    const token = unsubscribeToken("parent@example.com")!;
    const [, sig] = token.split(".");
    const other = Buffer.from("someone@else.com").toString("base64url");
    expect(verifyUnsubscribeToken(`${other}.${sig}`)).toBeNull();
    expect(verifyUnsubscribeToken(`${token}x`)).toBeNull();
    expect(verifyUnsubscribeToken("garbage")).toBeNull();
    expect(verifyUnsubscribeToken("")).toBeNull();
  });

  it("builds links on the app domain, so the installed app opens them", () => {
    const { unsubscribeUrl, listUnsubscribeHeaders } = load();
    expect(unsubscribeUrl("parent@example.com")).toMatch(/^https:\/\/app\.bidiischools\.co\.ke\/unsubscribe\?token=/);
    const headers = listUnsubscribeHeaders("parent@example.com")!;
    expect(headers["List-Unsubscribe"]).toMatch(/^<https:\/\/app\.bidiischools\.co\.ke\/api\/email\/unsubscribe\?token=.+>$/);
    expect(headers["List-Unsubscribe-Post"]).toBe("List-Unsubscribe=One-Click");
  });
});

describe("withEmailPrefill", () => {
  const { withEmailPrefill } = require("@/lib/email-prefill") as typeof import("@/lib/email-prefill");

  it("adds the address after #, never in the query string", () => {
    expect(withEmailPrefill("https://app.bidiischools.co.ke/forgot-password", "jane.doe+1@school.ac.ke")).toBe(
      "https://app.bidiischools.co.ke/forgot-password#email=jane.doe%2B1%40school.ac.ke"
    );
    expect(withEmailPrefill("https://app.bidiischools.co.ke/login?next=%2Fparent", "a@b.co")).toBe(
      "https://app.bidiischools.co.ke/login?next=%2Fparent#email=a%40b.co"
    );
  });

  it("leaves links alone when there's no address", () => {
    expect(withEmailPrefill("https://app.bidiischools.co.ke/login", null)).toBe("https://app.bidiischools.co.ke/login");
    expect(withEmailPrefill("https://app.bidiischools.co.ke/login", "not-an-email")).toBe("https://app.bidiischools.co.ke/login");
  });
});
