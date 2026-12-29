import { afterEach, expect, test } from "bun:test";
import { countQueries, schema } from "@dougbot/db";
import { getAgentAccess, orgToolCatalog, setAgentAccess } from "../src/access";
import { grantKey, heldConnections, holdsConnection, toolAccess } from "../src/tools/scopes";
import { addMember, setupEach } from "./fixtures";

const setup = setupEach(afterEach);

// 59a02f4708. The edit form must show the same access the gateway enforces for every computer capability.
test("a wildcard alone never switches on the sandbox, browser or desktop in the access tree", async () => {
  const f = await setup();
  const computer = ["sandbox:run", "browser:use", "desktop:use"];
  for (const all of [true, false]) {
    for (let mask = 0; mask < 8; mask++) {
      const scopes = computer.filter((_, i) => mask & (1 << i)).map((scope) => ({ connectionId: null, scope }));
      await setAgentAccess(f.db, f.owner.id, f.org.id, f.agent.id, {
        all,
        scopes,
        connectors: {},
        tools: { allow: [], deny: [] },
      });
      const tree = await getAgentAccess(f.db, f.owner.id, f.org.id, f.agent.id);
      for (const [i, scope] of computer.entries()) {
        const branch = tree.builtins.find((s) => s.scope === scope);
        if (!branch?.tools.length) throw new Error(scope);
        const expected = mask & (1 << i) ? "granted" : "off";
        expect([scope, branch.state]).toEqual([scope, expected]);
        for (const tool of branch.tools) expect(tool.state).toBe(expected);
      }
    }
  }
});

// 59c6a08e6a, 90f5622f17. Both names of a collision refer to the same decision. Gmail requires its own access.
test("a denial under either name wins even with another tool's grant, direct scopes and wildcards", () => {
  for (const scope of ["github:repo.write", "google-workspace:gmail.read", "google-workspace:gmail.write"])
    for (const connectionId of ["abc", "abc1", "constructor"]) {
      const tool = { name: "service_send_2", sharedName: "service_send", connectionId, scope };
      const grants = [
        "deny:service_send_2",
        "deny:service_send",
        "tool:service_send_2",
        "tool:service_send",
        "connector:*",
        scope,
      ];
      for (let mask = 0; mask < 128; mask++) {
        const keys = new Set(grants.filter((_, i) => mask & (1 << i)).map((s) => grantKey(connectionId, s)));
        keys.add(grantKey(`${connectionId}1`, "deny:service_send"));
        if (mask & 64) keys.add(grantKey(null, "*"));
        const wildcard = scope === "github:repo.write";
        const expected =
          mask & 3
            ? "denied"
            : mask & 12
              ? "granted"
              : wildcard && mask & 16
                ? "inherited"
                : mask & 32
                  ? "granted"
                  : wildcard && mask & 64
                    ? "inherited"
                    : "off";
        expect(toolAccess(keys, tool)).toBe(expected);
      }
    }
});

// d0c078caed, 8acbc77566. A personal account is held only by its explicit positive grants.
test("bulk membership agrees with single lookups across reorders, denials, prefixes and revocations", () => {
  const ids = ["abc", "abc1", "abc12", "constructor", "__proto__"];
  const keys = new Set([grantKey(null, "*"), grantKey(null, "tool:abc"), grantKey("abc", "deny:other")]);
  for (const scope of ["connector:*", "tool:read", "tool:a|deny:part", "deny:x", "github:repo.read"]) {
    for (let mask = 0; mask < 1 << ids.length; mask++) {
      const expected = new Set<string>();
      for (const [i, id] of ids.entries()) {
        const key = grantKey(id, scope);
        if (mask & (1 << i)) {
          keys.add(key);
          if (!scope.startsWith("deny:")) expected.add(id);
        } else keys.delete(key);
      }
      for (const order of [keys, new Set([...keys].reverse())]) {
        expect(heldConnections(order)).toEqual(expected);
        for (const id of ids) expect(holdsConnection(order, id)).toBe(expected.has(id));
      }
    }
    for (const id of ids) keys.delete(grantKey(id, scope));
  }
});

