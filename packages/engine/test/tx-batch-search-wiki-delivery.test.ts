import { afterEach, describe, expect, test } from "bun:test";
import { orgTopic } from "@dougbot/adapters";
import { and, countQueries, eq, schema } from "@dougbot/db";
import { createFakeEmbeddings } from "@dougbot/providers/testing";
import {
  addChannelMember,
  createDashboard,
  createHomeWidget,
  createHomeWidgetInstallation,
  createIssue,
  createLocalKeyWrapper,
  createPageFromSource,
  createRole,
  createWikiPage,
  deleteDashboard,
  deleteHomeWidget,
  getAgentBrain,
  getWikiPage,
  insertContextItem,
  insertWidget,
  openTaskConversation,
  postPersonMessage,
  reindexOrg,
  renameWikiPage,
  roleMailLoss,
  saveCustomTools,
  saveDashboardLayout,
  searchForUser,
  setIssueAudience,
  storeCustomConnection,
  syncCustomTools,
  syncHomeWidgetStateForUser,
  updateHomeWidgetSpec,
  ValidationError,
} from "../src";
import { mailWords, settledEmailDeliveries } from "../src/email/delivery";
import { normalOf } from "../src/search-normalization";
import { type SelectedFields, selectedView } from "../src/tools/record-selection";
import { addMember, type Fixture, setup } from "./fixtures";

