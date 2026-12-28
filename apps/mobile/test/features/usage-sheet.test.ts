import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  coverOf,
  emailStart,
  sharedOwner,
  shareFact,
  shareWords,
  tightestAccount,
} from "../../src/features/usage/sheet-logic";
import { translator } from "./fixtures";

const src = (path: string) => readFileSync(join(import.meta.dir, "../../src", path), "utf8");
const NOW = Date.parse("2026-12-04T18:00:00Z");
const later = (minutes: number) => new Date(NOW + minutes * 60_000).toISOString();
const usage = (five: number, week: number, limited = false) => ({
  windows: [
    { kind: "five_hour", usedPercent: five, resetsAt: later(95) },
    { kind: "seven_day", usedPercent: week, resetsAt: later(60 * 24 * 3) },
  ],
  ...(limited ? { limited: true } : {}),
  at: later(-2),
});

/**
 * The usage ring's glance and IA e uso in plain words (the owner's pass of 4 December 2026): the account closest to its
 * limit, who answers for it, the address's start, whose the accounts are said once, and parts with no tokens.
 */
describe("the usage ring's sheet", () => {
  test("the account closest to its limit leads: at its limit first, then its fullest window", () => {
    const fine = { key: "a", signedOut: false, usage: usage(46, 20) };
    const full = { key: "b", signedOut: false, usage: usage(100, 71, true) };
    const out = { key: "c", signedOut: true, usage: usage(100, 100, true) };
    expect(tightestAccount([fine, full, out] as never[], NOW)?.key).toBe("b");
    expect(tightestAccount([fine] as never[], NOW)?.key).toBe("a");
    expect(tightestAccount([{ key: "d", signedOut: false, usage: null }] as never[], NOW)).toBeNull();
  });

  test("who answers at the limit: the first stand-in on that computer with room, and who stopped with none", () => {
    const account = { accountId: "c1", machineId: "mac", usage: usage(100, 71, true) };
    const mine = (id: string, label: string, useOrder: number | null, room = true, machineId = "mac") => ({
      id,
      label,
      mine: true,
      status: "active" as const,
      useOrder,
      machineId,
      usage: room ? usage(34, 52) : usage(100, 90, true),
    });
    const accounts = [
      mine("c1", "Claude", 1, false),
      mine("c3", "Claude 3", null),
      mine("c2", "Claude 2", 2),
      mine("x", "Other Mac", 0, true, "other"),
    ];
    const alerts = [{ accountId: "c1", agents: [{ id: "a-rosa", name: "Rosa" }] }];
    expect(coverOf(account, accounts as never, alerts as never, NOW)).toEqual({
      standIn: "Claude 2",
      stopped: ["Rosa"],
    });
    // A stand-in at its own limit covers nothing; an account with room needs no cover.
    expect(coverOf(account, [mine("c2", "Claude 2", 2, false)] as never, [], NOW).standIn).toBeNull();
    expect(coverOf({ ...account, usage: usage(20, 30) }, accounts as never, [], NOW)).toEqual({
      standIn: null,
      stopped: [],
    });
  });

  test("an address's start tells two logins apart, never the whole address on three lines", () => {
    expect(emailStart("ana.ribeiro.estudiofarol.trabalho@gmail.com")).toBe("ana.ribeiro…");
    expect(emailStart("financeiro.estudiofarol@outlook.com")).toBe("financeiro…");
    expect(emailStart("ana@estudiofarol.com.br")).toBe("ana…");
    expect(emailStart(null)).toBeNull();
  });

  test("whose the accounts are is said once when the same for all, else on each row", () => {
    const words = (a: { owner: string }) => a.owner;
    expect(sharedOwner([{ owner: "de Ana · Todos usam" }, { owner: "de Ana · Todos usam" }], words)).toBe(
      "de Ana · Todos usam",
    );
    expect(sharedOwner([{ owner: "de Ana · Todos usam" }, { owner: "de Bia · Só Bia usa" }], words)).toBeNull();
    expect(sharedOwner([{ owner: "de Ana · Todos usam" }], words)).toBeNull();
  });

  test("an agent's part reads as its share of the window, never its tokens", async () => {
    const t = await translator("pt-BR");
    expect(shareFact(t, "pt-BR", "semana", { share: 36 })).toBe("semana 36%");
    expect(shareWords(t, "pt-BR", "semana", { share: 36 })).toBe(" · semana 36%");
    expect(shareFact(t, "pt-BR", null, { share: 0, now: true })).toBe("usa agora");
    expect(shareWords(t, "pt-BR", null, { share: 0 })).toBe("");
    const page = src("features/usage/UsageScreen.tsx");
    expect(page).not.toContain("formatTokensShort");
    expect(page).not.toContain("shareFacts(");
    expect(page).not.toContain("kindFacts(");
  });

  test("IA e uso: the 5 hours once, the address's start, whose said once, the ring opening its sheet", () => {
    const page = src("features/usage/UsageScreen.tsx");
    expect(page).toContain("{line?.top && !open ? (");
    expect(page).toContain("emailStart(account.email)");
    expect(page).toContain("ownerShown={!common}");
    // The bar's agents in its own tone, every other one lighter: never an agent's color (it was blue).
    const parts = src("features/usage/parts.tsx");
    expect(parts).toMatch(/backgroundColor: i % 2 === 0 \? tone : `\$\{tone\}a6`/);
    expect(parts).not.toContain("g.light : g.deep");
    // With room, the lime (the ring's), never a black bar on the light stage; the levels' tones near the limit.
    expect(parts).toContain('level === "ok" ? (scheme === "dark" ? c.green : c.greenText) : c[PLAN_TONE[level]]');
    for (const file of ["features/usage/UsageScreen.tsx", "features/usage/UsageSheet.tsx", "features/ai/AiPanel.tsx"])
      expect(src(file)).not.toContain("PLAN_TONE[");
    expect(src("features/shell/HeaderUsageRing.tsx")).toContain('router.push("/usage-sheet")');
    expect(src("features/shell/HeaderUsageRing.tsx")).toContain('icon="chart"');
    expect(src("features/shell/HeaderUsageRing.tsx")).not.toContain("<ProviderLogo");
    const sheet = src("features/usage/UsageSheet.tsx");
    expect(sheet).toContain("useConnectedUsage");
    expect(sheet).toContain("planWindowSections");
    expect(sheet).toContain("<PlanModels");
    expect(sheet).toContain("refreshAccountUsage");
    expect(sheet).not.toContain("tightestAccount");
    expect(sheet).not.toContain("formatTokensShort");
  });
});
