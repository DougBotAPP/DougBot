import { afterEach, expect, test } from "bun:test";
import { countQueries, eq, schema } from "@dougbot/db";
import {
  agentScopeNames,
  createFindAgentToolSource,
  enableCaches,
  grantScopes,
  insertMessage,
  loadDelegatorAgentStats,
  type MachineStatus,
  rosterScopeNames,
  setAgentComputerTarget,
} from "../src";
import { agentBrowserStatus } from "../src/browser/status";
import { BROWSER_SCOPE, DESKTOP_SCOPE } from "../src/browser/types";
import { agentDesktopUseStatus } from "../src/desktop/status";
import { computerWaitOf, outageParkedOf, usageWaitOf } from "../src/runs";
import { updateSandboxSettings } from "../src/sandbox";
import { SANDBOX_SCOPE } from "../src/sandbox-scope";
import { addMember, type Fixture, setupEach } from "./fixtures";
import { pairMachine } from "./machine-fixtures";

const setup = setupEach(afterEach);
afterEach(() => enableCaches(false));
async function roster(f: Fixture) {
  const { db, org, owner } = f;
  const { machineId } = await pairMachine(f, owner.id, org.id, { name: "Home" });
  const team = Array.from({ length: 16 }, (_, i) => ({
    orgId: org.id,
    id: crypto.randomUUID(),
    handle: `worker${i}`,
    name: `Worker${i}`,
    model: "test",
    machineId: i === 15 ? null : machineId,
  }));
  await db.insert(schema.agents).values(team);
  await db.insert(schema.agentScopes).values(
    team.flatMap(({ id }, i) =>
      ["drive:read", BROWSER_SCOPE, DESKTOP_SCOPE, ...(i % 2 ? [SANDBOX_SCOPE] : [])].map((scope) => ({
        agentId: id,
        orgId: org.id,
        scope,
      })),
    ),
  );
  return { machineId, ids: team.map((a): string => a.id) };
}

test("4a237d4287 65b91820b5: shared computers agree with each tool across switches, protocols, grants and removal", async () => {
  const f = await setup();
  const { db, org, owner } = f;
  const { machineId, ids } = await roster(f);
  const rows = await agentScopeNames(db, org.id, ids);
  for (const enabled of [true, false]) {
    await updateSandboxSettings(db, owner.id, org.id, { enabled });
    for (let i = 0; i < 16; i++) {
      const state: MachineStatus | null =
        i === 0
          ? null
          : {
              id: machineId,
              orgId: i === 1 ? "elsewhere" : org.id,
              name: "Home",
              online: true,
              kind: "connected",
              pairedByUserId: owner.id,
              execAllowed: true,
              protocol: i === 2 ? 1 : 80,
              os: ["linux", "windows", "darwin"][i % 3] ?? "linux",
              executors: {
                browser: { available: i % 5 !== 0, version: "0.39.1" },
                desktopUse: { available: i % 7 !== 0 },
              },
              access: {
                folders: [],
                tools: { claude: true, codex: true, commands: !!(i & 1), desktop: !!(i & 2), browser: !!(i & 4) },
              },
            };
      let reads = 0;
      const hub = {
        status: async (id: string) => {
          expect(id).toBe(machineId);
          reads++;
          return state;
        },
      };
      const found = await rosterScopeNames(db, hub, org.id, [...ids, ...ids]);
      expect(reads).toBe(1);
      const browser = await agentBrowserStatus(db, hub, org.id, ids[0] ?? "");
      const desktop = await agentDesktopUseStatus(db, hub, org.id, ids[0] ?? "");
      expect(found).toEqual(
        rows.filter(({ agentId, scope }) => {
          if (scope === "drive:read") return true;
          const index = ids.indexOf(agentId);
          if (index === 15) return false;
          if (scope === BROWSER_SCOPE) return browser.available;
          return (
            enabled && state?.orgId === org.id && index % 2 === 1 && (scope === SANDBOX_SCOPE || desktop.available)
          );
        }),
      );
    }
  }
});

test("65b91820b5: SQL is bounded even when the per-agent cache is empty or off", async () => {
  const f = await setup();
  const { ids } = await roster(f);
  for (const cached of [false, true]) {
    enableCaches(cached);
    for (const hub of [{ status: async () => null }, undefined]) {
      for (const size of [ids.length, 1, 0]) {
        const { queries, result } = await countQueries(() => rosterScopeNames(f.db, hub, f.org.id, ids.slice(0, size)));
        expect(result.map((r) => r.scope)).toEqual(Array(size).fill("drive:read"));
        expect(queries).toBeLessThanOrEqual(!size ? 0 : hub && (!cached || size === ids.length) ? 3 : 1);
      }
    }
  }
});

