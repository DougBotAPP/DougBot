import { describe, expect, test } from "bun:test";
import { createContext, runInContext } from "node:vm";
import type { Approval } from "../src/api/types";
import { formatFieldValue } from "../src/kanban/lib";
import type { KanbanFieldDef } from "../src/kanban/types";
import { approvalLine, byAsked } from "../src/lib/approval-card";
import { isDocEdit } from "../src/lib/approval-kind";
import { slotClock } from "../src/lib/calendar-conflict";
import { formatChartValue } from "../src/lib/chart";
import { holdsKey } from "../src/lib/import/shared";
import { type FloorAgent, namedAgent } from "../src/lib/live-floor";
import { localAppPage } from "../src/lib/local-app-page";
import { factParts } from "../src/lib/origins";
import { dayMonth, runClocks, runLabel } from "../src/lib/recurrence";
import { compactCredits, fixedIpPrice } from "../src/wallet/logic";

function refSettledAt(a: Approval): string | null {
  if (a.status === "pending") return null;
  if (a.status === "approved") return a.result ? (a.executedAt ?? a.decidedAt ?? a.createdAt) : null;
  return a.decidedAt ?? (a.status === "expired" ? a.expiresAt : a.createdAt);
}

function refApprovalLine(card: readonly Approval[]) {
  const items = [...card].sort(byAsked);
  const lined = (a: Approval) => Boolean(a.runId) && !a.runAt;
  const toDo = (a: Approval) => a.status === "approved" && !a.executedAt && !a.result && lined(a);
  const out = new Map<
    string,
    { position: number; count: number; waitsOn: Approval | null; waitsOnAt: number | null; freeSince: string | null }
  >();
  items.forEach((a, i) => {
    let waitsOn: Approval | null = null;
    let freeSince: string | null = null;
    if (toDo(a)) {
      const place = items.findIndex((x) => x.runId === a.runId && toDo(x));
      waitsOn =
        items.find(
          (b, j) =>
            b.id !== a.id &&
            lined(b) &&
            (b.runId === a.runId
              ? b.status === "pending"
              : !isDocEdit(a) && j < place && (b.status === "pending" || (b.status === "approved" && !b.result))),
        ) ?? null;
      if (!waitsOn) {
        const times = items
          .filter((b, j) => b.id !== a.id && lined(b) && (j < place || b.runId === a.runId))
          .map(refSettledAt)
          .filter((x): x is string => x !== null);
        freeSince = [a.decidedAt ?? a.createdAt, ...times].reduce((x, y) => (x > y ? x : y));
      }
    }
    const waitsOnAt = waitsOn ? items.indexOf(waitsOn) + 1 : null;
    out.set(a.id, { position: i + 1, count: items.length, waitsOn, waitsOnAt, freeSince });
  });
  return out;
}

describe("approvalLine linear parity", () => {
  test("matches reference O(N²) algorithm across deterministic multi-run scenarios", () => {
    let seed = 1337;
    const rand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 0x100000000;
    };
    const statuses: Approval["status"][] = ["pending", "approved", "refused", "expired", "canceled"];
    for (let trial = 0; trial < 40; trial++) {
      const len = 1 + Math.floor(rand() * 25);
      const runs = [null, "r1", "r2", "r3", "r4"];
      const card: Approval[] = Array.from({ length: len }, (_, i) => {
        const status = statuses[Math.floor(rand() * statuses.length)] as Approval["status"];
        const hasResult = status === "approved" && rand() < 0.4;
        const hasExec = status === "approved" && !hasResult && rand() < 0.2;
        const t = new Date(1_700_000_000_000 + i * 1000).toISOString();
        const decidedAt =
          status !== "pending" ? new Date(1_700_000_050_000 + Math.floor(rand() * 50000)).toISOString() : null;
        return {
          id: `a-${trial}-${i}`,
          runId: runs[Math.floor(rand() * runs.length)] ?? null,
          runAt: rand() < 0.1 ? t : null,
          status,
          tool: rand() < 0.2 ? "google_docs_batch_update" : "github_create_issue",
          createdAt: t,
          decidedAt,
          executedAt: hasExec || hasResult ? decidedAt : null,
          expiresAt: new Date(1_700_000_200_000 + i * 1000).toISOString(),
          result: hasResult ? { ok: true } : null,
        } as unknown as Approval;
      });
      const actual = approvalLine(card);
      const expected = refApprovalLine(card);
      expect(actual.size).toBe(expected.size);
      for (const [id, exp] of expected) {
        expect(actual.get(id)).toEqual(exp);
      }
    }
  });
});