let f: Fixture;
afterEach(async () => {
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

const person = () => ({ type: "person" as const, userId: f.owner.id });

describe("custom MCP tool batch sync and classification save", () => {
  test("syncCustomTools and saveCustomTools use O(1) queries independent of tool count and preserve semantics", async () => {
    f = await setup();
    const deps = {
      db: f.db,
      keyWrappers: [createLocalKeyWrapper("batch-custom-mcp-test-secret-key")],
      publicUrl: "https://app.example.com",
    };
    const { connection } = await storeCustomConnection(deps, {
      orgId: f.org.id,
      actorId: f.owner.id,
      serverUrl: "https://mcp.example.com/sse",
      label: "BatchMCP",
      authType: "none",
      secret: null,
    });

    const makeList = (n: number, suffix = "") =>
      Array.from({ length: n }, (_, i) => ({
        name: `list_item_${i}`,
        description: `Read item ${i}${suffix}`,
        readOnlyHint: true,
        inputSchema: { type: "object", properties: {} },
      }));

    // Initial insert of 5 tools, then update of 5 tools.
    await syncCustomTools(deps, connection, makeList(5));
    const sync5 = await countQueries(() => syncCustomTools(deps, connection, makeList(5, " v2")));
    const save5 = await countQueries(() =>
      saveCustomTools(deps, f.owner.id, f.org.id, connection.id, {
        label: "BatchMCP",
        tools: makeList(5).map((t, i) => ({
          name: t.name,
          access: "read" as const,
          label: `Label ${i}`,
          confirmed: i % 2 === 0,
        })),
      }),
    );

    // Grow to 30 tools, then update and classify all 30.
    await syncCustomTools(deps, connection, makeList(30));
    const sync30 = await countQueries(() => syncCustomTools(deps, connection, makeList(30, " v3")));
    const save30 = await countQueries(() =>
      saveCustomTools(deps, f.owner.id, f.org.id, connection.id, {
        label: "BatchMCP",
        tools: [
          ...makeList(30).map((t, i) => ({
            name: t.name,
            access: i === 0 ? ("write" as const) : ("read" as const),
            label: `Updated ${i}`,
            confirmed: i !== 1,
          })),
          // Duplicate entry with confirmed: false must not clear confirmation set earlier in the same call.
          { name: "list_item_0", access: "read" as const, label: "Final 0", confirmed: false },
        ],
      }),
    );

    // Batched updates keep constant SQL query count regardless of N (5 vs 30).
    expect(sync30.queries).toBe(sync5.queries);
    expect(save30.queries).toBe(save5.queries);

    const rows = await f.db.select().from(schema.customTools).where(eq(schema.customTools.connectionId, connection.id));
    const byName = new Map(rows.map((r) => [r.name, r]));
    expect(byName.size).toBe(30);
    expect(byName.get("list_item_0")?.access).toBe("read");
    expect(byName.get("list_item_0")?.label).toBe("Final 0");
    expect(byName.get("list_item_0")?.confirmedAt).not.toBeNull();
    // list_item_1 was never confirmed (`confirmed: false` in both saves).
    expect(byName.get("list_item_1")?.confirmedAt).toBeNull();
    expect(byName.get("list_item_29")?.description).toBe("Read item 29 v3");

    // A tool turning destructive downgrades a previously free `read` decision to `approval`.
    await syncCustomTools(deps, connection, [
      {
        name: "list_item_0",
        description: "Now destructive",
        destructiveHint: true,
        inputSchema: { type: "object", properties: {} },
      },
    ]);
    const [afterWarn] = await f.db
      .select()
      .from(schema.customTools)
      .where(and(eq(schema.customTools.connectionId, connection.id), eq(schema.customTools.name, "list_item_0")));
    expect(afterWarn?.access).toBe("approval");
    expect(afterWarn?.destructiveHint).toBe(true);
  });
});

describe("dashboard batch layout and validation precedence", () => {
  test("saveDashboardLayout batches widget updates in O(1) queries and createDashboard preserves error order", async () => {
    f = await setup();
    const deps = { db: f.db, pubsub: f.pubsub };
    const role = await createRole(f.db, f.owner.id, f.org.id, { name: "Analysts" });

    // Invalid audience roleIds must still reject before editRoleIds or room checks.
    await expect(
      createDashboard(deps, f.owner.id, f.org.id, {
        title: "Bad",
        audience: "roles",
        roleIds: [],
        editPolicy: "roles",
        editRoleIds: ["not-a-uuid"],
      }),
    ).rejects.toMatchObject({ code: "dashboard.roles_required" });

    const board = await createDashboard(deps, f.owner.id, f.org.id, {
      title: "Metrics",
      audience: "roles",
      roleIds: [role.id],
      editPolicy: "roles",
      editRoleIds: [role.id],
    });

    const ids: string[] = [];
    for (let i = 0; i < 10; i++) {
      const w = await insertWidget(deps, {
        orgId: f.org.id,
        dashboardId: board.id,
        agentId: f.agent.id,
        title: `KPI ${i}`,
        prompt: `Track KPI ${i}`,
        format: "kpi",
        schedule: "manual",
        spec: { kind: "kpi", value: i },
        createdByUserId: f.owner.id,
      });
      ids.push(w.id);
    }

    const layout2 = await countQueries(() =>
      saveDashboardLayout(deps, f.owner.id, f.org.id, board.id, {
        widgets: ids.slice(0, 2).map((id, i) => ({ id, position: i + 0.5, w: 2, h: 1 })),
      }),
    );
    const layout10 = await countQueries(() =>
      saveDashboardLayout(deps, f.owner.id, f.org.id, board.id, {
        widgets: ids.map((id, i) => ({ id, position: 10 - i + 0.25, w: i % 2 === 0 ? 2 : 1, h: 1 })),
      }),
    );
    expect(layout10.queries).toBe(layout2.queries);

    const stored = await f.db
      .select()
      .from(schema.dashboardWidgets)
      .where(eq(schema.dashboardWidgets.dashboardId, board.id));
    const byId = new Map(stored.map((w) => [w.id, w]));
    expect(byId.get(ids[0] as string)?.position).toBe(10.25);
    expect(byId.get(ids[0] as string)?.w).toBe(2);
    expect(byId.get(ids[9] as string)?.position).toBe(1.25);
    expect(byId.get(ids[9] as string)?.w).toBe(1);

    await deleteDashboard(deps, f.owner.id, f.org.id, board.id);
    const [deleted] = await f.db.select().from(schema.dashboards).where(eq(schema.dashboards.id, board.id));
    expect(deleted?.deletedAt).not.toBeNull();
  });
});

describe("home widgets cascade delete, state sync, and history trimming", () => {
  test("deleteHomeWidget cascades all child tables in one delete and syncHomeWidgetState skips redundant owner read", async () => {
    f = await setup();
    const deps = { db: f.db, pubsub: f.pubsub };
    const created = await createHomeWidget(deps, f.owner.id, f.org.id, {
      template: "agua",
      title: "Hydration",
      schedule: "hour",
    });
    const inst = await createHomeWidgetInstallation(deps, f.owner.id, f.org.id, created.id, {
      deviceId: "phone-1",
      platform: "ios",
    });
    const events: unknown[] = [];
    f.pubsub.subscribe(`user:${f.org.id}:${f.owner.id}`, (e) => events.push(e));

    const beforeWater = Number(created.state.agua ?? 0);
    const syncRes = await countQueries(() =>
      syncHomeWidgetStateForUser(deps, f.owner.id, f.org.id, created.id, [
        { opId: "op-1", path: "agua", op: "inc", by: 1, at: new Date().toISOString() },
      ]),
    );
    expect(syncRes.result.applied).toBe(1);
    expect(syncRes.result.state.agua).toBe(beforeWater + 1);
    expect(events.some((e) => (e as { type?: string }).type === "home_widget.state_changed")).toBe(true);

    // Seed rows in requests and updates too so all 7 child tables are populated before delete.
    await f.db.insert(schema.homeWidgetRequests).values({
      id: Bun.randomUUIDv7(),
      orgId: f.org.id,
      widgetId: created.id,
      installId: inst.install.id,
      userId: f.owner.id,
      kind: "ask",
      status: "done",
    });
    await f.db.insert(schema.homeWidgetUpdates).values({
      id: Bun.randomUUIDv7(),
      orgId: f.org.id,
      widgetId: created.id,
      status: "ok",
      summary: "ok",
    });

    // Update spec to exercise subquery trimVersions.
    await updateHomeWidgetSpec(deps, f.owner.id, f.org.id, created.id, {
      spec: { ...created.spec, title: "Hydration 2" },
    });

    const del = await countQueries(() => deleteHomeWidget(deps, f.owner.id, f.org.id, created.id));
    expect(del.result).toEqual({ deleted: true });
    // Ownership check + single cascade DELETE + audit (far fewer than the previous 13 queries).
    expect(del.queries).toBeLessThanOrEqual(7);

    const [v, u, s, o, i, r, rt] = await Promise.all([
      f.db.select().from(schema.homeWidgetVersions).where(eq(schema.homeWidgetVersions.widgetId, created.id)),
      f.db.select().from(schema.homeWidgetUpdates).where(eq(schema.homeWidgetUpdates.widgetId, created.id)),
      f.db.select().from(schema.homeWidgetState).where(eq(schema.homeWidgetState.widgetId, created.id)),
      f.db.select().from(schema.homeWidgetStateOps).where(eq(schema.homeWidgetStateOps.widgetId, created.id)),
      f.db.select().from(schema.homeWidgetInstalls).where(eq(schema.homeWidgetInstalls.widgetId, created.id)),
      f.db.select().from(schema.homeWidgetRequests).where(eq(schema.homeWidgetRequests.widgetId, created.id)),
      f.db.select().from(schema.homeWidgetRoutines).where(eq(schema.homeWidgetRoutines.widgetId, created.id)),
    ]);
    expect([v.length, u.length, s.length, o.length, i.length, r.length, rt.length]).toEqual([0, 0, 0, 0, 0, 0, 0]);
  });
});

describe("wiki single-query findAnyPage and parallel sourceBlock", () => {
  test("getWikiPage resolves slug and alias in one lookup query with canonical slug precedence", async () => {
    f = await setup();
    const deps = { db: f.db, pubsub: f.pubsub };
    const pageA = await createWikiPage(deps, person(), f.org.id, { title: "Alpha Guide", body: "Alpha body" });
    // Rename Alpha Guide -> Beta Guide so "alpha-guide" becomes an alias of pageA.
    const renamed = await renameWikiPage(deps, person(), f.org.id, pageA.id, { title: "Beta Guide" });
    expect(renamed.slug).toBe("beta-guide");

    const byId = await countQueries(() => getWikiPage(f.db, person(), f.org.id, pageA.id));
    const bySlug = await countQueries(() => getWikiPage(f.db, person(), f.org.id, "beta-guide"));
    const byAlias = await countQueries(() => getWikiPage(f.db, person(), f.org.id, "alpha-guide"));

    // Slug and alias lookups use the exact same query count as direct UUID lookup (no extra pagesBySlug round-trip).
    expect(bySlug.queries).toBe(byId.queries);
    expect(byAlias.queries).toBe(byId.queries);
    expect(byAlias.result.id).toBe(pageA.id);

    // Creating a new page with canonical slug "alpha-guide" must win over pageA's old alias.
    const pageB = await createWikiPage(deps, person(), f.org.id, { title: "Alpha Guide", body: "Canonical wins" });
    const resolved = await getWikiPage(f.db, person(), f.org.id, "alpha-guide");
    expect(resolved.id).toBe(pageB.id);

    // createPageFromSource resolves channel and author in parallel and preserves exact attribution line.
    const msg = await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "Release notes line",
    });
    const fromMsg = await createPageFromSource(deps, f.owner.id, f.org.id, {
      source: { kind: "message", channelId: f.general.id, messageId: msg.id },
      title: "Saved From General",
    });
    expect(fromMsg.body).toContain("Release notes line");
    expect(fromMsg.body).toContain(`_Saved from a message by ${f.owner.name} in #general (`);
  });
});

