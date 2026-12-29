import { afterEach, expect, test } from "bun:test";
import { countQueries, eq, schema } from "@dougbot/db";
import {
  appsCatalog,
  catalogConnector,
  composioAction,
  composioToolkitUrl,
  composioToolName,
  connectorKeyOf,
  connectorListing,
  connectsViaComposio,
  countComposio,
  findApps,
  MCP_PRESETS,
  mcpPreset,
  operatorAnalytics,
  operatorConnectorAnalytics,
  presetForServer,
  type ServerCatalog,
  serverUrlShown,
} from "../src";
import { missingConnectors } from "../src/connectors/listing";
import { CONNECTOR_NAMES, connectorSlug } from "../src/connectors/sites";
import { connectorFirst } from "../src/tools/connector-first";
import { addMember, setupEach } from "./fixtures";
import { runContext } from "./mail-fixtures";

const setup = setupEach(afterEach);

// b7bbfa3191, 24cafde28d. A known host doesn't make an address public. A preset's query is part of its identity.
test("only catalog addresses keep their paths, and host-level usage falls back to the first preset", () => {
  const hosts = new Map<string, string>();
  for (const p of MCP_PRESETS) {
    const u = new URL(p.serverUrl);
    if (!hosts.has(u.hostname)) hosts.set(u.hostname, p.id);
    expect(mcpPreset(p.id)).toBe(p);
    expect(presetForServer(p.serverUrl)).toBe(p);
    expect(serverUrlShown(p.serverUrl)).toBe(p.serverUrl);
    for (const marker of ["not-public", "private/path", "key=value"]) {
      const path = new URL(`/${marker}`, u);
      const query = new URL(u);
      query.searchParams.set("private", marker);
      for (const url of [path, query]) {
        expect(presetForServer(url.href)).toBeNull();
        expect(serverUrlShown(url.href)).toBe(u.origin);
        expect(connectorKeyOf({ connector: "custom:c", serverUrl: url.href })).toBe(hosts.get(u.hostname) ?? "");
      }
    }
  }
  const readOnly = mcpPreset("supabase-readonly");
  expect(readOnly?.readTools).toEqual(["execute_sql"]);
  expect(new URL(readOnly?.serverUrl ?? "").searchParams.get("read_only")).toBe("true");
});

test("showing a public preset cannot echo a private fragment or discarded path from the supplied URL", () => {
  for (const p of MCP_PRESETS) {
    const u = new URL(p.serverUrl);
    for (const url of [`${p.serverUrl}#private-marker`, `${u.origin}/private-marker/..${u.pathname}${u.search}`]) {
      expect(presetForServer(url)).toBe(p);
      expect(serverUrlShown(url)).toBe(p.serverUrl);
    }
  }
  for (const url of ["", "invalid private-marker", "https://", "data:text/plain,private-marker"])
    expect(serverUrlShown(url)).toBe("");
});

// 56db8b6741, 35a2d48610. No key is offered to a sign-in-only service in any installation.
test("auth choices follow the selected service, including managed alternatives and cloud-only limits", () => {
  for (const cloud of [true, false])
    for (const managed of [true, false])
      for (const oauth of [true, false]) {
        const catalog: ServerCatalog = {
          cloud,
          composio: managed ? ({} as NonNullable<ServerCatalog["composio"]>) : null,
          oauthApps: oauth ? { linear: {}, sentry: {}, "google-workspace": {} } : {},
        };
        const entries = connectorListing(catalog);
        expect(new Set(entries.map((e) => e.id)).size).toBe(entries.length);
        const names = new Set([
          ...Object.values(CONNECTOR_NAMES).flat(),
          ...entries.flatMap((e) => [e.id, e.label, ...(mcpPreset(e.id)?.aliases ?? [])]),
        ]);
        for (const name of names) {
          const key = connectorSlug(name);
          const hit =
            entries.find((e) => connectorSlug(e.id) === key) ??
            entries.find((e) => connectorSlug(e.label) === key) ??
            entries.find((e) => mcpPreset(e.id)?.aliases?.some((a) => connectorSlug(a) === key)) ??
            entries.find((e) => CONNECTOR_NAMES[e.id]?.some((n) => connectorSlug(n) === key));
          expect(catalogConnector(name, catalog), name).toEqual(
            hit ? { id: hit.id, label: hit.label, available: hit.available, soon: hit.soon } : null,
          );
          if (hit) expect(connectsViaComposio(hit.id, catalog)).toBe(hit.via === "composio");
        }
        for (const p of MCP_PRESETS) {
          const e = entries.find((x) => x.id === p.id);
          expect(e).toBeDefined();
          if (e?.kind !== "remote_mcp") continue;
          const only =
            e.via === "composio" ||
            ["elevenlabs", "frameio"].includes(p.id) ||
            (cloud && ["intercom", "intercom-eu"].includes(p.id));
          expect(e.auth, p.id).toEqual(only ? ["oauth"] : ["oauth", "api_key"]);
          expect(presetForServer(e.serverUrl)).toBe(p);
        }
      }
});