async function finder(f: Fixture, userId: string) {
  const { db, org, agent, general } = f;
  const msg = await insertMessage(db, {
    orgId: org.id,
    channelId: general.id,
    author: { type: "person", userId },
    body: "Find",
  });
  const ctx = {
    db,
    orgId: org.id,
    agentId: agent.id,
    channelId: general.id,
    runId: "",
    triggerMessageId: msg.id,
    threadRootId: msg.id,
  };
  const [tool] = await createFindAgentToolSource().tools(ctx);
  if (!tool) throw new Error("Missing find_agent");
  return async (query: string, machine?: string) => {
    const result = await tool.execute({ query, machine }, ctx);
    return {
      text: result.content,
      handles: (result.data as { agents: { handle: string }[] } | undefined)?.agents.map((a) => a.handle) ?? [],
    };
  };
}

test("01ff7afdbd 1cd3cad8b3: withheld instructions cannot affect matching, rank or text and archived agents never match", async () => {
  const f = await setup();
  const { db, org, owner } = f;
  const viewer = await addMember(db, org.id, "member", "viewer");
  const editor = await addMember(db, org.id, "member", "editor");
  const admin = await addMember(db, org.id, "admin", "manager");
  const rows = Array.from({ length: 15 }, (_, i) => ({
    id: crypto.randomUUID(),
    orgId: org.id,
    name: `Team${i}`,
    handle: `team${i}`,
    role: i % 2 ? "Café" : "Sales",
    model: "test",
    instructions: "quartz",
    ownerUserId: owner.id,
    audienceMode: "owner" as const,
    editorUserIds: [editor.id],
    archivedAt: i === 0 ? new Date() : null,
    createdAt: new Date(1760000000000 + i),
  }));
  await db.insert(schema.agents).values(rows);
  enableCaches();
  for (const user of [owner, viewer, editor, admin]) {
    const find = await finder(f, user.id);
    for (const query of ["", "quartz", "cafe", "sales quartz quartz quartz quartz", "café sales sales"]) {
      const open = user !== viewer;
      const words = query.split(" ").filter(Boolean);
      const expected = rows
        .slice(1)
        .map((a) => ({
          handle: a.handle,
          score: words.reduce(
            (n, w) =>
              n +
              (w === "quartz"
                ? Number(open)
                : w === "sales"
                  ? a.role === "Sales"
                    ? 3
                    : 0
                  : a.role === "Café"
                    ? 3
                    : 0),
            0,
          ),
        }))
        .filter((a) => !query || a.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, 10)
        .map((a) => a.handle);
      const out = await find(query);
      expect(out.handles).toEqual(expected);
      if (!open) expect(out.text).not.toContain("quartz");
    }
  }
  enableCaches(false);
  const find = await finder(f, viewer.id);
  const before = await find("sales quartz");
  await db.update(schema.agents).set({ instructions: "sales quartz" }).where(eq(schema.agents.role, "Café"));
  expect(await find("sales quartz")).toEqual(before);
});

test("a86f9a6458: the channel hint and the results both respect a computer filter", async () => {
  const f = await setup();
  const { db, org, owner, general } = f;
  const { ids } = await roster(f);
  await db
    .insert(schema.channelMembers)
    .values(ids.map((agentId) => ({ orgId: org.id, channelId: general.id, agentId })));
  const find = await finder(f, owner.id);
  for (const prefix of ["H", "ho", "HOME"]) {
    const out = await find("", prefix);
    expect(out.handles).toHaveLength(10);
    expect(out.text).toContain("@worker14");
    expect(out.text).not.toContain("@worker15");
  }
});

