import { afterEach, describe, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { deflateRawSync, deflateSync } from "node:zlib";
import { createMemoryRateLimiter } from "@dougbot/adapters";
import { countQueries, eq, schema } from "@dougbot/db";
import { PGlite } from "@electric-sql/pglite";
import {
  applyWidgetUpdate,
  createDashboard,
  createVaultItem,
  createVaultToolSource,
  type DashboardDeps,
  grantScopes,
  insertMessage,
  insertWidget,
  type Judge,
  queueRoutineRun,
  type ToolContext,
} from "../src";
import { registerDevTools } from "../src/apps/dev-tools";
import type { AppPrincipal } from "../src/apps/grants";
import type { RegisterTool } from "../src/apps/tools";
import { widgetRoutineEnded } from "../src/dashboards/refresh-ledger";
import { cellValue, formatRows, MAX_VALUE } from "../src/databases/text";
import { AppChanges } from "../src/desktop/app-changes";
import { appsText } from "../src/desktop/person-apps";
import { pickApp } from "../src/desktop/surface";
import { InflateError, inflateRaw, inflateZlib } from "../src/git/inflate";
import { readPack } from "../src/git/pack";
import { normalizeRepoEntry } from "../src/git/repos";
import { reportRanges } from "../src/history/report-ranges";
import { tableLookup } from "../src/history/table-lookup";
import { type InputTraits, observeSnapshot, type ScreenObservation } from "../src/screen/observation";
import { landedElsewhere, runPlan, type ScreenSurface } from "../src/screen/plan";
import { pageDelta, readAsDelta, sameDocument } from "../src/screen/read-delivery";
import { normalizeWords, resolveTarget } from "../src/screen/targets";
import { type Fixture, setup } from "./fixtures";
import { routineRow } from "./routine-fixtures";
import { runAskedBy, type VaultFixture, vaultSetup } from "./vault-fixtures";

let f: Fixture | undefined;
let vf: VaultFixture | undefined;
let pg: PGlite | undefined;

afterEach(async () => {
  const curF = f;
  const curVf = vf;
  const curPg = pg;
  f = undefined;
  vf = undefined;
  pg = undefined;
  await curF?.close();
  await curVf?.f.close();
  await curPg?.close();
});

const noJudge: Judge = {
  name: "fake",
  ask: async () => ({
    which: { choice: "none", probabilities: { none: 1 } },
    present: { noul: 0 },
    costly: { noul: 0 },
  }),
};

describe("screen/read-delivery linear withoutRef, reused diffObservations, and sameDocument", () => {
  test("withoutRef handles multi-ref lines, whitespace, and avoids ReDoS on 40k spaces", () => {
    const spaces = " ".repeat(40_000);
    const before: ScreenObservation = {
      url: "https://example.com/app",
      lines: [
        `- text "${spaces}x"`,
        `- button "${spaces}y" [ref=e1]`,
        '  - link "Home"   [ref=e12]   [focused]',
        '- text "a[ref=e1]  [ref=e2]  b"',
        ...Array.from({ length: 20 }, (_, i) => `- paragraph: kept line ${i}`),
      ],
      elements: [],
      at: 0,
    };
    const after: ScreenObservation = {
      url: "https://example.com/app",
      lines: [
        `- text "${spaces}x"`,
        `- button "${spaces}y" [ref=e2]`,
        '  - link "Home"   [ref=e13]   [focused]',
        '- text "a[ref=e3]  [ref=e4]  b"',
        '- status: "Updated"',
        ...Array.from({ length: 20 }, (_, i) => `- paragraph: kept line ${i}`),
      ],
      elements: [],
      at: 1,
    };

    const t0 = performance.now();
    const delta = pageDelta(before, after);
    const elapsed = performance.now() - t0;

    expect(elapsed).toBeLessThan(200);
    expect(delta.changed).toEqual([
      `- button "${spaces}y" [ref=e2]`,
      '  - link "Home"   [ref=e13]   [focused]',
      '- text "a[ref=e3]  [ref=e4]  b"',
    ]);
    expect(delta.added).toEqual(['- status: "Updated"']);
    expect(delta.removed).toEqual([]);
    expect(delta.unchanged).toBe(21);

    const asDelta = readAsDelta({
      before,
      page: after,
      fullText: after.lines.join("\n"),
      full: false,
      narrowed: false,
    });
    expect(asDelta).not.toBeNull();
    expect(asDelta?.delta).toEqual(delta);
  });

  test("sameDocument handles trailing slashes and fragments linearly on adversarial inputs", () => {
    const evilUrl = `https://example.com/${"/".repeat(40_000)}x`;
    const evilInvalid = `not-a-url/${"/".repeat(40_000)}x#frag`;
    const t0 = performance.now();
    expect(sameDocument(evilUrl, evilUrl)).toBe(true);
    expect(sameDocument(evilInvalid, `not-a-url/${"/".repeat(40_000)}x`)).toBe(true);
    expect(sameDocument("not-a-url/path///#sec", "not-a-url/path")).toBe(true);
    expect(sameDocument("https://A.example/x///#top", "https://a.example/x")).toBe(true);
    expect(sameDocument("https://a.example/", "https://a.example/")).toBe(true);
    expect(performance.now() - t0).toBeLessThan(200);
  });
});

describe("screen/plan landedElsewhere and batched fill_contact inputTraits", () => {
  test("landedElsewhere avoids trailing-slash ReDoS while preserving path semantics", () => {
    const evilUrl = `https://example.com/${"/".repeat(40_000)}x`;
    const t0 = performance.now();
    expect(landedElsewhere(evilUrl, evilUrl)).toBe(false);
    expect(landedElsewhere("https://example.com/docs///", "https://www.example.com/en/docs/")).toBe(false);
    expect(landedElsewhere("https://example.com/docs", "https://example.com/login")).toBe(true);
    expect(performance.now() - t0).toBeLessThan(200);
  });

  test("fill_contact batches inputTraits into one setup RPC and preserves FORM_FIELDS error precedence", async () => {
    const formSnap = observeSnapshot({
      url: "https://shop.example/checkout",
      text: [
        '- textbox "Field A" [ref=e1]',
        '- textbox "Field B" [ref=e2]',
        '- textbox "Field C" [ref=e3]',
        '- textbox "Field D" [ref=e4]',
        '- textbox "Field E" [ref=e5]',
        '- textbox "Field F" [ref=e6]',
        '- textbox "Field G" [ref=e7]',
        '- textbox "Field H" [ref=e8]',
        '- textbox "Field I" [ref=e9]',
        '- textbox "Field J" [ref=e10]',
      ].join("\n"),
    });

    const filled = new Map<string, string>();
    const snapNow = () =>
      observeSnapshot({
        url: "https://shop.example/checkout",
        text: [
          ["Field A", "e1"],
          ["Field B", "e2"],
          ["Field C", "e3"],
          ["Field D", "e4"],
          ["Field E", "e5"],
          ["Field F", "e6"],
          ["Field G", "e7"],
          ["Field H", "e8"],
          ["Field I", "e9"],
          ["Field J", "e10"],
        ]
          .map(([label, ref]) => {
            const v = filled.get(ref as string);
            return v ? `- textbox "${label}" [ref=${ref}]: ${v}` : `- textbox "${label}" [ref=${ref}]`;
          })
          .join("\n"),
      });

    const traitBatches: string[][] = [];
    const surface: ScreenSurface = {
      async observe() {
        return snapNow();
      },
      async perform(action) {
        if (action.kind === "fill" && "ref" in action.at) {
          filled.set(action.at.ref, action.text);
        }
        return { ok: true as const, observation: snapNow() };
      },
      async inputTraits(refs: string[]) {
        traitBatches.push([...refs]);
        const m = new Map<string, InputTraits>();
        for (const r of refs) m.set(r, { type: "text", autocomplete: "", readOnly: false });
        return m;
      },
    };
    const contact = async () => ({
      fields: {
        fullName: "Ada Lovelace",
        company: "Analytical",
        document: "12345678900",
        email: "ada@example.com",
        phone: "+5511999999999",
        address: "Rua A, 10",
        address2: "Apt 2",
        city: "Sao Paulo",
        region: "SP",
        postalCode: "01310-100",
      },
      used: async () => {},
    });

    const report = await runPlan({ judge: noJudge, orgId: "o", scope: "s", surface, contact }, [
      {
        do: "fill_contact",
        contact: "c1",
        fields: {
          fullName: "e1",
          company: "e2",
          document: "e3",
          email: "e4",
          phone: "e5",
          address: "e6",
          address2: "e7",
          city: "e8",
          region: "e9",
          postalCode: "e10",
        },
      },
    ]);
    expect(report.stopped).toBeUndefined();
    // 1 batched setup RPC + 1 post-write replan RPC (instead of 11 setup + 1 replan = 12).
    expect(traitBatches).toHaveLength(2);
    expect(traitBatches[0]).toHaveLength(10);

    // Error precedence: fullName (password via traits) fails before email (readOnly via traits) in FORM_FIELDS order.
    const errBatches: string[][] = [];
    const errReport = await runPlan(
      {
        judge: noJudge,
        orgId: "o",
        scope: "s",
        contact,
        surface: {
          async observe() {
            return formSnap;
          },
          async perform() {
            return { ok: true as const, observation: formSnap };
          },
          async inputTraits(refs: string[]) {
            errBatches.push([...refs]);
            return new Map<string, InputTraits>([
              ["e1", { type: "password", autocomplete: "", readOnly: false }],
              ["e4", { type: "text", autocomplete: "", readOnly: true }],
            ]);
          },
        },
      },
      [{ do: "fill_contact", contact: "c1", fields: { email: "e4", fullName: "e1" } }],
    );
    expect(errBatches).toHaveLength(1);
    expect(errReport.stopped?.reason).toContain("e1");
    expect(errReport.stopped?.reason).toContain("password");

    // Duplicate mapping to same input with autocomplete="username": fullName is checked first and refused.
    const dupReport = await runPlan(
      {
        judge: noJudge,
        orgId: "o",
        scope: "s",
        contact,
        surface: {
          async observe() {
            return formSnap;
          },
          async perform() {
            return { ok: true as const, observation: formSnap };
          },
          async inputTraits() {
            return new Map<string, InputTraits>([["e1", { type: "text", autocomplete: "username", readOnly: false }]]);
          },
        },
      },
      [{ do: "fill_contact", contact: "c1", fields: { fullName: "e1", email: "e1" } }],
    );
    expect(dupReport.stopped?.reason).toContain("e1");
    expect(dupReport.stopped?.reason).toContain("sign-in");
  });
});

describe("desktop/surface pickApp and git/repos normalizeRepoEntry linear paths", () => {
  test("pickApp strips trailing 'app' in O(1) without backtracking", () => {
    const apps = [
      { id: "firefox.desktop", name: "Firefox", generic: "Web Browser" },
      { id: "org.gnome.Nautilus.desktop", name: "Files", generic: "File Manager" },
      { id: "app.desktop", name: "App" },
    ];
    expect(pickApp("the Firefox app", apps)).toEqual({ id: "firefox.desktop" });
    expect(pickApp("Firefox app  ", apps)).toEqual({ id: "firefox.desktop" });
    expect(pickApp("  o Files APP ", apps)).toEqual({ id: "org.gnome.Nautilus.desktop" });
    expect(pickApp("the app", apps)).toEqual({ id: "app.desktop" });

    const evil = `${" ".repeat(40_000)}x`;
    const t0 = performance.now();
    expect("error" in pickApp(evil, apps)).toBe(true);
    expect(performance.now() - t0).toBeLessThan(200);
  });

  test("normalizeRepoEntry strips trailing slashes linearly", () => {
    expect(normalizeRepoEntry("https://github.com/acme/repo///")).toBe("acme/repo");
    expect(normalizeRepoEntry("git@github.com:acme/repo.git")).toBe("acme/repo");
    expect(normalizeRepoEntry("acme/*")).toBe("acme/*");
    const evil = `${"/".repeat(40_000)}x`;
    const t0 = performance.now();
    expect(normalizeRepoEntry(evil)).toBeNull();
    expect(performance.now() - t0).toBeLessThan(200);
  });
});

describe("dashboards/refresh-ledger and refresh widget_id index predicates", () => {
  test("recordUpdateCost uses RETURNING and widget_id index predicate (with fallback when agentRunId is null)", async () => {
    f = await setup();
    const deps: DashboardDeps = { db: f.db, pubsub: f.pubsub };
    const board = await createDashboard(deps, f.owner.id, f.org.id, {
      title: "Metrics",
      audience: "private",
      editPolicy: "owner",
    });
    const widget = await insertWidget(deps, {
      orgId: f.org.id,
      dashboardId: board.id,
      agentId: f.agent.id,
      title: "MRR",
      prompt: "Show MRR",
      format: "kpi",
      schedule: "half",
      spec: { kind: "kpi", value: 10 },
      createdByUserId: f.owner.id,
    });
    const routine = await routineRow(f, widget.routineId as string);

    // Case 1: agentRunId present -> update + RETURNING drops redundant SELECT.
    const queued = await queueRoutineRun({ db: f.db }, routine, new Date(), "manual");
    if (!queued) throw new Error("expected queued routine run");
    const triggerMsg = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "person", userId: f.owner.id },
      body: "refresh widget",
    });
    const [agentRun] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: f.general.id,
        threadRootId: triggerMsg.id,
        triggerMessageId: triggerMsg.id,
        trigger: "mention",
        hop: 1,
        status: "done",
      })
      .returning();
    if (!agentRun) throw new Error("expected agentRun");
    await f.db.insert(schema.usageRecords).values({
      orgId: f.org.id,
      agentId: f.agent.id,
      runId: agentRun.id,
      provider: "anthropic",
      model: "fake-model",
      requestedModel: "fake-model",
      inputTokens: 120,
      outputTokens: 30,
      costNanoUsd: 5000,
    });
    await applyWidgetUpdate(deps, {
      orgId: f.org.id,
      widgetId: widget.id,
      routineRunId: queued.id,
      agentRunId: agentRun.id,
      update: { summary: "MRR $12k", spec: { kind: "kpi", value: 12_000 } },
    });

    const { result: endStatus, queries: withAgentQueries } = await countQueries(() =>
      widgetRoutineEnded(
        { db: f?.db as Fixture["db"], pubsub: f?.pubsub },
        {
          orgId: f?.org.id as string,
          routineId: routine.id,
          routineRunId: queued.id,
          agentRunId: agentRun.id,
          status: "reported",
          code: null,
        },
      ),
    );
    expect(endStatus).toBe("reported");
    // 2 (widgetOfRoutine) + 1 (routineRuns) + 1 (usageRecords) + 1 (UPDATE ... RETURNING) = 5 (no follow-up SELECT).
    expect(withAgentQueries).toBe(5);

    const [updatedRow] = await f.db
      .select()
      .from(schema.dashboardWidgetUpdates)
      .where(eq(schema.dashboardWidgetUpdates.routineRunId, queued.id));
    expect(updatedRow?.costNanoUsd).toBe(5000);
    expect(updatedRow?.tokens).toBe(150);

    // Case 2: agentRunId is null -> fallback SELECT still finds an existing update row by widgetId + routineRunId.
    const queued2 = await queueRoutineRun({ db: f.db }, routine, new Date(Date.now() + 60_000), "manual");
    if (!queued2) throw new Error("expected queued2 routine run");
    await f.db.insert(schema.dashboardWidgetUpdates).values({
      orgId: f.org.id,
      widgetId: widget.id,
      routineRunId: queued2.id,
      status: "ok",
      summary: "Manual",
    });
    const endWithoutAgent = await widgetRoutineEnded(
      { db: f.db, pubsub: f.pubsub },
      {
        orgId: f.org.id,
        routineId: routine.id,
        routineRunId: queued2.id,
        agentRunId: null,
        status: "silent",
        code: null,
      },
    );
    expect(endWithoutAgent).toBe("reported");

    // Verify PGlite planner uses dashboard_widget_updates_widget index when widget_id is in WHERE.
    pg = new PGlite();
    await pg.exec(`
      CREATE TABLE dashboard_widget_updates (
        id uuid PRIMARY KEY,
        org_id uuid NOT NULL,
        widget_id uuid NOT NULL,
        routine_run_id uuid,
        status text NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX dashboard_widget_updates_widget ON dashboard_widget_updates (widget_id, created_at);
      INSERT INTO dashboard_widget_updates (id, org_id, widget_id, routine_run_id, status)
      SELECT
        gen_random_uuid(),
        '11111111-1111-4111-8111-111111111111'::uuid,
        ('00000000-0000-4000-8000-' || lpad((g / 10)::text, 12, '0'))::uuid,
        gen_random_uuid(),
        'ok'
      FROM generate_series(1, 5000) AS g;
      ANALYZE dashboard_widget_updates;
    `);
    const plan = await pg.query<{ "QUERY PLAN": string }>(
      `EXPLAIN SELECT status FROM dashboard_widget_updates WHERE org_id = $1 AND widget_id = $2 AND routine_run_id = $3 LIMIT 1`,
      [
        "11111111-1111-4111-8111-111111111111",
        "00000000-0000-4000-8000-000000000001",
        "22222222-2222-4222-8222-222222222222",
      ],
    );
    expect(plan.rows.map((r) => r["QUERY PLAN"]).join("\n")).toContain("dashboard_widget_updates_widget");
  });
});