test("each toolkit and its account carry the same usage key across casing and trailing slashes", () => {
  for (const p of MCP_PRESETS) {
    if (!p.composio) continue;
    for (const action of p.composio.actions) {
      expect(composioAction(p.composio, composioToolName(p.composio, action))).toBe(action);
    }
    for (const toolkit of [p.composio.toolkit, p.composio.toolkit.toUpperCase()]) {
      expect(connectorKeyOf({ toolkit })).toBe(p.id);
      for (const suffix of ["", "/"]) {
        const serverUrl = composioToolkitUrl(toolkit) + suffix;
        expect(presetForServer(serverUrl)).toBe(p);
        expect(connectorKeyOf({ connector: "custom:c", serverUrl })).toBe(p.id);
      }
    }
  }
});

test("a toolkit without a preset never inherits the first service on the shared host", () => {
  for (const [toolkit, expected] of [
    ["FUTURE_TOOLKIT", "future_toolkit"],
    ["metaads", "meta-ads"],
    ["constructor", "constructor"],
    ["x".repeat(100), "x".repeat(100)],
    ["x".repeat(101), "other"],
    ["_invalid", "other"],
  ] as const) {
    expect(connectorKeyOf({ toolkit })).toBe(expected);
    expect(connectorKeyOf({ connector: "custom:c", serverUrl: composioToolkitUrl(toolkit) })).toBe(expected);
  }
});

test("toolkit names are unique and new execution rows store the stable account id", async () => {
  const f = await setup();
  const expected = new Set<string>();
  const slugs = new Set<string>();
  for (const { id, composio } of MCP_PRESETS) {
    expect(connectorKeyOf({ toolkit: id })).toBe(id);
    if (!composio) continue;
    const toolkit = composio.toolkit;
    expect(slugs.has(toolkit)).toBeFalse();
    slugs.add(toolkit);
    expected.add(id);
    await countComposio(f.db, { orgId: f.org.id, toolkit: toolkit.toUpperCase(), action: "READ", executions: 1 });
  }
  const rows = await f.db.select().from(schema.composioUsageDays);
  expect(rows).toHaveLength(expected.size);
  expect(new Set(rows.map((r) => r.toolkit))).toEqual(expected);
  for (const row of rows) expect(row.executions).toBe(1);
});

// d0c078caed, 800008ca6c. Each service reflects just the caller's active or expired accounts.
test("workspace catalog reads the accounts once and distinguishes visible, expired and revoked connections", async () => {
  const f = await setup();
  const { db, org, owner } = f;
  const member = await addMember(db, org.id, "member");
  const people = [owner.id, member.id, null];
  const services = MCP_PRESETS.slice(0, 9);
  await db.insert(schema.connectorConnections).values(
    services.map((p, i) => ({
      orgId: org.id,
      connector: `custom:${i}`,
      toolPrefix: `p${i}`,
      serverUrl: p.serverUrl,
      authType: "none",
      label: "private-marker",
      ownerUserId: people[i % 3],
      status: i < 3 ? "active" : "needs_reconnect",
      revokedAt: i >= 6 ? new Date() : null,
    })),
  );
  for (const person of people) {
    const { queries, result } = await countQueries(() => appsCatalog(db, org.id, { oauthApps: {} }, person));
    expect(JSON.stringify(result)).not.toContain("private-marker");
    for (const [i, p] of services.entries()) {
      const visible = i < 6 && (!people[i % 3] || people[i % 3] === person);
      const state = result.find((a) => a.id === p.id)?.state;
      expect(state).toBe(
        visible ? (i < 3 ? "connected" : "needs_reconnect") : p.composio ? "unavailable" : "not_connected",
      );
    }
    expect(queries).toBeLessThanOrEqual(3);
  }
});

