import { afterEach, describe, expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import {
  type CaptchaRequest,
  captchaRefusal,
  endCaptchaTry,
  getCaptchaRules,
  holdCaptchaTry,
  setCaptchaRules,
} from "../src/browser/captcha-rules";
import { type Fixture, setup } from "./fixtures";

/** Who may have a site's check solved, where and for how much (docs/adr/doug-0221-captcha-on-chosen-sites.md). */

const rules = { on: true, sites: ["example.com", "*.loja.com.br"], monthNanoUsd: 2_000_000_000 };
const listed = { sites: ["example.com"], authorizedSites: ["example.com"] };
const contact: CaptchaRequest = {
  kind: "turnstile",
  url: "https://example.com/contato",
  fields: [
    { type: "email", name: "email" },
    { type: "textarea", name: "mensagem" },
  ],
  buttons: ["Enviar"],
};
const refusal = (change: Partial<CaptchaRequest>) => captchaRefusal(rules, { ...contact, ...change });

describe("the page", () => {
  test("a listed site's plain form passes; off, or with no site listed, nothing does", () => {
    expect(refusal({})).toBeNull();
    expect(captchaRefusal({ ...rules, on: false }, contact)).toBe("off");
    expect(captchaRefusal({ ...rules, sites: [] }, contact)).toBe("site");
  });

  test.each([
    ["https://www.example.com/contato", null],
    ["https://sub.loja.com.br/", null],
    ["https://loja.com.br/", null],
    ["https://sub.example.com/", "site"],
    ["https://example.com.evil.net/", "site"],
    ["https://outraloja.com.br/", "site"],
    ["http://example.com/", "site"],
    ["https://user:x@example.com/", "site"],
    ["https://example.com:8443/", "site"],
    ["not an address", "site"],
  ] as const)("the list reads %s as %p", (url, expected) => {
    expect(refusal({ url })).toBe(expected);
  });

  test.each([
    ["a password", { fields: [{ type: "password" }] }],
    ["a one-time code", { fields: [{ type: "text", autocomplete: "one-time-code" }] }],
    ["a code by its label", { fields: [{ type: "text", label: "Código de verificação" }] }],
    ["a user name", { fields: [{ type: "email", autocomplete: "section-a username" }] }],
    ["a card", { fields: [{ type: "text", autocomplete: "cc-number" }] }],
    ["a card by its name", { fields: [{ type: "text", name: "cardNumber" }] }],
    ["a sign-in with only an email", { url: "https://example.com/minha-conta/login" }],
    ["a sign-up", { buttons: ["Cadastre-se"] }],
    ["a sign-up in camel case", { url: "https://example.com/signUp" }],
    ["a purchase", { buttons: ["Comprar agora"] }],
    ["a form that couldn't be read", { fields: null }],
  ] as [string, Partial<CaptchaRequest>][])("%s is a person's", (_what, change) => {
    expect(refusal(change)).toBe("person");
  });

  test.each([
    "https://www.gov.br/x",
    "https://meu.inss.gov.br/",
    "https://portal.banco.b.br/",
    "https://bancoxyz.bank/",
  ])("%s is a person's even if it got on the list", (url) => {
    const sites = [new URL(url).hostname];
    expect(captchaRefusal({ ...rules, sites }, { ...contact, url })).toBe("person");
  });

  test("a kind nobody here solves", () => {
    expect(refusal({ kind: "recaptcha_v3" })).toBe("kind");
    expect(refusal({ kind: "recaptcha_v2" })).toBeNull();
  });
});

describe("the workspace", () => {
  let f: Fixture;
  afterEach(async () => {
    const current = f;
    f = undefined as unknown as Fixture;
    await current?.close();
  });

  const hold = (change: Partial<Parameters<typeof holdCaptchaTry>[1]> = {}) =>
    holdCaptchaTry(f.db, {
      ...contact,
      orgId: f.org.id,
      agentId: f.agent.id,
      runId: crypto.randomUUID(),
      maxCostNanoUsd: 4_000_000,
      ...change,
    });
  const idOf = (r: Awaited<ReturnType<typeof hold>>) => {
    if ("refused" in r) throw new Error(`refused: ${r.refused}`);
    return r.id;
  };
  const tries = () => f.db.select().from(schema.captchaTries);

  test("starts off with no site; an administrator changes it and the audit says what", async () => {
    f = await setup();
    expect(await getCaptchaRules(f.db, f.owner.id, f.org.id)).toEqual({
      on: false,
      sites: [],
      monthNanoUsd: 2_000_000_000,
      spentNanoUsd: 0,
      canEdit: true,
    });
    expect(await hold()).toEqual({ refused: "off" });
    const view = await setCaptchaRules(f.db, f.owner.id, f.org.id, {
      on: true,
      sites: ["https://Example.com/x"],
      authorizedSites: ["example.com"],
    });
    expect(view).toMatchObject({ on: true, sites: ["example.com"], monthNanoUsd: 2_000_000_000 });
    const audit = await f.db
      .select()
      .from(schema.auditLog)
      .where(eq(schema.auditLog.action, "organization.captcha_rules"));
    expect(audit.map((a) => a.details)).toEqual([
      { on: true, sites: ["example.com"], monthNanoUsd: 2_000_000_000, authorizedSites: ["example.com"] },
    ]);
    await expect(setCaptchaRules(f.db, "nobody", f.org.id, { on: false })).rejects.toThrow();
  });

  test("refuses a list too wide, a bank's or a government's site, and a limit out of range", async () => {
    f = await setup();
    for (const site of ["*.com.br", "meu.inss.gov.br", "*.banco.b.br", "not a site"]) {
      await expect(
        setCaptchaRules(f.db, f.owner.id, f.org.id, { sites: [site], authorizedSites: [site] }),
      ).rejects.toThrow();
    }
    for (const monthNanoUsd of [-1, 0.5, 20_000_000_001]) {
      await expect(setCaptchaRules(f.db, f.owner.id, f.org.id, { monthNanoUsd })).rejects.toThrow();
    }
  });

  test("a site joins the list only with the person's word for it, and stays without saying it again", async () => {
    f = await setup();
    const set = (input: Parameters<typeof setCaptchaRules>[3]) => setCaptchaRules(f.db, f.owner.id, f.org.id, input);
    await expect(set({ on: true, sites: ["example.com"] })).rejects.toThrow("example.com");
    await set({ on: true, ...listed });
    await expect(set({ sites: ["example.com", "other.com"], authorizedSites: ["example.com"] })).rejects.toThrow(
      "other.com",
    );
    expect((await getCaptchaRules(f.db, f.owner.id, f.org.id)).sites).toEqual(["example.com"]);
    expect((await set({ sites: ["example.com"], monthNanoUsd: 1 })).monthNanoUsd).toBe(1);
    // Taken off and put back is a new word.
    await set({ sites: [] });
    await expect(set({ sites: ["example.com"] })).rejects.toThrow();
  });

  test("one try a run, its price held before and settled once after", async () => {
    f = await setup();
    await setCaptchaRules(f.db, f.owner.id, f.org.id, { on: true, ...listed });
    const runId = crypto.randomUUID();
    const id = idOf(await hold({ runId, url: "https://example.com/contato?cpf=12345678900" }));
    const spent = async () => (await getCaptchaRules(f.db, f.owner.id, f.org.id)).spentNanoUsd;
    expect(await spent()).toBe(4_000_000);
    expect(await hold({ runId })).toEqual({ refused: "used" });
    expect(await endCaptchaTry(f.db, f.org.id, id, { status: "solved", costNanoUsd: 1_300_000 })).toBe(true);
    expect(await endCaptchaTry(f.db, f.org.id, id, { status: "failed", costNanoUsd: 0 })).toBe(false);
    expect(await spent()).toBe(1_300_000);
    expect(await hold({ runId })).toEqual({ refused: "used" });
    // Only the site is kept, in the row and in the audit.
    expect((await tries()).map((t) => [t.site, t.status])).toEqual([["example.com", "solved"]]);
    const audit = await f.db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "captcha.try_ended"));
    expect(audit).toHaveLength(1);
    expect(JSON.stringify(audit)).not.toContain("12345678900");
  });

  test("the month's limit counts what is held, even for tries at once; an unknown end keeps its price", async () => {
    f = await setup();
    await setCaptchaRules(f.db, f.owner.id, f.org.id, { on: true, ...listed, monthNanoUsd: 8_000_000 });
    const results = await Promise.all([hold(), hold(), hold()]);
    expect(results.filter((r) => "refused" in r)).toEqual([{ refused: "month" }]);
    const [first, second] = (await tries()).map((t) => t.id) as [string, string];
    await endCaptchaTry(f.db, f.org.id, first, { status: "unknown" });
    expect(await hold()).toEqual({ refused: "month" });
    await endCaptchaTry(f.db, f.org.id, second, { status: "canceled", costNanoUsd: 0 });
    idOf(await hold());
    // Next month starts again.
    const now = new Date();
    idOf(await hold({ now: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)) }));
  });
});