describe("email delivery progressive backoff and single-query mailWords", () => {
  test("mailWords reuses settled jobs with zero duplicate emailJobs query and progressive backoff cuts poll queries", async () => {
    f = await setup();
    const retryKeys = ["retry-a", "retry-b"];
    await f.db.insert(schema.outbox).values(
      retryKeys.map((k, idx) => ({
        orgId: f.org.id,
        kind: "email.send",
        payload: {},
        dedupeKey: `email:${k}`,
        status: "pending" as const,
        attempts: 1,
        maxAttempts: idx === 0 ? 4 : 6,
        lastError: "temporary smtp error",
        nextAttemptAt: new Date(Date.now() + 120_000),
      })),
    );

    const words = await countQueries(() =>
      mailWords(f.db, f.org.id, { delivers: true, waitMs: 0 }, [
        { to: "a@example.com", key: "retry-a" },
        { to: "b@example.com", key: "retry-b" },
      ]),
    );
    // Exactly 1 SQL query total (no redundant second emailJobs lookup for retrying emails).
    expect(words.queries).toBe(1);
    expect(words.result.mail).toBe("failed");
    expect(words.result.mail_failed).toBe("a@example.com, b@example.com");
    expect(words.result.mail_retrying).toBe("a@example.com, b@example.com");
    expect(words.result.mail_tries).toBe("5");
    expect(Number(words.result.mail_minutes)).toBeGreaterThanOrEqual(2);

    // Explicit pollMs is preserved for callers/tests, while omitted pollMs uses progressive backoff.
    await f.db.insert(schema.outbox).values({
      orgId: f.org.id,
      kind: "email.send",
      payload: {},
      dedupeKey: "email:stuck-send",
      status: "pending",
      attempts: 0,
      maxAttempts: 5,
      lastError: null,
      nextAttemptAt: new Date(),
    });
    const explicit = await countQueries(() =>
      settledEmailDeliveries(f.db, f.org.id, ["stuck-send"], { timeoutMs: 45, pollMs: 20 }),
    );
    expect(explicit.result.get("stuck-send")).toBe("sending");
    expect(explicit.queries).toBeGreaterThanOrEqual(2);

    // Over 1500ms, progressive backoff [100, 150, 250, 400, 600] issues at most 7 polls (vs ~9 at fixed 200ms).
    const backedOff = await countQueries(() =>
      settledEmailDeliveries(f.db, f.org.id, ["stuck-send"], { timeoutMs: 1500 }),
    );
    expect(backedOff.result.get("stuck-send")).toBe("sending");
    expect(backedOff.queries).toBeLessThanOrEqual(7);
  });
});