test("the app search and the connection card agree on aliases with accents and punctuation", async () => {
  const f = await setup();
  const apps = await appsCatalog(f.db, f.org.id, { oauthApps: {} }, null);
  for (const app of apps) app.can.push("private-marker");
  expect(JSON.stringify(await appsCatalog(f.db, f.org.id, { oauthApps: {} }, null))).not.toContain("private-marker");
  for (const p of MCP_PRESETS)
    for (const alias of p.aliases ?? []) {
      for (const name of [
        alias,
        alias.normalize("NFD"),
        alias.normalize("NFD").replace(/\p{M}/gu, "").toUpperCase().replaceAll(" ", "-"),
      ]) {
        expect(catalogConnector(name)?.id).toBe(p.id);
        expect(findApps(apps, name).map((a) => a.id)).toEqual([p.id]);
      }
    }
});

// ADR 0103. A reader must combine historical slug rows with the same account's new calls before counting workspaces.
test("both analytics reads combine old and current toolkit names, counting an overlapping workspace and agent once", async () => {
  const f = await setup();
  const { db, org, agent } = f;
  const day = "2026-10-10";
  const range = { from: day, to: day };
  const aliases = MCP_PRESETS.flatMap(({ id, composio }) =>
    composio && id !== composio.toolkit ? [{ id, toolkit: composio.toolkit }] : [],
  );
  expect(aliases.length).toBeGreaterThan(0);
  for (const p of aliases) {
    const toolkit = p.toolkit;
    await db.insert(schema.connectorConnections).values({
      orgId: org.id,
      connector: `custom:${p.id}`,
      toolPrefix: `p_${toolkit}`,
      label: "account",
      authType: "oauth",
      serverUrl: composioToolkitUrl(toolkit),
    });
    for (const [i, key] of [toolkit, p.id].entries()) {
      await db.insert(schema.connectorUsageDays).values({
        day,
        connector: key,
        via: "composio",
        orgId: org.id,
        agentId: agent.id,
        tool: "read",
        calls: i + 1,
      });
      await db
        .insert(schema.composioUsageDays)
        .values({ day, toolkit: key, orgId: org.id, action: "FETCH", executions: i + 2, failures: i, events: i });
    }
  }
  const totals = await operatorAnalytics(db, range);
  for (const p of aliases) {
    const names = [p.id, p.toolkit];
    const rows = totals.connectors.filter((r) => names.includes(r.connector));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      connector: p.id,
      via: "composio",
      accounts: 1,
      workspaces: 1,
      agents: 1,
      calls: 3,
      executions: 5,
      executionFailures: 1,
      events: 1,
    });
    for (const key of names) {
      const detail = await operatorConnectorAnalytics(db, key, range);
      expect(detail.days).toHaveLength(1);
      expect(detail.days[0]).toMatchObject({ day, calls: 3, executions: 5, events: 1 });
      expect(detail.orgs).toHaveLength(1);
      expect(detail.orgs[0]).toMatchObject({ accounts: 1, calls: 3, agents: 1, executions: 5, events: 1 });
      expect(detail.tools[0]).toMatchObject({ calls: 3, workspaces: 1 });
      expect(detail.actions[0]).toMatchObject({ executions: 5, workspaces: 1 });
    }
  }
});

// 714dbf07f0. A service found by its other name still uses its own icon and connection.
test("catalog search honors alternate service names while an exact mailbox and Drive keep priority", async () => {
  const f = await setup();
  for (const enabled of [false, true]) {
    const catalog = { oauthApps: enabled ? { "google-workspace": {} } : {} };
    const apps = await appsCatalog(f.db, f.org.id, catalog, null);
    expect(findApps(apps, "gmail").map((a) => a.id)).toEqual(["gmail"]);
    expect(findApps(apps, "Google Drive").map((a) => a.id)).toEqual(["drive"]);
    expect(connectorListing(catalog).find((e) => e.id === "elevenlabs")?.iconUrl).toEndWith("/elevenlabs.svg");
    for (const name of Object.values(CONNECTOR_NAMES).flat()) {
      if (name === "gmail") continue;
      const match = catalogConnector(name, catalog);
      if (match)
        expect(
          findApps(apps, name).map((a) => a.id),
          name,
        ).toEqual([match.id]);
    }
  }
});

