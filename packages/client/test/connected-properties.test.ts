import { expect, test } from "bun:test";
import type { TFunction } from "i18next";
import type { ConnectorDef, CustomServer, CustomTool } from "../src/api/types";
import { connectAppDone } from "../src/lib/action-cards";
import { appConnector, asksCount, connectedItems, fromServer, orgAccessChange } from "../src/lib/connected";
import { sameServer, serverCovers } from "../src/lib/custom-tools";

const server = (serverUrl: string, tools: CustomTool[] = []): CustomServer => ({
  id: "account",
  label: "App",
  serverUrl,
  tools,
  authType: "oauth",
  createdAt: "2026-01-01",
  reviewedAt: null,
});
const def = (id: string, serverUrl: string): ConnectorDef => ({
  id,
  label: id,
  serverUrl,
  description: "",
  kind: "remote_mcp",
  category: "dev",
  auth: ["oauth"],
  oauthConfigured: true,
  available: true,
  iconUrl: null,
  brandColor: null,
  scopes: [],
  tools: [],
});

// 0aaea586d5, cb969b4491
test("approval totals match every saved and suggested level without needing tool labels", () => {
  const tools: CustomTool[] = [];
  let expected = 0;
  for (const access of [null, "off", "read", "write", "approval"] as const)
    for (const hint of [null, false, true])
      for (const suggestedAccess of [null, "read", "write", "approval"] as const)
        for (const sensitive of [false, true]) {
          tools.push({
            name: `tool_${tools.length}`,
            description: "",
            label: "",
            firstSeenAt: "",
            access,
            readOnlyHint: hint,
            suggestedAccess,
            sensitive,
          });
          const chosen = access ?? suggestedAccess ?? (hint ? "read" : "approval");
          if (chosen === "approval" || (sensitive && chosen !== "off")) expected++;
        }
  const t = (() => {
    throw new Error("counting should not format labels");
  }) as unknown as TFunction;
  for (const order of [tools, tools.toReversed()])
    expect(asksCount(t, { server: server("", order), def: null })).toBe(expected);
});

// b7bbfa3191, 2c5caac9a9, 5673663074
test("bulk lookup preserves the first matching preset, missing addresses and each account's own status", () => {
  const urls = ["https://app.test/mcp", "https://app.test/mcp?read_only=true", "https://app.test:8443/mcp", ""];
  const catalog = urls.flatMap((url, i) => [
    { ...def("local", url), kind: "catalog" as const },
    def(`preset${i}`, url),
    def(`other${i}`, url),
  ]);
  for (const defs of [catalog, catalog.toReversed(), []])
    for (const suffix of ["", "/", "///"]) {
      const accounts = urls.flatMap((url, i) =>
        ["active", "needs_reconnect"].map((status, j) => ({
          ...server(url ? url.toUpperCase() + suffix : ""),
          id: `${i}-${j}`,
          status: status as "active" | "needs_reconnect",
          toolsError: j ? "Not available" : null,
          ownerUserId: j ? "owner" : null,
          createdAt: `2026-01-0${4 - i}`,
        })),
      );
      const ordered = accounts.toSorted((a, b) => a.createdAt.localeCompare(b.createdAt));
      const items = connectedItems([], accounts, defs);
      expect(items).toEqual(ordered.map((a) => fromServer(a, defs)));
      for (const item of items) {
        const account = item.server;
        if (!account) throw new Error("missing account");
        expect(item.toolsError).toBe(account.toolsError ?? null);
        expect(item.ownerUserId).toBe(account.ownerUserId ?? null);
        const url = urls[Number(account.id[0])];
        const card = { kind: "connect_app" as const, why: "", forUserId: null, url };
        expect(connectAppDone(card, [item])).toBe(Boolean(url) && account.status === "active");
        if (url && defs.length) expect(item.def?.id).toBe((defs === catalog ? "preset" : "other") + account.id[0]);
        else expect(item.def).toBeNull();
      }
    }
});

// 78ae023a3a, 24cafde28d
test("a redacted origin covers paths only at a host boundary and exact addresses retain internal slashes", () => {
  for (const port of ["", ":443", ":8443"]) {
    const origin = `https://app.test${port}`;
    for (const suffix of ["/mcp", "?q=1", "#page", "/a//b"]) {
      expect(serverCovers(origin.toUpperCase(), origin + suffix)).toBe(true);
      expect(serverCovers(origin, `${origin}.other${suffix}`)).toBe(false);
      expect(serverCovers(`${origin}/mcp`, `${origin}/mcp${suffix}`)).toBe(false);
    }
    for (const n of [1, 2, 16, 128]) {
      const url = `${origin + "/".repeat(n)}MCP`;
      expect(sameServer(url, url.toLowerCase() + "/".repeat(n))).toBe(true);
      expect(sameServer(url, `${origin}//mcp`)).toBe(n === 2);
    }
  }
});

test("non-Latin catalog names remain distinct even when punctuation and account numbers change", () => {
  const names = ["日報", "週報", "Отчёт", "経費", "보고서"];
  const catalog = names.map((label, i) => ({ label, id: `app-${i}` }));
  for (const item of catalog)
    for (const ending of ["", " 2", " (Acme) 3"]) expect(appConnector(catalog, item.label + ending)).toBe(item);
  for (const unknown of ["", "---", "月報", "рецепт"]) expect(appConnector(catalog, unknown)).toBeNull();
});

// ac4bede1aa
test("GitHub organization changes retain provider order and ignore a reorder", () => {
  const t = ((key: string, o?: { names: string }) => o?.names ?? key) as unknown as TFunction;
  for (const n of [0, 1, 3, 32, 200]) {
    const before = Array.from({ length: n }, (_, i) => `org${i}`);
    const after = [...before.toReversed(), "B", "A"].filter((x) => x !== "org1");
    expect(orgAccessChange(t, before, before.toReversed())).toBe("connectFlow.githubOrgs.same");
    expect(orgAccessChange(t, before, after)).toBe(n > 1 ? "B, A org1" : "B, A");
  }
});