describe("apps/dev-tools dev_list short-circuits closed missions and batches open busy checks", () => {
  test("dev_list executes constant batched queries for open missions and 0 busy queries for closed missions", async () => {
    const fx = await setup();
    f = fx;
    const handlers = new Map<string, (args: Record<string, unknown>) => Promise<unknown>>();
    const register: RegisterTool = (name, _meta, fn) => {
      handlers.set(name, fn as (args: Record<string, unknown>) => Promise<unknown>);
    };
    const principal: AppPrincipal = {
      grantId: "g1",
      orgId: fx.org.id,
      orgName: fx.org.name,
      userId: fx.owner.id,
      personName: fx.owner.name,
      scopes: ["read", "write"],
      app: { name: "TestApp", brand: null, host: null, kind: "custom" },
      refusal: null,
    };
    registerDevTools(
      {
        db: fx.db,
        pubsub: fx.pubsub,
        rateLimiter: createMemoryRateLimiter(),
        publicUrl: "https://agentes.test",
        dev: {
          missions: { db: fx.db, pubsub: fx.pubsub },
          github: { db: fx.db } as never,
          git: { publicUrl: "https://agentes.test", secret: "test-secret" },
        },
      },
      principal,
      register,
      {
        fail: (m) => new Error(m),
        resolveAgent: async () => fx.agent,
        spendSend: async () => {},
      },
    );
    const devList = handlers.get("dev_list");
    if (!devList) throw new Error("expected dev_list tool");

    const makeMission = async (title: string, status: "active" | "done" | "canceled") => {
      const root = await insertMessage(fx.db, {
        orgId: fx.org.id,
        channelId: fx.general.id,
        author: { type: "person", userId: fx.owner.id },
        body: title,
      });
      const [m] = await fx.db
        .insert(schema.missions)
        .values({
          orgId: fx.org.id,
          threadRootId: root.id,
          channelId: fx.general.id,
          agentId: fx.agent.id,
          ownerId: fx.owner.id,
          title,
          goal: title,
          status,
          mainSessionId: crypto.randomUUID(),
        })
        .returning();
      if (!m) throw new Error("expected mission");
      return m;
    };

    const mTaskBusy = await makeMission("Task busy", "active");
    const mRunBusy = await makeMission("Turn busy", "active");
    const mIdle = await makeMission("Idle mission", "active");
    await makeMission("Done mission", "done");
    await makeMission("Canceled mission", "canceled");

    const [machine] = await fx.db
      .insert(schema.machines)
      .values({
        orgId: fx.org.id,
        name: "DevMac",
        pairedByUserId: fx.owner.id,
        tokenHash: createHash("sha256").update("tok").digest("hex"),
      })
      .returning();
    if (!machine) throw new Error("expected machine");
    await fx.db.insert(schema.machineTasks).values({
      orgId: fx.org.id,
      machineId: machine.id,
      agentId: fx.agent.id,
      channelId: fx.general.id,
      threadRootId: mTaskBusy.threadRootId,
      missionId: mTaskBusy.id,
      title: "Write item",
      mode: "write",
      status: "interrupted",
      executor: "claude",
      prompt: "edit",
    });
    await fx.db.insert(schema.agentRuns).values({
      orgId: fx.org.id,
      agentId: fx.agent.id,
      channelId: fx.general.id,
      threadRootId: mRunBusy.threadRootId,
      triggerMessageId: mRunBusy.threadRootId,
      trigger: "mention",
      hop: 1,
      status: "running",
    });

    const open3 = await countQueries(() => devList({ closed: false, limit: 50 }));
    const openReqs = (open3.result as { requests: { id: string; state: string }[] }).requests;
    const stateById = new Map(openReqs.map((r) => [r.id, r.state]));
    expect(stateById.get(mTaskBusy.id)).toBe("working");
    expect(stateById.get(mRunBusy.id)).toBe("working");
    expect(stateById.get(mIdle.id)).toBe("idle");

    // Add 10 more open missions: query count must remain identical (batched O(1), not 3*N).
    for (let i = 0; i < 10; i++) await makeMission(`Extra open ${i}`, "active");
    const open13 = await countQueries(() => devList({ closed: false, limit: 50 }));
    expect(open13.queries).toBe(open3.queries);

    // Closed missions short-circuit with fewer queries than open (0 busy queries, even with 12 closed missions).
    const closed2 = await countQueries(() => devList({ closed: true, limit: 50 }));
    for (let i = 0; i < 10; i++) await makeMission(`Extra done ${i}`, "done");
    const closed12 = await countQueries(() => devList({ closed: true, limit: 50 }));
    expect(closed12.queries).toBe(closed2.queries);
    expect(closed12.queries).toBeLessThan(open13.queries);
  });
});