// 7d752d644a. An agent uses the workspace's WhatsApp numbers without a managed connector.
test("own numbers never advertise Composio capabilities or depend on the relay", async () => {
  const f = await setup();
  const id = crypto.randomUUID();
  await f.db.insert(schema.whatsappAccounts).values({
    orgId: f.org.id,
    id,
    createdBy: f.owner.id,
    people: [f.owner.id],
    label: "Sales",
    agentId: f.agent.id,
    status: "connected",
    instanceId: id,
    tokenCiphertext: "",
    wrappedDataKey: "",
    kekId: "",
    hookHash: id,
  });
  for (const person of [null, f.owner.id])
    for (const composio of [null, {} as NonNullable<ServerCatalog["composio"]>]) {
      const apps = await appsCatalog(f.db, f.org.id, { oauthApps: {}, composio }, person);
      expect(apps.find((a) => a.id === "whatsapp")).toMatchObject({
        state: "connected",
        viaComposio: false,
        can: [],
      });
    }
});

// 3a4467a3d4, 756b2fea81. An expired mailbox needs reconnection. A working one
// takes priority when the agent has its tools or can be given them.
test("agent mailbox advice follows grants and account status, even with stale tool ids", async () => {
  const f = await setup();
  for (const [label, provider] of [
    ["Gmail", "gmail"],
    ["Outlook", "outlook"],
    ["iCloud", "imap"],
  ] as const) {
    const orgId = f.org.id;
    const accounts = ["needs_reconnect", "pending", "revoked", "active"].map((status) => ({
      orgId,
      provider,
      via: provider === "imap" ? "imap" : "composio",
      preset: provider === "imap" ? "icloud" : null,
      id: crypto.randomUUID(),
      label: "private-marker",
      address: `private-marker-${provider}-${status}@example.com`,
      status: status === "revoked" ? "active" : status,
      revokedAt: status === "revoked" ? new Date() : null,
    }));
    await f.db.insert(schema.mailAccounts).values(accounts.slice(0, 3));
    const stale = accounts.slice(0, 3).map((a) => ({ connectionId: a.id }));
    const active = accounts.at(-1);
    if (!active) throw new Error("Missing mailbox fixture");
    const working = { connectionId: active.id };
    for (const connected of [false, true]) {
      if (connected) await f.db.insert(schema.mailAccounts).values(active);
      for (const grant of ["hidden", "listed", "usable"]) {
        const listed = grant === "hidden" ? stale : [working, ...stale];
        const usable = grant === "usable" ? listed : stale;
        const missing = await missingConnectors(f.db, orgId, { oauthApps: {} }, { usable, listed });
        expect(JSON.stringify(missing)).not.toContain("private-marker");
        for (const name of [label, "Email"]) {
          const row = missing.find((m) => m.label === name);
          const state =
            connected && grant !== "hidden" ? (grant === "usable" ? undefined : "not_given") : "needs_reconnect";
          expect(row?.state).toBe(state);
          if (row) expect(row.connectionIds).toEqual(connected ? [active.id] : []);
        }
      }
    }
    await f.db.delete(schema.mailAccounts).where(eq(schema.mailAccounts.orgId, orgId));
  }
});

// 7d832f9afb. A request for a service the installation can connect should explain
// how to sign in, without intercepting application configuration or one-time codes.
test("service sign-in suggestions cover brand names and sign-in sites, leaving unrelated requests alone", async () => {
  const f = await setup();
  const ctx = await runContext(f);
  const check = (input: Record<string, unknown>) =>
    connectorFirst(ctx, { oauthApps: {} }, input, "", { usable: [], all: [] });
  for (const brand of ["GitHub", "Linear", "Sentry"] as const) {
    const variable = brand.toUpperCase();
    for (const suffix of ["TOKEN", "API_KEY", "PASSWORD", "PERSONAL_ACCESS_TOKEN"]) {
      const name = `${variable}_${suffix}`;
      expect((await check({ name })) ?? "").toStartWith(brand);
      expect(await check({ name, target: "file" })).toBeNull();
      expect(await check({ name, code: { digits: 6 } })).toBeNull();
      for (const kind of ["CLIENT", "WEBHOOK", "SIGNING", "PUBLIC"])
        expect(await check({ name: `${variable}_${kind}_${suffix}` })).toBeNull();
    }
    expect((await check({ name: "API_KEY", purpose: `Work with ${brand}` })) ?? "").toStartWith(brand);
    expect(await check({ name: "PROJECT_TOKEN", purpose: brand })).toBeNull();
    const host = { GitHub: "github.com", Linear: "linear.app", Sentry: "sentry.io" }[brand];
    for (const sub of ["", "www.", "login.", "accounts.", "auth.", "shop."]) {
      const hint = await check({ name: "ACCOUNT_LOGIN", site: `https://${sub}${host}/sign-in` });
      if (sub === "shop.") expect(hint).toBeNull();
      else expect(hint ?? "").toStartWith(brand);
    }
  }
});