// d0c078caed, 59c6a08e6a, 4ba110f4f9. The tree includes a viewer's active tools, in name order within each scope.
test("a workspace's tool catalog takes at most two reads and never mixes personal or revoked accounts", async () => {
  const f = await setup();
  const { db, org, owner } = f;
  const member = await addMember(db, org.id, "member");
  const accounts = [null, owner.id, member.id];
  const connections = await db
    .insert(schema.connectorConnections)
    .values(
      Array.from({ length: 18 }, (_, i) => ({
        orgId: org.id,
        connector: `custom:${i}`,
        label: `App ${i}`,
        toolPrefix: `app_${i}`,
        authType: "none",
        serverUrl: `https://app.test/${i}`,
        ownerUserId: accounts[i % 3],
        revokedAt: i >= 15 ? new Date() : null,
        createdAt: new Date(1700000000000 + i * 1000),
      })),
    )
    .returning();
  await db.insert(schema.customTools).values(
    connections.flatMap((c, i) =>
      ["read", "write", "approval", null, "off", "read"].map((access, j) => ({
        orgId: org.id,
        connectionId: c.id,
        name: `op_${5 - j}`,
        access: i === 0 ? null : access,
        description: `private ${c.id} ${j}`,
        removedAt: j === 5 ? new Date() : null,
      })),
    ),
  );
  for (const viewer of [undefined, owner.id, member.id]) {
    const { queries, result } = await countQueries(() => orgToolCatalog(db, org.id, { viewer }));
    const active = connections.filter((c) => !c.revokedAt && (viewer !== undefined || !c.ownerUserId));
    expect(result.map((r) => r.connectionId)).toEqual(active.map((c) => c.id));
    for (const row of result) {
      const hidden = row.ownerUserId && row.ownerUserId !== viewer;
      const empty = row.connectionId === connections[0]?.id;
      expect(row.scopes).toHaveLength(hidden ? 0 : empty ? 1 : 2);
      const tools = row.scopes.flatMap((s) => s.tools);
      expect(tools.map((t) => t.description)).toEqual(
        hidden || empty ? [] : [2, 1, 0].map((j) => `private ${row.connectionId} ${j}`),
      );
      if (tools.length) expect(tools.map((t) => t.sensitive)).toEqual([true, false, false]);
    }
    expect(queries).toBe(2);
  }
});

test("validating access uses one active catalog for every scope and rejects stale or mismatched connections", async () => {
  const f = await setup();
  const { db, org, agent, owner } = f;
  const rows = await db
    .insert(schema.connectorConnections)
    .values(
      Array.from({ length: 11 }, (_, i) => ({
        orgId: org.id,
        connector: i === 0 ? "github" : `custom:${i}`,
        label: `App ${i}`,
        toolPrefix: `app_${i}`,
        authType: "none",
        serverUrl: `https://app.test/${i}`,
        revokedAt: i === 10 ? new Date() : null,
      })),
    )
    .returning();
  const save = (scopes: { connectionId: string; scope: string }[]) =>
    setAgentAccess(db, owner.id, org.id, agent.id, {
      all: false,
      scopes,
      connectors: {},
      tools: { allow: [], deny: [] },
    });
  const github = rows[0],
    server = rows[1],
    revoked = rows.at(-1);
  if (!github || !server || !revoked) throw new Error("Missing connection");
  const grants = rows
    .slice(0, 10)
    .map(({ id }, i) => ({ connectionId: id, scope: i ? `custom:${id}:read` : "github:repo.read" }));
  await save(grants.slice(0, 1));
  const one = await countQueries(() => save(grants.slice(0, 1)));
  const many = await countQueries(() => save(grants));
  for (const [id, scope] of [
    [revoked.id, `custom:${revoked.id}:read`],
    [server.id, `custom:${revoked.id}:read`],
    [github.id, "github:unknown"],
    [github.id, "github:repo.read:extra"],
    [github.id, "github:constructor"],
  ] as const) {
    await expect(save([{ connectionId: id, scope }])).rejects.toMatchObject({ name: "ValidationError" });
  }
  expect(many.queries).toBe(one.queries);
});