test("delegator wait reasons and queue totals agree with loaded runs across all combinations of wait markers", async () => {
  const f = await setup();
  const { db, org, owner, general } = f;
  const { machineId, ids } = await roster(f);
  const msg = await insertMessage(db, {
    orgId: org.id,
    channelId: general.id,
    author: { type: "person", userId: owner.id },
    body: "Wait",
  });
  for (const status of ["waiting_input", "running", "queued", "waiting_approval"] as const) {
    const runs = await db
      .insert(schema.agentRuns)
      .values(
        ids.map((agentId, i) => ({
          agentId,
          orgId: org.id,
          channelId: general.id,
          triggerMessageId: msg.id,
          threadRootId: msg.id,
          trigger: "mention" as const,
          hop: 1,
          status,
          pendingMessageIds: Array(i % 3).fill(msg.id),
          afterMessageIds: Array(i % 5).fill(msg.id),
          waitingMachineId: i & 8 ? machineId : null,
          transcript: {
            outage: i & 4 ? {} : null,
            waitingForBrain: [
              null,
              { code: "usage_pause", source: "budget" },
              { code: "plan_limit" },
              { code: "busy" },
            ][i % 4],
          },
        })),
      )
      .returning();
    const stats = await loadDelegatorAgentStats(db, org.id, [...ids, ...ids]);
    for (const r of runs) {
      const reason = computerWaitOf(r)
        ? "computer"
        : (usageWaitOf(r) ??
          (outageParkedOf(r)
            ? "outage"
            : status === "waiting_input"
              ? "input"
              : status === "waiting_approval"
                ? "approval"
                : null));
      expect(stats.get(r.agentId)).toMatchObject({
        waitingFor: reason ? [reason] : [],
        queuedMessages: r.pendingMessageIds.length + r.afterMessageIds.length + Number(status === "queued"),
        status: status === "running" ? "working" : status === "queued" ? "queued" : "ready",
      });
    }
    await db.delete(schema.agentRuns).where(eq(schema.agentRuns.orgId, org.id));
  }
});

test("2b5c3316ea: grants name the workspace connector and omit every personal connection with or without a hub", async () => {
  const f = await setup();
  const { db, org, agent, owner } = f;
  const connections = await db
    .insert(schema.connectorConnections)
    .values(
      ["sentry", "github", "linear", "slack"].map((connector, i) => ({
        orgId: org.id,
        connector,
        label: connector,
        toolPrefix: connector,
        serverUrl: `https://${connector}.example.com`,
        authType: "none" as const,
        ownerUserId: i % 2 ? owner.id : null,
      })),
    )
    .returning();
  const suffixes = ["*", "read", "write"];
  await db.insert(schema.agentScopes).values(
    connections.flatMap((c) =>
      suffixes.map((suffix) => ({
        orgId: org.id,
        agentId: agent.id,
        connectionId: c.id,
        scope: `connector:${suffix}`,
      })),
    ),
  );
  for (const hub of [undefined, { status: async () => null }]) {
    const rows = await rosterScopeNames(db, hub, org.id, [agent.id]);
    const scopes = rows.map((r) => r.scope);
    for (const c of connections)
      for (const suffix of suffixes) {
        expect(scopes.includes(`${c.connector}:${suffix}`)).toBe(!c.ownerUserId);
        expect(scopes).not.toContain(`connector:${suffix}`);
      }
  }
});

test("4a237d4287: only the right hand falls back to the workspace computer", async () => {
  const f = await setup({ rightHand: true });
  const { db, org, owner, agent } = f;
  const { machineId } = await pairMachine(f, owner.id, org.id, { name: "Workspace" });
  await db.update(schema.machines).set({ kind: "managed" }).where(eq(schema.machines.id, machineId));
  const team = await db.select().from(schema.agents).where(eq(schema.agents.orgId, org.id));
  const builtin = team.find((a) => a.builtin);
  if (!builtin) throw new Error("Missing right hand");
  const ids = [agent.id, builtin.id];
  await db.update(schema.agents).set({ machineId: null }).where(eq(schema.agents.orgId, org.id));
  await db
    .insert(schema.agentScopes)
    .values(ids.map((agentId) => ({ orgId: org.id, agentId, scope: SANDBOX_SCOPE })))
    .onConflictDoNothing();
  const hub = {
    status: async (id: string) => ({
      id,
      orgId: org.id,
      os: "linux",
      name: "Workspace",
      online: true,
      execAllowed: true,
      protocol: 1,
      executors: {},
    }),
  };
  for (const removed of [false, true]) {
    if (removed)
      await db.update(schema.machines).set({ deletedAt: new Date() }).where(eq(schema.machines.id, machineId));
    const rows = await rosterScopeNames(db, hub, org.id, ids);
    expect(rows.filter((r) => r.scope === SANDBOX_SCOPE).map((r) => r.agentId)).toEqual(removed ? [] : [builtin.id]);
  }
});