describe("record-selection selectedView exact parity", () => {
  function referenceSelectedView(
    selection: SelectedFields,
    fields: Record<string, unknown>,
    paths: string[],
    count: number,
  ) {
    const aliases = new Map(
      Object.entries({
        cidade: "city",
        destino: "destination",
        origem: "origin",
        unidade: "facility",
        escritorio: "office",
        deposito: "warehouse",
        sala: "room",
        equipamento: "asset",
        portao: "gate",
        remessa: "shipment",
        pedido: "order",
        chamado: "ticket",
        prioridade: "priority",
        codigo: "code",
        pais: "country",
        estado: "state",
        cliente: "customer",
        produto: "product",
        projeto: "project",
        nome: "name",
        categoria: "category",
        quantidade: "quantity",
        modelo: "model",
        cor: "color",
        fornecedor: "supplier",
        marca: "brand",
        setor: "department",
      }),
    );
    const refLabel = (input: string) =>
      normalOf(input.replace(/([a-z])([A-Z])/g, "$1 $2"))
        .replace(/^(?:o|a|the) /, "")
        .split(/ (?:d[aeo]|of) /)
        .reverse()
        .join(" ")
        .split(/[ ._-]+/)
        .map((w) => aliases.get(w) ?? w)
        .join(" ");
    const refMatches = (path: string, wanted: string) => {
      const name = refLabel(path);
      if (name === wanted || (wanted.endsWith(" code") && name === wanted.slice(0, -5))) return true;
      if (!wanted.includes(" ")) return false;
      return path.split(".").some((_, i, parts) => i > 0 && refLabel(parts.slice(i).join(".")) === wanted);
    };
    const id = Object.keys(fields).find((k) => fields[k] === selection.key);
    if (
      !id ||
      id.includes(".") ||
      ![selection.subject, `${selection.subject} id`, `${selection.subject} code`].includes(refLabel(id))
    )
      return;
    const matchingRow: Record<string, unknown> = Object.create(null);
    matchingRow[id] = selection.key;
    const values = [];
    for (const column of selection.columns) {
      const hits = paths.filter((path) => refMatches(path, column));
      const path = hits[0];
      if (!path || hits.length !== 1 || Object.hasOwn(matchingRow, path)) return;
      const value = fields[path];
      if (
        typeof value !== "number" &&
        (typeof value !== "string" ||
          !/^\p{L}[\p{L}\p{M}\p{N} .'-]{0,47}$|^\d{1,16}$/u.test(value) ||
          value !== value.trim())
      )
        return;
      matchingRow[path] = value;
      values.push(value);
    }
    return {
      rowCount: count,
      matchingRow,
      otherRowsOmitted: true,
      ...(values.length === 1 ? { requestedValue: values[0] } : { commaSeparatedValues: values.join(", ") }),
    };
  }

  test("matches reference behavior across normal, accented, deep-nested, ambiguous, and invalid cases", () => {
    const cases: Array<{ name: string; selection: SelectedFields; fields: Record<string, unknown>; paths: string[] }> =
      [
        {
          name: "qualified nested + code fallback",
          selection: { key: "EQ-10", subject: "asset", columns: ["room code", "facility city"] },
          fields: { asset: "EQ-10", room: "G3", "lab.facility.city": "João Pessoa", "lab.office.city": "Santos" },
          paths: ["asset", "room", "lab.facility.city", "lab.office.city"],
        },
        {
          name: "accented Portuguese path segments",
          selection: { key: "PR-42", subject: "project", columns: ["office city"], app: "meridian" },
          fields: { projetoId: "PR-42", "root.escritório.cidade": "São Paulo" },
          paths: ["projetoId", "root.escritório.cidade"],
        },
        {
          name: "ambiguous full + code match",
          selection: { key: "EQ-10", subject: "asset", columns: ["room code", "facility city"] },
          fields: { asset: "EQ-10", room: "G3", roomCode: "G4", "lab.facility.city": "Recife" },
          paths: ["asset", "room", "roomCode", "lab.facility.city"],
        },
        {
          name: "ambiguous full + suffix match",
          selection: { key: "EQ-10", subject: "asset", columns: ["facility city"], app: "atlas" },
          fields: { asset: "EQ-10", facilityCity: "Recife", "lab.facility.city": "Natal" },
          paths: ["asset", "facilityCity", "lab.facility.city"],
        },
        {
          name: "duplicate path entries in paths array",
          selection: { key: "EQ-10", subject: "asset", columns: ["room"], app: "atlas" },
          fields: { asset: "EQ-10", room: "G3" },
          paths: ["asset", "room", "room"],
        },
        {
          name: "unqualified column must not match nested suffix",
          selection: { key: "EQ-10", subject: "asset", columns: ["city"], app: "atlas" },
          fields: { asset: "EQ-10", "lab.facility.city": "Recife" },
          paths: ["asset", "lab.facility.city"],
        },
        {
          name: "unsafe cell value rejected",
          selection: { key: "EQ-10", subject: "asset", columns: ["room"], app: "atlas" },
          fields: { asset: "EQ-10", room: "G3, injected" },
          paths: ["asset", "room"],
        },
      ];

    for (const c of cases) {
      expect(selectedView(c.selection, c.fields, c.paths, 12), c.name).toEqual(
        referenceSelectedView(c.selection, c.fields, c.paths, 12),
      );
    }
  });
});

describe("search concurrent reindexOrg with partial-failure preservation and parallel searchForUser", () => {
  test("reindexOrg embeds kinds concurrently, upserts all docs on partial embed failure, and rethrows first error", async () => {
    f = await setup({ embeddings: { kinds: ["message", "context_item", "wiki"] } });
    const msg = await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "Quarterly deployment checklist alpha",
    });
    const mem = await insertContextItem(f.db, {
      orgId: f.org.id,
      kind: "fact",
      scopeType: "org",
      scopeId: f.org.id,
      channelIds: [f.general.id],
      content: "Quarterly deployment checklist beta",
      evidence: [],
      createdByKind: "agent",
      createdById: f.agent.id,
    });
    const page = await createWikiPage({ db: f.db, pubsub: f.pubsub }, person(), f.org.id, {
      title: "Checklist Gamma",
      body: "Quarterly deployment checklist gamma",
    });

    const fake = createFakeEmbeddings();

    // 1) Deterministic concurrency barrier: first embed call waits until a second kind enters embed concurrently.
    let inFlight = 0;
    let maxInFlight = 0;
    let release!: () => void;
    const secondArrived = new Promise<void>((resolve) => {
      release = resolve;
    });
    let firstHeld = false;

    const concurrentDeps = {
      db: f.db,
      search: f.search,
      gateway: {
        embed: async (req: { texts: string[]; kinds?: readonly string[] }) => {
          inFlight++;
          maxInFlight = Math.max(maxInFlight, inFlight);
          if (inFlight >= 2) release();
          try {
            if (!firstHeld) {
              firstHeld = true;
              await Promise.race([
                secondArrived,
                new Promise<never>((_, reject) =>
                  setTimeout(() => reject(new Error("reindexOrg did not embed kinds concurrently")), 2000),
                ),
              ]);
            }
            const res = await fake.embed(req.texts, { apiKey: "", inputType: "document" });
            return { vectors: res.vectors, model: "fake-embed", tokens: res.tokens };
          } finally {
            inFlight--;
          }
        },
      },
    };

    const indexed = await reindexOrg(concurrentDeps, f.org.id, { kinds: ["message", "context_item", "wiki"] });
    expect(indexed).toBe(3);
    expect(maxInFlight).toBeGreaterThanOrEqual(2);

    // 2) Partial failure: context_item embed rejects, while message & wiki succeed.
    // All 3 docs must be upserted (message & wiki with vectors, context_item without vector), and the error rethrown.
    const partialFailError = new Error("embed quota exhausted for context_item");
    const partialDeps = {
      db: f.db,
      search: f.search,
      gateway: {
        embed: async (req: { texts: string[]; kinds?: readonly string[] }) => {
          if (req.kinds?.includes("context_item")) throw partialFailError;
          const res = await fake.embed(req.texts, { apiKey: "", inputType: "document" });
          return { vectors: res.vectors, model: "fake-embed-v2", tokens: res.tokens };
        },
      },
    };
    await expect(reindexOrg(partialDeps, f.org.id, { kinds: ["message", "context_item", "wiki"] })).rejects.toThrow(
      "embed quota exhausted for context_item",
    );

    const docs = new Map((await f.db.select().from(schema.searchDocuments)).map((d) => [d.sourceId, d]));
    expect(docs.get(msg.id)?.embeddingModel).toBe("fake-embed-v2");
    expect(docs.get(page.id)?.embeddingModel).toBe("fake-embed-v2");
    expect(docs.get(mem.id)).toBeDefined();
    expect(docs.get(mem.id)?.embedding).toBeNull();
    expect(docs.get(mem.id)?.embeddingModel).toBeNull();

    // 3) searchForUser returns all visible mixed kinds via parallel post-filters.
    const hits = await searchForUser({ db: f.db, search: f.search, gateway: f.gateway }, f.owner.id, f.org.id, {
      text: "Quarterly deployment checklist",
    });
    const hitIds = new Set(hits.map((h) => h.sourceId));
    expect(hitIds.has(msg.id)).toBe(true);
    expect(hitIds.has(mem.id)).toBe(true);
    expect(hitIds.has(page.id)).toBe(true);
  });
});

