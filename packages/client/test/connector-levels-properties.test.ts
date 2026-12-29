import { expect, test } from "bun:test";
import { array, forAll, pick, tuple } from "@dougbot/ui/testing/property";
import type { AccessScope, AccessState, AgentAccess } from "../src/api/types";
import {
  accessCell,
  connectorUsers,
  GMAIL_READ,
  levelIn,
  levelOf,
  levelsOf,
  resourcesOf,
} from "../src/lib/access-levels";
import { agentsUsing, appConnector } from "../src/lib/connected";
import { activeGrantCount } from "../src/lib/databases";
import { notIcloudMail } from "../src/lib/mail";

const flag = pick([true, false]);
const id = pick(["a", "b", "__proto__", "constructor", "c", "d", "e"]);
const state = pick(["off", "granted", "inherited"] as const);
function scope(scope: string, state: AccessState, sensitive = false): AccessScope {
  return {
    scope,
    state,
    label: scope,
    tools: [
      { scope, state, sensitive, name: scope, label: scope, description: "", readOnly: !sensitive, connectionId: "a" },
    ],
  };
}
const connector = (connectionId: string, scopes: AccessScope[], state: AccessState = "off") => ({
  connectionId,
  connector: "app",
  label: connectionId,
  custom: false,
  state,
  scopes,
});
const tree = (connectors: AgentAccess["connectors"]): AgentAccess => ({ connectors, all: false, builtins: [] });

test("6f7a3e6ff2: write-only tools never offer read, undecided servers retain every choice", () => {
  forAll(tuple(state, state, flag), ([whole, tool, sensitive]) => {
    const c = connector("a", [scope("posthog:exec", tool, sensitive), scope(GMAIL_READ, "granted")], whole);
    const a = tree([c]);
    expect(resourcesOf(a)[0]?.levels).toEqual(["none", "write"]);
    expect(levelIn(a, "connector:a")).toBe(tool === "off" ? "none" : "write");
    c.custom = true;
    c.scopes = [{ ...scope("custom:a:read", tool), tools: [] }];
    expect(resourcesOf(a)[0]?.levels).toEqual(["none", "read", "write"]);
    expect(levelIn(a, "connector:a")).toBe(whole !== "off" ? "write" : tool === "granted" ? "read" : "none");
  });
});

test("a partial grant is read only when exactly the readable tools are on", () => {
  forAll(
    array(tuple(state, flag, flag), { min: 1, max: 70 }),
    (rows) => {
      const scopes = rows.map(([s, read, sensitive], i) => scope(`app:${i}.${read ? "read" : "write"}`, s, sensitive));
      const readable = rows.map(([, read, sensitive]) => read && !sensitive);
      const enabled = rows.map(([s]) => s !== "off");
      const expected = !enabled.some(Boolean)
        ? "none"
        : enabled.every((v, i) => v === readable[i])
          ? "read"
          : enabled.every(Boolean)
            ? "write"
            : "custom";
      const resource = resourcesOf(tree([connector("a", scopes)]))[0];
      if (!resource) throw Error("missing resource");
      expect(levelOf(resource)).toBe(expected);
    },
    { maxSize: 70 },
  );
});

test("the matrix keeps the first matching resource, usage keeps the last level and respects directory order", () => {
  forAll(
    array(tuple(id, state, state), { min: 1, max: 65 }),
    (rows) => {
      const agents = [{ id: "b" }, { id: "unknown" }, { id: "a" }];
      const cs = rows.map(([key, r, w]) => connector(key, [scope("app:read", r), scope("app:write", w)]));
      const byAgent = new Map([
        ["a", tree(cs)],
        ["b", tree(cs.toReversed())],
      ]);
      const users = connectorUsers(agents, byAgent);
      for (const key of new Set(rows.map(([key]) => key))) {
        const resource = `connector:${key}`;
        expect(users.get(key) ?? []).toEqual(agents.filter((a) => levelIn(byAgent.get(a.id), resource) !== "none"));
        for (const a of byAgent.values()) {
          const mine = resourcesOf(a);
          expect(accessCell(mine, resource)).toBe(mine.find((x) => x.id === resource));
          expect(levelIn(a, resource)).toBe(levelsOf(a)[resource] ?? "none");
        }
      }
    },
    { maxSize: 65 },
  );
});