describe("screen/targets normalizeWords ASCII fast-path and WeakMap exactMatch", () => {
  test("normalizeWords ASCII fast-path matches Unicode NFKD path on all edge cases", () => {
    const oldNorm = (s: string) =>
      s
        .toLowerCase()
        .normalize("NFKD")
        .replace(/[\u0300-\u036f]/g, "")
        .replace(/["'`“”‘’]/g, "")
        .replace(/\s+/g, " ")
        .trim();

    for (const s of [
      "",
      "   Save  ",
      '  "Submit"  \t\n\r\f\v  Form  ',
      `a" "b`,
      "Ação Rápida “Salvar”",
      "O botão ‘Enviar’",
      "Item number 1234 label text",
    ]) {
      expect(normalizeWords(s)).toBe(oldNorm(s));
    }
  });

  test("exactMatch finds direct, control tie-break, quoted role, role-word, and searchbox targets", async () => {
    const lines = [
      '- heading "Sign in" [ref=e1]',
      '- button "Sign in" [ref=e2]',
      '- textbox "Email" [ref=e3]',
      '- link "Blue kettle" [ref=e4]',
      '- searchbox "Filter products" [ref=e5]',
      ...Array.from({ length: 1500 }, (_, i) => `- button "Item ${i}" [ref=e${i + 10}]`),
    ];
    const obs = observeSnapshot({ url: "https://shop.example", text: lines.join("\n") });
    const ask = (target: string, use: "click" | "fill") =>
      resolveTarget({ judge: noJudge, orgId: "o", scope: "s", target, use, observation: obs });

    expect(await ask("Sign in", "click")).toMatchObject({ found: true, ref: "e2", via: "exact" });
    expect(await ask('heading "Sign in"', "click")).toMatchObject({ found: true, ref: "e1", via: "exact" });
    expect(await ask("the Email field", "fill")).toMatchObject({ found: true, ref: "e3", via: "exact" });
    expect(await ask("the Blue kettle link", "click")).toMatchObject({ found: true, ref: "e4", via: "exact" });
    expect(await ask("the search box", "fill")).toMatchObject({ found: true, ref: "e5", via: "exact" });
    expect(await ask("the Item 1499 button", "click")).toMatchObject({ found: true, ref: "e1509", via: "exact" });
  });
});

describe("desktop/app-changes and desktop/person-apps fast paths", () => {
  test("AppChanges skips non-table hashing, returns early for 0-row screens, and preserves delta semantics", () => {
    const meta = { complete: true, window: { id: "w1", title: "Billing" } };
    const noRows = Array.from({ length: 100 }, (_, i) => `  button "Toolbar ${i}" [@a:e${i}]`).join("\n");
    const withRows = (id: string, v = "100") =>
      [
        'window "Billing"',
        ...Array.from({ length: 20 }, (_, i) => `  row "Invoice #${i} · $${i === 2 ? v : "100"}" [@${id}:e${i}]`),
        `  row "Selected" (selected) [@${id}:e99]`,
        `  button "Pay" [@${id}:e100]`,
      ].join("\n");

    const ac = new AppChanges();
    expect(ac.render("k", meta, noRows, true)).toBe(noRows);
    expect(ac.render("k", meta, noRows, true)).toBe(noRows);
    expect(ac.render("k", meta, withRows("a"), true)).toBe(withRows("a"));
    const delta = ac.render("k", meta, withRows("b", "250"), true);
    expect(delta).toContain("Omitted 19 unchanged table entries.");
    expect(delta).toContain("$250");
    expect(delta).toContain('row "Selected" (selected) [@b:e99]');
    expect(delta).toContain('button "Pay" [@b:e100]');
    // Transitioning back to 0 rows clears previous state so subsequent table read returns full text.
    expect(ac.render("k", meta, noRows, true)).toBe(noRows);
    expect(ac.render("k", meta, withRows("c"), true)).toBe(withRows("c"));
  });

  test("appsText stops walking once size exceeds MAX_PAGE_TEXT and tracks buttons only for complete trees", () => {
    const small = {
      complete: true,
      tree: {
        role: "AXWindow",
        name: "Dialog",
        children: [
          { role: "AXButton", name: "  Save\u00a0Now  ", ref_id: "@s1:e1" },
          { role: "AXButton", name: "Disabled", disabled: true, ref_id: "@s1:e2" },
        ],
      },
    };
    const rSmall = appsText(small);
    expect(rSmall.wholeTree).toBe(true);
    expect(rSmall.complete).toBe(true);
    expect(rSmall.buttons.get("save now")).toBe("@s1:e1");
    expect(rSmall.buttons.get("disabled")).toBeNull();
    expect(rSmall.disabledRefs.has("@s1:e2")).toBe(true);

    expect(appsText({ ...small, complete: false }).buttons.size).toBe(0);

    let ref = 0;
    const huge = {
      complete: true,
      tree: {
        role: "AXWindow",
        name: "Large",
        children: Array.from({ length: 200 }, (_, i) => ({
          role: "AXGroup",
          name: `Group ${i}`,
          children: Array.from({ length: 100 }, (_, j) => ({
            role: "AXButton",
            name: `Control item ${i}-${j} label`,
            ref_id: `@s1:e${++ref}`,
          })),
        })),
      },
    };
    const t0 = performance.now();
    const rHuge = appsText(huge);
    expect(performance.now() - t0).toBeLessThan(200);
    expect(rHuge.wholeTree).toBe(false);
    expect(rHuge.complete).toBe(false);
    expect(rHuge.buttons.size).toBe(0);
    expect(rHuge.refs.size).toBeLessThan(2000);
  });
});

describe("git/inflate native zlib + streaming fallback and git/pack", () => {
  test("inflateRaw and inflateZlib match exact bytes/end offsets and wrap errors as InflateError", () => {
    const enc = new TextEncoder();
    const inputs = [
      new Uint8Array(),
      enc.encode("hello"),
      enc.encode("abc".repeat(10_000)),
      new Uint8Array(randomBytes(65_536)),
    ];
    for (const input of inputs) {
      for (const level of [0, 1, 6, 9] as const) {
        const z = new Uint8Array(deflateSync(input, { level }));
        const zBuf = new Uint8Array(Buffer.concat([Buffer.from("HDR"), z, Buffer.from("TAIL")]));
        const outZ = inflateZlib(zBuf, 3, { maxOut: Math.max(input.length, 1) });
        expect(outZ.size).toBe(input.length);
        expect(outZ.end).toBe(3 + z.length);
        expect(Buffer.compare(outZ.data as Uint8Array, input)).toBe(0);

        const skipNative = inflateZlib(zBuf, 3, { keep: false, maxOut: Math.max(input.length, 1) });
        expect(skipNative).toEqual({ data: null, size: input.length, end: 3 + z.length });

        const skipJs = inflateZlib(zBuf, 3, { keep: false, maxOut: 4 * 1024 * 1024 });
        expect(skipJs).toEqual({ data: null, size: input.length, end: 3 + z.length });

        const r = new Uint8Array(deflateRawSync(input, { level }));
        const rBuf = new Uint8Array(Buffer.concat([Buffer.from("HDR"), r, Buffer.from("TAIL")]));
        const outR = inflateRaw(rBuf, 3, { maxOut: Math.max(input.length, 1) });
        expect(outR.size).toBe(input.length);
        expect(outR.end).toBe(3 + r.length);
        expect(Buffer.compare(outR.data as Uint8Array, input)).toBe(0);
      }
    }

    expect(() => inflateZlib(new Uint8Array([0x00, 0x00]), 0)).toThrow(InflateError);
    expect(() => inflateZlib(new Uint8Array([0x78, 0xbb, 0x00]), 0)).toThrow(InflateError);
    const bomb = new Uint8Array(deflateSync(Buffer.alloc(4096, 65)));
    expect(() => inflateZlib(bomb, 0, { maxOut: 100 })).toThrow(InflateError);
    expect(() => inflateZlib(bomb.subarray(0, bomb.length - 3), 0)).toThrow(InflateError);
    expect(() => inflateRaw(new Uint8Array([0xff, 0xff]), 0)).toThrow(InflateError);
    expect(() => inflateRaw(new Uint8Array([0x00]), -1)).toThrow(InflateError);

    const commitData = enc.encode(
      `tree ${"a".repeat(40)}\nparent ${"b".repeat(40)}\nauthor A <a@b> 1 +0000\ncommitter A <a@b> 1 +0000\n\nhi\n`,
    );
    const commitOid = createHash("sha1")
      .update(enc.encode(`commit ${commitData.length}\0`))
      .update(commitData)
      .digest("hex");
    const encodeHdr = (type: number, len: number) => {
      let sz = len;
      const bytes = [(type << 4) | (sz & 15)];
      sz = Math.floor(sz / 16);
      while (sz > 0) {
        bytes[bytes.length - 1] = (bytes[bytes.length - 1] as number) | 0x80;
        bytes.push(sz & 0x7f);
        sz = Math.floor(sz / 128);
      }
      return new Uint8Array(bytes);
    };
    const packHead = new Uint8Array(12);
    packHead.set(enc.encode("PACK"));
    new DataView(packHead.buffer).setUint32(4, 2);
    new DataView(packHead.buffer).setUint32(8, 2);
    const blob = enc.encode("hello blob ".repeat(200));
    const pack = new Uint8Array(
      Buffer.concat([
        packHead,
        encodeHdr(1, commitData.length),
        deflateSync(commitData),
        encodeHdr(3, blob.length),
        deflateSync(blob),
        new Uint8Array(20),
      ]),
    );
    const parsed = readPack(pack);
    expect(parsed.objects).toBe(2);
    expect(parsed.commits).toEqual([{ oid: commitOid, parents: ["b".repeat(40)] }]);
  });
});

describe("databases/text single-pass formatRows parity", () => {
  test("formatRows produces byte-identical output to JSON.stringify(row.map(cellValue)) across all value types", () => {
    const rows: unknown[][] = [
      [null, undefined, true, false, 0, 42.5, Number.NaN, Number.POSITIVE_INFINITY],
      [new Uint8Array([1, 2, 3]), Buffer.from("bin"), new Date("2026-01-02T03:04:05.000Z"), new Date("invalid")],
      [123456789012345678901234567890n, "short", "x".repeat(MAX_VALUE + 50)],
      [
        { a: 1, nested: { b: [true, "ok"] } },
        { big: 9007199254740993n, label: "id" },
        { huge: "y".repeat(MAX_VALUE + 100) },
      ],
    ];
    const columns = Array.from({ length: 8 }, (_, i) => ({ name: `c${i}`, type: 25 }));
    const res = formatRows({ columns, rows });
    const expectedLines = rows.map((row) => JSON.stringify(row.map(cellValue)));
    expect(res.text).toBe([`columns: ${columns.map((c) => c.name).join(", ")}`, ...expectedLines].join("\n"));
    expect(res.shown).toBe(rows.length);
    expect(res.cut).toBe(false);
  });
});

describe("vault/tools vault_list parallel reads", () => {
  test("vault_list returns items, person name, and places via concurrent Promise.all", async () => {
    const v = await vaultSetup();
    vf = v;
    await grantScopes(v.f.db, v.f.org.id, v.dev.id, [{ connectionId: null, scope: "vault:read" }]);
    await createVaultItem(v.deps, v.ana.id, v.f.org.id, {
      kind: "contact",
      scope: "personal",
      title: "Ana Contact",
      contact: { fullName: "Ana Souza", email: "ana@example.com" },
    });
    const run = await runAskedBy(v, v.dev.id, v.ana.id);
    const [runRow] = await v.f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, run.runId));
    if (!runRow) throw new Error("expected agent run");
    const ctx: ToolContext = {
      db: v.f.db,
      ...run,
      channelId: runRow.channelId,
      threadRootId: runRow.threadRootId,
      triggerMessageId: runRow.triggerMessageId,
    };
    const source = createVaultToolSource(v.deps);
    const listTool = (await source.tools(ctx)).find((t) => t.name === "vault_list");
    if (!listTool) throw new Error("expected vault_list tool");
    const out = await listTool.execute({}, ctx);
    expect(out.isError).toBeUndefined();
    expect(out.content).toContain("Ana Contact");
    expect(out.data).toEqual({ vaultItems: 1 });
  });
});