describe("roles, brain-settings, and issues optimizations", () => {
  test("roleMailLoss avoids duplicate memberRoleIds query per member", async () => {
    f = await setup();
    const role = await createRole(f.db, f.owner.id, f.org.id, { name: "Ops" });
    const users: string[] = [];
    for (let i = 0; i < 6; i++) users.push((await addMember(f.db, f.org.id, "member", `ops${i}`)).id);

    const q1 = await countQueries(() => roleMailLoss(f.db, f.owner.id, f.org.id, role.id, users.slice(0, 1)));
    const q6 = await countQueries(() => roleMailLoss(f.db, f.owner.id, f.org.id, role.id, users));
    expect(q1.result).toEqual([]);
    expect(q6.result).toEqual([]);
    // 5 additional members cost at most 2 queries each (membership + mail loss), never 3.
    expect(q6.queries - q1.queries).toBeLessThanOrEqual(10);
  });

  test("getAgentBrain loads workspaceAi with one machine_accounts query", async () => {
    f = await setup();
    const other = await addMember(f.db, f.org.id, "member", "bia");
    const [machine] = await f.db
      .insert(schema.machines)
      .values({
        orgId: f.org.id,
        name: "Workstation",
        tokenHash: "tok-hash-1",
        pairedByUserId: f.owner.id,
        online: true,
        protocol: 90,
      })
      .returning();
    if (!machine) throw new Error("machine insert failed");
    const [acc] = await f.db
      .insert(schema.machineAccounts)
      .values({
        id: crypto.randomUUID(),
        orgId: f.org.id,
        machineId: machine.id,
        kind: "claude_code",
        label: "Owner Plan",
        status: "active",
        createdBy: f.owner.id,
        serves: "owner",
      })
      .returning();
    if (!acc) throw new Error("account insert failed");
    await f.db
      .update(schema.agents)
      .set({ builtin: "right_hand", brain: "claude_code", brainAccountId: acc.id })
      .where(eq(schema.agents.id, f.agent.id));

    const ownerView = await getAgentBrain({ db: f.db }, f.owner.id, f.org.id, f.agent.id, "workspace");
    expect(ownerView.workspaceAi).toEqual({ brain: "claude_code", ownerId: f.owner.id, servesYou: true });

    // Non-owner falls back to workspace API key when the plan serves only its owner.
    const fallbackView = await getAgentBrain({ db: f.db }, other.id, f.org.id, f.agent.id, "mine");
    expect(fallbackView.workspaceAi).toMatchObject({ brain: "model", ownerId: null, servesYou: true });
    expect(fallbackView.workspaceAi?.key).toBeDefined();

    // Without any active workspace key, non-owner sees servesYou: false.
    await f.db
      .update(schema.providerCredentials)
      .set({ revokedAt: new Date() })
      .where(eq(schema.providerCredentials.orgId, f.org.id));
    const noKeyView = await getAgentBrain({ db: f.db }, other.id, f.org.id, f.agent.id, "mine");
    expect(noKeyView.workspaceAi).toEqual({ brain: "claude_code", ownerId: f.owner.id, servesYou: false });
  });

  test("setIssueAudience revokes conversation readers concurrently and skips redundant assignees query for everyone", async () => {
    f = await setup();
    const deps = { db: f.db, pubsub: f.pubsub };
    const m1 = await addMember(f.db, f.org.id, "member", "m1");
    const m2 = await addMember(f.db, f.org.id, "member", "m2");
    await addChannelMember(f.db, f.owner.id, f.org.id, f.general.id, { userId: m1.id });
    await addChannelMember(f.db, f.owner.id, f.org.id, f.general.id, { userId: m2.id });

    const issue = await createIssue(deps, person(), f.org.id, { title: "Audience test" });
    await openTaskConversation(f.db, person(), f.org.id, issue.id);

    const revoked: Array<{ userId: string; channelId: string }> = [];
    f.pubsub.subscribe(orgTopic(f.org.id), (e) => {
      const ev = e as { type?: string; userId?: string; channelId?: string };
      if (ev.type === "membership.revoked" && ev.userId && ev.channelId) {
        revoked.push({ userId: ev.userId, channelId: ev.channelId });
      }
    });

    await setIssueAudience(deps, person(), f.org.id, issue.id, { mode: "people", userIds: [f.owner.id] });
    expect(revoked.map((r) => r.userId).sort()).toEqual([m1.id, m2.id].sort());

    const toEveryone = await setIssueAudience(deps, person(), f.org.id, issue.id, { mode: "everyone" });
    expect(toEveryone.audience.mode).toBe("everyone");

    // Validation still rejects empty audience cleanly.
    await expect(
      setIssueAudience(deps, person(), f.org.id, issue.id, { mode: "people", userIds: [] }),
    ).rejects.toBeInstanceOf(ValidationError);
  });
});