describe("localAppPage email scrub parity", () => {
  function runBridgeClean(samples: string[]) {
    const html = localAppPage("<!doctype html><html><head></head><body></body></html>", {
      appId: "la_1",
      token: "t".repeat(43),
      env: "live",
      theme: "light",
      locale: "en",
      route: "/",
      can: { state: false, connectors: false },
    });
    const match = html.match(/<script>([\s\S]*?)<\/script>/g);
    const bridge = match?.[1]?.replace(/^<script>|<\/script>$/g, "") ?? "";
    const reported: { message: string }[] = [];
    const listeners: Record<string, ((ev: unknown) => void)[]> = {};
    const sandbox = {
      window: null as unknown,
      __dougbotBoot: {
        appId: "la_1",
        token: "t".repeat(43),
        env: "live",
        theme: "light",
        locale: "en",
        route: "/",
        can: { state: false, connectors: false },
      },
      location: { hash: "" },
      navigator: { userActivation: { isActive: false } },
      document: { readyState: "complete", documentElement: { dataset: {}, lang: "" } },
      parent: {
        postMessage(msg: { type?: string; method?: string; params?: { message: string } }) {
          if (msg.method === "doug/error" && msg.params) reported.push(msg.params);
        },
      },
      queueMicrotask() {},
      addEventListener(type: string, fn: (ev: unknown) => void) {
        const list = listeners[type];
        if (list) list.push(fn);
        else listeners[type] = [fn];
      },
      URLSearchParams,
      Object,
      Map,
      Set,
      Promise,
      String,
      Blob,
    };
    sandbox.window = sandbox;
    const ctx = createContext(sandbox);
    runInContext(bridge, ctx);
    for (const s of samples) {
      for (const fn of listeners.error ?? []) fn({ message: s });
    }
    return reported.map((r) => r.message);
  }

  test("scrubs emails identically to the regex on edge cases and stays linear on non-matching input", () => {
    const samples = [
      "Contact alice@acme.com and bob@sub.example.org now",
      "a@b@c.d",
      "a@b.c@d.e",
      "@a@b.c",
      "a@.b and a@b. and a@.b.c",
      "no email here at all",
      `${"x".repeat(400)}@`,
    ];
    const got = runBridgeClean(samples);
    const ref = (text: string) =>
      text
        .slice(0, 1024)
        .replace(/[^\s@]+@[^\s@]+\.[^\s@]+/g, "[email]")
        .replace(/(?:https?|blob|data):[^\s)]+/g, "[url]")
        .replace(/[A-Za-z0-9_-]{32,}/g, "[value]")
        .slice(0, 512);
    expect(got).toEqual(samples.map(ref));
  });
});

describe("cached formatters, live-floor, origins, and holdsKey parity", () => {
  test("formatFieldValue caches Intl and field option maps cleanly", () => {
    const currency: KanbanFieldDef = { id: "f1", name: "Valor", type: "currency", currency: "BRL" };
    const sel: KanbanFieldDef = {
      id: "f2",
      name: "Origem",
      type: "select",
      options: [
        { id: "a", label: "Indicação" },
        { id: "b", label: "Site" },
      ],
    };
    const multi: KanbanFieldDef = { ...sel, id: "f3", type: "multi_select" };
    expect(formatFieldValue(currency, 1234.5, "pt-BR")).toContain("1.234,50");
    expect(formatFieldValue(sel, "a", "pt-BR")).toBe("Indicação");
    expect(formatFieldValue(multi, ["a", "b", "c"], "pt-BR")).toBe("Indicação, Site, c");
  });

  test("namedAgent caches folded names and detects in-place agent name edits", () => {
    const agents: FloorAgent[] = [
      { id: "1", name: "Ágata Silva", handle: "agata" },
      { id: "2", name: "Sebastião Lima", handle: "sebastiao" },
    ];
    expect(namedAgent("Oi Agata, tudo bem?", agents)).toBe("1");
    expect(namedAgent("Sebastien pode ver?", agents)).toBe("2");
    const firstAgent = agents[0];
    if (firstAgent) firstAgent.name = "Helena Costa";
    expect(namedAgent("Helena, vê isso", agents)).toBe("1");
  });

  test("factParts matches exact and containing sentence claims", () => {
    const text = "Receita subiu para R$ 120 mil em março.";
    const origin = { kind: "inference" as const };
    const parts = factParts(text, [{ text: "Receita subiu para R$ 120 mil", origin }]);
    const hit = parts.find((p) => p.text.includes("120"));
    expect(hit?.fact?.origin).toEqual(origin);
  });

  test("holdsKey hoisted regexes stay stateless across repeated calls", () => {
    const key = "token sk-ant-1234567890abcdef";
    expect(holdsKey(key)).toBe(true);
    expect(holdsKey(key)).toBe(true);
    expect(holdsKey("plain text without secrets")).toBe(false);
  });

  test("cached Intl helpers format consistently", () => {
    expect(fixedIpPrice(9900, "pt-BR")?.amount).toBe("99,00");
    expect(compactCredits(24_000, "en")).toBe("24K");
    expect(formatChartValue(15, "%", "en")).toBe("15%");
    expect(dayMonth("en", "2026-10-15")).toContain("15");
    expect(runLabel("en", "2026-10-15T09:00:00Z", "UTC")).toContain("9:00");
    expect(runClocks("en", ["2026-10-15T09:00:00Z"], "America/Sao_Paulo", "UTC")?.rows).toHaveLength(1);
    expect(slotClock("en", "UTC", new Date("2026-10-15T09:00:00Z"), "2026-10-15")).toContain("9:00");
  });
});
