import { afterEach, describe, expect, test } from "bun:test";
import { createFakeCaptchaSolver } from "@dougbot/adapters";
import { schema } from "@dougbot/db";
import { setCaptchaRules } from "../src/browser/captcha-rules";
import { type CaptchaWay, solveCaptcha } from "../src/browser/captcha-solve";
import { type Fixture, setup } from "./fixtures";

/** The only door to a paid solver (docs/adr/doug-0221-captcha-on-chosen-sites.md). */

let f: Fixture;
afterEach(async () => {
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

const start = async () => {
  f = await setup();
  await setCaptchaRules(f.db, f.owner.id, f.org.id, {
    on: true,
    sites: ["example.com"],
    authorizedSites: ["example.com"],
  });
};
const solve = (ways: CaptchaWay[], change: Partial<Parameters<typeof solveCaptcha>[1]> = {}, signal?: AbortSignal) =>
  solveCaptcha(
    { db: f.db, ways },
    {
      kind: "turnstile",
      url: "https://example.com/contato",
      siteKey: "k",
      fields: [{ type: "email" }],
      buttons: ["Enviar"],
      orgId: f.org.id,
      agentId: f.agent.id,
      runId: crypto.randomUUID(),
      ...change,
    },
    signal,
  );
const tries = async () =>
  (await f.db.select().from(schema.captchaTries)).map((t) => [t.status, t.costNanoUsd] as const);

describe("solveCaptcha", () => {
  test("the first way that has a solver is asked, with its price held, then settled", async () => {
    await start();
    const own = createFakeCaptchaSolver([
      async () => {
        expect(await tries()).toEqual([["held", 2_000_000]]);
        return { status: "solved", token: "tok", costNanoUsd: 1_300_000 };
      },
    ]);
    const wallet = createFakeCaptchaSolver();
    expect(await solve([async () => null, async () => own, async () => wallet])).toEqual({ token: "tok" });
    expect(await tries()).toEqual([["solved", 1_300_000]]);
    expect(wallet.calls).toHaveLength(0);
    // Only the outcome is kept, never the token.
    expect(JSON.stringify(await f.db.select().from(schema.auditLog))).not.toContain('"tok"');
  });

  test("a refusal goes to a person, never to the next way", async () => {
    await start();
    const wallet = createFakeCaptchaSolver();
    const own = createFakeCaptchaSolver([{ status: "failed", reason: "balance", costNanoUsd: 0 }]);
    expect(await solve([async () => own, async () => wallet])).toEqual({ person: "balance" });
    expect(wallet.calls).toHaveLength(0);
    expect(await tries()).toEqual([["failed", 0]]);
  });

  test("what the rules refuse, and a workspace with no way to pay, send nothing", async () => {
    await start();
    const solver = createFakeCaptchaSolver();
    const ways = [async () => solver];
    expect(await solve(ways, { url: "https://other.com/" })).toEqual({ person: "site" });
    expect(await solve(ways, { url: "https://example.com/login" })).toEqual({ person: "person" });
    expect(await solve(ways, { kind: "hcaptcha" })).toEqual({ person: "kind" });
    expect(await solve([])).toEqual({ person: "none" });
    expect(await solve(ways, {}, AbortSignal.abort())).toEqual({ person: "stopped" });
    expect(solver.calls).toHaveLength(0);
    expect(await tries()).toEqual([]);
  });

  test("an end nobody knows, or a solver that breaks, keeps the price and uses the run's try", async () => {
    await start();
    const solver = createFakeCaptchaSolver([
      { status: "unknown", reason: "timeout" },
      () => Promise.reject(new Error("bug")),
    ]);
    const ways = [async () => solver];
    const runId = crypto.randomUUID();
    expect(await solve(ways, { runId })).toEqual({ person: "timeout" });
    expect(await solve(ways, { runId })).toEqual({ person: "used" });
    expect(await solve(ways)).toEqual({ person: "unanswered" });
    expect(await tries()).toEqual([
      ["unknown", 2_000_000],
      ["unknown", 2_000_000],
    ]);
  });

  test("stopped while it was solved: paid for, but the token goes nowhere", async () => {
    await start();
    const stop = new AbortController();
    const solver = createFakeCaptchaSolver([
      async () => {
        stop.abort();
        return { status: "solved", token: "t", costNanoUsd: 1_000_000 };
      },
    ]);
    expect(await solve([async () => solver], {}, stop.signal)).toEqual({ person: "stopped" });
    expect(await tries()).toEqual([["solved", 1_000_000]]);
  });
});