test("one access tree traversal per agent regardless of connection count", () => {
  for (const size of [1, 10, 100]) {
    let visits = 0;
    const a = tree(
      Array.from({ length: size }, (_, i) => ({
        ...connector(String(i), []),
        get scopes() {
          visits++;
          return [];
        },
      })),
    );
    const users = connectorUsers([{ id: "a" }], new Map([["a", a]]));
    expect(users.size).toBe(0);
    expect(visits).toBe(size);
  }
});

test("dc1147db35 and d42ce157ea: disconnect and widening count active grants, including all while loading", () => {
  forAll(
    tuple(array(id, { max: 80 }), array(id, { max: 80 })),
    ([team, granted]) => {
      const agents = team.map((id) => ({ id }));
      const connection = { agents: granted.map((agentId) => ({ agentId })) };
      expect(activeGrantCount(connection, undefined)).toBe(granted.length);
      expect(activeGrantCount(connection, [])).toBe(0);
      expect(activeGrantCount(connection, agents)).toBe(granted.filter((key) => team.includes(key)).length);
      for (const list of [connection.agents, granted])
        expect(agentsUsing(agents, list)).toEqual(agents.filter((a) => granted.includes(a.id)));
    },
    { maxSize: 80 },
  );
});

test("1e69b685af: known external webmail domains get an iCloud hint, Apple and custom domains do not", () => {
  forAll(tuple(id, flag), ([local, upper]) => {
    for (const domain of [
      "gmail.com",
      "hotmail.com",
      "yahoo.com",
      "icloud.com",
      "me.com",
      "mac.com",
      "private.example",
    ]) {
      const address = ` ${local}@${upper ? domain.toUpperCase() : domain} `;
      expect(!!notIcloudMail(address)).toBe(["gmail.com", "hotmail.com", "yahoo.com"].includes(domain));
    }
  });
});

test("a work log matches the literal name before abbreviated names, then the earliest id or label in that snapshot", () => {
  const names = pick(["Café", "Cafe\u0301", "svc", "s-v-c", "月", "月 (Co)", "月 (Co) 2", "---"]);
  const slug = (s: string) =>
    s
      .normalize("NFC")
      .toLowerCase()
      .replace(/[^\p{L}\p{M}\p{N}]+/gu, "");
  forAll(array(tuple(names, names), { max: 40 }), (rows) => {
    const entries = rows.map(([id, label]) => ({ id, label }));
    for (const catalog of [entries, entries.toReversed()])
      for (const app of ["svc", "月 (Co) 2", "Café 2", "---", "月", "missing"]) {
        const bare = app.replace(/ 2$/, "");
        const keys = [app, bare, bare.replace(/ \(Co\)$/, "")].map(slug).filter(Boolean);
        const match = keys.map((k) => catalog.find((d) => slug(d.id) === k || slug(d.label) === k)).find(Boolean);
        expect(appConnector(catalog, app)).toBe(match ?? null);
      }
  });
});

test("grant lists share the directory index while preserving order, repeated directory rows and fresh results", () => {
  for (const size of [0, 1, 16, 32, 63, 64, 127, 128, 129, 1000])
    for (const repeated of [false, true]) {
      const team = Array.from({ length: size }, (_, i) => ({
        id: i === 1 ? "__proto__" : i === 2 ? "constructor" : String(repeated ? i % 17 : i),
        i,
      }));
      const reversed = team.toReversed();
      for (const ids of [
        ["1"],
        [],
        ["missing", "4", "constructor", "4", "__proto__"],
        ["0", "0"],
        ...[7, 8, 9].map((n) =>
          team
            .slice(0, n)
            .reverse()
            .map((a) => a.id),
        ),
        team.map((a) => a.id).reverse(),
      ]) {
        for (const rows of [team, reversed, team]) {
          const ref = rows.filter((a) => ids.includes(a.id));
          const first = agentsUsing(rows, ids);
          expect(first).toEqual(ref);
          first.length = 0;
          const second = agentsUsing(
            rows,
            ids.map((agentId) => ({ agentId })),
          );
          expect(second).toEqual(ref);
          expect(second.every((a, i) => a === ref[i])).toBe(true);
        }
      }
    }
});

test("many sparse account rows read the directory at most twice per snapshot", () => {
  let reads = 0;
  const team = Array.from({ length: 256 }, (_, i) => ({
    get id() {
      reads++;
      return String(i);
    },
    i,
  }));
  for (let i = 0; i < 64; i++) {
    const ids = [String(i + 32), String(i), String(i), "missing"];
    expect(agentsUsing(team, ids).map((a) => a.i)).toEqual([i, i + 32]);
  }
  expect(reads).toBeLessThanOrEqual(2 * team.length);
});