test("65b91820b5: a cached roster respects machine changes, transaction-local sandbox switches and rollback", async () => {
  const f = await setup();
  const { db, org, owner } = f;
  const { ids } = await roster(f);
  const hub = {
    status: async (id: string) => ({
      id,
      orgId: org.id,
      os: "linux",
      name: "Workspace",
      online: true,
      execAllowed: true,
      protocol: 1,
      executors: {},
    }),
  };
  const code = async (connection: typeof db) =>
    new Set(
      (await rosterScopeNames(connection, hub, org.id, ids))
        .filter((r) => r.scope === SANDBOX_SCOPE)
        .map((r) => r.agentId),
    );
  enableCaches();
  const expected = new Set(ids.filter((_, i) => i % 2 === 1 && i !== 15));
  expect(await code(db)).toEqual(expected);
  for (const id of [...expected].slice(0, 3)) {
    await setAgentComputerTarget(f, owner.id, org.id, id, null);
    expected.delete(id);
    expect(await code(db)).toEqual(expected);
  }
  const rollback = new Error("roll back fixture");
  await expect(
    db.transaction(async (tx) => {
      await tx
        .insert(schema.orgSandboxSettings)
        .values({ orgId: org.id, enabled: false })
        .onConflictDoUpdate({ target: schema.orgSandboxSettings.orgId, set: { enabled: false } });
      expect(await code(tx)).toEqual(new Set());
      throw rollback;
    }),
  ).rejects.toThrow("roll back fixture");
  expect(await code(db)).toEqual(expected);
});

test("65b91820b5 cached, uncached and partially cached rosters agree for repeated agent IDs", async () => {
  const f = await setup();
  const { db, org } = f;
  const { ids } = await roster(f);
  const once = await agentScopeNames(db, org.id, ids);
  const order = (rows: typeof once) => rows.map(({ agentId, scope }) => `${agentId}:${scope}`).sort();
  for (const n of [0, 1, 8, 16]) {
    enableCaches(false);
    enableCaches(true);
    await agentScopeNames(db, org.id, ids.slice(0, n));
    const repeated = [...ids, ...ids.map((id) => id.toUpperCase()), ...ids];
    for (let i = 0; i < 2; i++) {
      const rows = await agentScopeNames(db, org.id, repeated);
      expect(order(rows)).toEqual(order(once));
      const names = await rosterScopeNames(db, undefined, org.id, repeated);
      expect(names).toHaveLength(ids.length);
    }
  }
});

test("65b91820b5 scope updates invalidate both spellings of a UUID", async () => {
  const { db, org, agent } = await setup();
  enableCaches();
  const names = async () => (await agentScopeNames(db, org.id, [agent.id])).map((row) => row.scope);
  for (const scope of ["test:first", "test:second"]) {
    expect(await names()).not.toContain(scope);
    await grantScopes(db, org.id.toUpperCase(), agent.id.toUpperCase(), [{ scope, connectionId: null }]);
    expect(await names()).toContain(scope);
  }
});

test("delegator wait markers follow each active run without multiplying messages or database calls", async () => {
  const f = await setup();
  const { db, org, owner, general } = f;
  const { ids } = await roster(f);
  const runs = await db
    .insert(schema.agentRuns)
    .values(
      ids.map((agentId, i) => ({
        orgId: org.id,
        agentId,
        channelId: general.id,
        threadRootId: crypto.randomUUID(),
        triggerMessageId: crypto.randomUUID(),
        trigger: "mention" as const,
        hop: 1,
        status: i & 8 ? ("waiting_input" as const) : ("running" as const),
        pendingMessageIds: [crypto.randomUUID()],
      })),
    )
    .returning();
  const cards = runs.flatMap((run, i) =>
    [0, 1].map((n) => ({
      orgId: org.id,
      runId: run.id,
      agentId: run.agentId,
      channelId: general.id,
      toolUseId: String(n),
      expiresAt: new Date(Date.now() + 3600000),
      i,
    })),
  );
  await db
    .insert(schema.agentQuestions)
    .values(
      cards.map(({ i, ...c }) => ({ ...c, text: "?", status: i & 1 ? ("open" as const) : ("answered" as const) })),
    );
  await db.insert(schema.secretRequests).values(
    cards.map(({ i, ...c }) => ({
      ...c,
      requestedForUserId: owner.id,
      name: "TEST",
      purpose: "fixture",
      targetKind: "env" as const,
      publicKey: "fixture",
      status: i & 2 ? ("pending" as const) : ("canceled" as const),
      createdAt: new Date(Date.now() - (i & 4 ? 3600000 : 0)),
    })),
  );
  for (const size of [1, 8, 16]) {
    const { queries, result } = await countQueries(() => loadDelegatorAgentStats(db, org.id, ids.slice(0, size)));
    expect(queries).toBeLessThanOrEqual(3);
    for (const [i, r] of runs.slice(0, size).entries()) {
      const secret = (i & 6) === 2;
      const input = !!(i & 1) || (!!(i & 8) && !secret);
      expect(result.get(r.agentId)).toMatchObject({
        queuedMessages: 1,
        waitingFor: [...(secret ? ["secret"] : []), ...(input ? ["input"] : [])],
      });
    }
  }
});