describe("history/table-lookup and report-ranges zero-alloc control char checks", () => {
  test("rejects C0/C1 control chars while allowing tab, LF and CRLF", () => {
    const validRows = [
      "Order | Status | Qty | City",
      ...Array.from({ length: 50 }, (_, i) => `ORD-${String(i + 1).padStart(4, "0")} | ok | 12 units | Sao Paulo`),
    ];
    const validTable = validRows.join("\n");
    const msg = (body: string) => ({
      id: "m1",
      body,
      origin: "app" as const,
      authorType: "person" as const,
      meta: {},
      channelId: "ch1",
      threadId: null,
    });

    expect(tableLookup("what is the status of ORD-0010?", [msg(validTable)], "t1")).toBeDefined();
    expect(tableLookup("what is the status of ORD-0010?", [msg(validRows.join("\r\n"))], "t1")).toBeDefined();

    const rangeCheck = reportRanges("what is the status of ORD-0010?", "t1", "ch1", null);
    if (!rangeCheck) throw new Error("expected rangeCheck");
    expect(rangeCheck(msg(validTable))).toBeDefined();

    for (const cp of [0x00, 0x01, 0x07, 0x08, 0x0b, 0x0c, 0x0e, 0x1b, 0x1f, 0x7f, 0x80, 0x85, 0x9f]) {
      const poisoned = `${validTable.slice(0, 35)}${String.fromCodePoint(cp)}${validTable.slice(35)}`;
      expect(tableLookup("what is the status of ORD-0010?", [msg(poisoned)], "t1")).toBeUndefined();
      const freshRange = reportRanges("what is the status of ORD-0010?", "t1", "ch1", null);
      if (!freshRange) throw new Error("expected freshRange");
      expect(freshRange(msg(poisoned))).toBeUndefined();
    }
  });
});
