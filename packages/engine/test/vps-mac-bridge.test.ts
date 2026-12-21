import { afterEach, describe, expect, test } from "bun:test";
import {
  createMemoryPubSub,
  MAC_AUTOMATION_PROTOCOL,
  MAC_DESKTOP_PROTOCOL,
  type MachineRequest,
  PERSON_APPS_PROTOCOL,
  type ServerFrame,
} from "@dougbot/adapters";
import { and, desc, eq, schema } from "@dougbot/db";
import {
  BROWSER_SCOPE,
  createApprovalGrantToolSource,
  createBrowserToolSource,
  createDesktopToolSource,
  createMacToolSource,
  createPersonAppsToolSource,
  DESKTOP_SCOPE,
  decideApproval,
  decideApprovals,
  ensureRightHand,
  grantScopes,
  insertMessage,
  type MachineCaller,
  type MachineHub,
  MachineRequestError,
  type MachineStatus,
  machineScope,
  openPersonAgentDm,
  RIGHT_HAND,
  rememberKinds,
  rightHandId,
  SANDBOX_SCOPE,
  SHARED_SEAT,
  seatOf,
  type ToolContext,
  type ToolDefinition,
} from "../src";
import { fakeHub as fakeDesktop } from "./desktop-fixtures";
import { addMember, type Fixture, setup } from "./fixtures";
import { fakeRunner, pairMachine } from "./machine-fixtures";

let f: Fixture;
afterEach(async () => {
  await f?.close();
  f = undefined as never;
});

type RequestFrame = Extract<ServerFrame, { type: "request" }>;

const MAC_ACCESS = {
  folders: [],
  tools: {
    claude: true,
    codex: true,
    commands: true,
    browser: true,
    desktop: true,
    terminal: true,
    macAutomation: true,
  },
};

/** Creates a run context for `agentId` triggered by `userId` in their DM (or as a routine). */
async function makeRunCtx(
  agentId: string,
  userId: string,
  opts: { routine?: boolean; channelId?: string } = {},
): Promise<ToolContext> {
  const channelId = opts.channelId ?? (await openPersonAgentDm(f.db, f.org.id, userId, agentId)).id;
  const routineBrief = {
    routineId: crypto.randomUUID(),
    routineRunId: crypto.randomUUID(),
    name: "Nightly sync",
    creatorUserId: userId,
    deliverTo: { channelId, threadId: null },
    access: "act",
    report: "when_new",
    trigger: "webhook",
    dueAt: new Date().toISOString(),
  };
  const trigger = await insertMessage(f.db, {
    orgId: f.org.id,
    channelId,
    author: { type: "person", userId },
    body: "do it on my Mac",
    ...(opts.routine ? { meta: { background: true, routineBrief } } : {}),
  });
  const [run] = await f.db
    .insert(schema.agentRuns)
    .values({
      orgId: f.org.id,
      agentId,
      channelId,
      threadRootId: trigger.id,
      triggerMessageId: trigger.id,
      trigger: "mention",
      hop: 1,
      status: "running",
      background: opts.routine === true,
    })
    .returning();
  if (!run) throw new Error("failed to create run");
  return {
    db: f.db,
    orgId: f.org.id,
    agentId,
    runId: run.id,
    channelId,
    threadRootId: trigger.id,
    triggerMessageId: trigger.id,
  };
}

async function personalWorkspace() {
  const computers = new Map<string, ReturnType<typeof fakeDesktop>>();
  const hub: MachineCaller = {
    status: async (id) => computers.get(id)?.hub.status(id) ?? null,
    async call(id, request, options) {
      const computer = computers.get(id);
      if (!computer) throw new Error("Wrong computer");
      return computer.hub.call(id, request, options);
    },
  };
  const apps = createPersonAppsToolSource({ machines: { hub }, enabled: true });
  const desktop = createDesktopToolSource({ machines: { hub } });
  f = await setup({ toolSources: [apps, desktop] });
  await ensureRightHand(f.db, f.org.id);
  const doug = await rightHandId(f.db, f.org.id);
  if (!doug) throw new Error("Right hand missing");
  await f.db.update(schema.agents).set({ approvalsLevel: "never" }).where(eq(schema.agents.id, doug));
  const owner = await makeRunCtx(doug, f.owner.id);
  const admin = await addMember(f.db, f.org.id, "admin", "Admin Two");
  const teammate = await makeRunCtx(doug, admin.id);
  const tools = f.tools as NonNullable<Fixture["tools"]>;
  async function add(name: string, kind: "connected" | "host" | "managed", userId = f.owner.id) {
    const { machineId } = await pairMachine(f, userId, f.org.id, { name, os: "darwin" });
    await f.db.update(schema.machines).set({ kind, audienceMode: "everyone" }).where(eq(schema.machines.id, machineId));
    const fake = fakeDesktop({ machineId, orgId: f.org.id });
    fake.s.status = {
      name,
      kind,
      os: "darwin",
      protocol: PERSON_APPS_PROTOCOL,
      pairedByUserId: userId,
      access: { folders: [], tools: { claude: false, codex: false, commands: false, desktop: true } },
      executors: {
        desktopUse: { available: true, ...(kind === "host" ? { code: "personal_desktop_opted_in" } : {}) },
        apps: { available: true, code: "apps_opted_in" },
      },
    };
    fake.s.respond = (request) =>
      request.op === "apps.run" ? { ok: true, data: { apps: [{ name: "Notes" }] } } : undefined;
    computers.set(machineId, fake);
    return { ...fake, machineId };
  }
  const list = (ctx: ToolContext) =>
    tools.invoke(ctx, { toolUseId: crypto.randomUUID(), name: "apps_list", input: {} });
  return { owner, admin, teammate, add, list, tools, apps, desktop, doug };
}

describe("Fase 5B: Direct VPS -> Mac bridge", () => {
  test("the right hand without a machine only uses an unambiguous opted-in computer paired by its DM owner", async () => {
    const { owner, teammate, admin, add, list, apps, doug } = await personalWorkspace();
    const other = await add("Other Mac", "connected", admin.id);
    expect(await apps.tools(owner)).toEqual([]);
    const personal = await add("Owner Mac", "connected");
    const legacy = await add("Old Mac", "connected");
    const opted = legacy.s.status;
    legacy.s.status = { ...opted, executors: { apps: { available: true } } };
    expect(await list(owner)).toMatchObject({
      type: "result",
      output: { content: expect.stringContaining("Owner Mac") },
    });
    const seat = await seatOf(f.db, f.org.id, f.owner.id, false);
    expect(seat).not.toBeNull();
    expect(personal.calls).toMatchObject([{ op: "apps.run", command: "list-apps", agent: { id: seat?.id } }]);
    expect(other.calls).toEqual([]);
    expect(await list(teammate)).toMatchObject({
      type: "result",
      output: { content: expect.stringContaining("Other Mac") },
    });
    expect(other.calls).toHaveLength(1);
    for (const ctx of [
      await makeRunCtx(doug, f.owner.id, { channelId: f.general.id }),
      await makeRunCtx(doug, f.owner.id, { routine: true }),
    ]) {
      expect(await apps.tools(ctx)).toEqual([]);
    }
    await grantScopes(f.db, f.org.id, f.agent.id, [
      { connectionId: null, scope: DESKTOP_SCOPE },
      { connectionId: null, scope: SANDBOX_SCOPE },
    ]);
    expect(await apps.tools(await makeRunCtx(f.agent.id, f.owner.id))).toEqual([]);
    legacy.s.status = opted;
    expect(await apps.tools(owner)).toEqual([]);
    expect(await list(owner)).toMatchObject({ type: "result", output: { isError: true } });
    for (const patch of [
      { online: false },
      { paused: { until: null, timezone: null } },
      { protocol: PERSON_APPS_PROTOCOL - 1 },
    ]) {
      legacy.s.status = { ...opted, ...patch };
      expect(await apps.tools(owner)).toHaveLength(3);
      expect(await list(owner)).toMatchObject({
        type: "result",
        output: { content: expect.stringContaining("Owner Mac") },
      });
    }
    expect(personal.calls).toHaveLength(4);
    expect(legacy.calls).toEqual([]);
  });

  test("Doug on a one-user host keeps the workspace seat but only its interactive owner may use apps", async () => {
    const { owner, teammate, add, list, apps, doug } = await personalWorkspace();
    const host = await add("Local Mac", "host");
    expect(await apps.tools(teammate)).toEqual([]);
    expect(await apps.tools(await makeRunCtx(doug, f.owner.id, { routine: true }))).toEqual([]);
    expect(await list(owner)).toMatchObject({
      type: "result",
      output: { content: expect.stringContaining("Local Mac") },
    });
    const seat = await seatOf(f.db, f.org.id, SHARED_SEAT, false);
    expect(seat).not.toBeNull();
    expect(host.calls).toMatchObject([{ op: "apps.run", command: "list-apps", agent: { id: seat?.id } }]);
    const second = await add("Paired Mac", "connected");
    expect(await apps.tools(owner)).toEqual([]);
    second.s.status = { ...second.s.status, executors: { apps: { available: false } } };
    expect(await apps.tools(owner)).toHaveLength(3);
    const managed = await add("Managed Mac", "managed");
    expect(await apps.tools(owner)).toEqual([]);
    expect(managed.calls).toEqual([]);
    expect(second.calls).toEqual([]);
    expect(host.calls).toHaveLength(1);
  });

  test("a local Mac desktop is never an isolated desktop, by default or by name", async () => {
    const { owner, teammate, tools, desktop, add, doug } = await personalWorkspace();
    const host = await add("Local Mac", "host");
    host.s.status = {
      ...host.s.status,
      executors: { ...host.s.status.executors, apps: { available: false, code: "apps_disabled" } },
    };
    const opted = host.s.status;
    const steps = [{ do: "press", key: "tab" }];
    const invoke = (ctx: ToolContext, computer?: string) =>
      tools.invoke(ctx, {
        toolUseId: crypto.randomUUID(),
        name: "desktop_do",
        input: { steps, ...(computer ? { computer } : {}) },
      });
    const routine = await makeRunCtx(doug, f.owner.id, { routine: true });
    for (const computer of [undefined, "Local Mac"]) {
      for (const denied of [teammate, routine]) {
        expect(await desktop.tools(denied)).toEqual([]);
        expect(await invoke(denied, computer)).toMatchObject({ type: "result", output: { isError: true } });
      }
      const card = await invoke(owner, computer);
      if (card.type !== "approval") throw new Error(`Missing host Mac card: ${JSON.stringify(card)}`);
      expect(card.approval).toMatchObject({
        params: { personalMachineId: host.machineId, steps },
        approveAlways: null,
        approvers: { userIds: [f.owner.id], required: true, personal: true },
      });
      expect(host.calls).toEqual([]);
      await decideApproval(f, f.owner.id, f.org.id, card.approval.id, { decision: "approve" });
      const [approved] = await f.db.select().from(schema.approvals).where(eq(schema.approvals.id, card.approval.id));
      if (!approved) throw new Error("Missing host approval");
      if (!computer)
        host.s.status = {
          ...opted,
          executors: { desktopUse: { available: true }, apps: { available: true, code: "apps_opted_in" } },
        };
      const result = await tools.executeApproved(owner, approved);
      if (!computer) {
        expect(result.isError).toBe(true);
        expect(await desktop.tools(owner)).toEqual([]);
        host.s.status = opted;
      } else expect(result.isError).toBeUndefined();
    }
    expect(host.calls.filter((rpc) => rpc.op === "desktop.act")).toHaveLength(1);
    const planIds = new Set(
      host.calls
        .filter((rpc) => rpc.op.startsWith("desktop."))
        .map((rpc) => ("planId" in rpc ? rpc.planId : undefined)),
    );
    expect(planIds.size).toBe(1);
    expect([...planIds][0]).toMatch(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
    for (const patch of [{ kind: "managed" }, { mode: "system" as const }, { pairedByUserId: null }]) {
      host.s.status = { ...opted, ...patch };
      expect(await desktop.tools(owner)).toEqual([]);
    }
    host.s.status = opted;
    await f.db.update(schema.machines).set({ pairedByUserId: null }).where(eq(schema.machines.id, host.machineId));
    expect(await desktop.tools(owner)).toEqual([]);
    expect(await invoke(owner)).toMatchObject({ type: "result", output: { isError: true } });
    expect(host.calls.filter((rpc) => rpc.op === "desktop.act")).toHaveLength(1);
  });

  test("Right Hand (@doug) is unlocked on connected Mac for authorized personal seats and blocks SHARED_SEAT & unauthorized users", async () => {
    f = await setup({ machines: true, reply: () => ({ chunks: ["ok"] }) });
    const hub = f.machineHub as MachineHub;
    await ensureRightHand(f.db, f.org.id);
    const [doug] = await f.db
      .select()
      .from(schema.agents)
      .where(and(eq(schema.agents.orgId, f.org.id), eq(schema.agents.builtin, RIGHT_HAND)));
    if (!doug) throw new Error("right hand missing");

    const teammate = await addMember(f.db, f.org.id, "member", "Bob");

    // Pair owner's personal Mac (`kind: "connected", os: "darwin"`, owner-only by default).
    const paired = await pairMachine({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, { name: "Alice MacBook" });
    await f.db
      .update(schema.machines)
      .set({ kind: "connected", os: "darwin", audienceMode: "owner", access: MAC_ACCESS as never })
      .where(eq(schema.machines.id, paired.machineId));
    const runner = fakeRunner(hub, {
      exec: () => ({ exitCode: 0, stdout: "darwin-ok\n", stderr: "" }),
      accessRequest: () => ({ requestId: "req-1", status: "pending" }),
    });
    await runner.hello(paired.token, { os: "darwin", access: MAC_ACCESS });

    // 1. Owner's interactive DM run gets their personal seat on the connected Mac.
    const ownerCtx = await makeRunCtx(doug.id, f.owner.id);
    const ownerScope = await machineScope(hub, ownerCtx, paired.machineId);
    const ownerSeat = await seatOf(f.db, f.org.id, f.owner.id, false);
    if (!ownerSeat) throw new Error("owner seat missing");
    expect(ownerScope.id).toBe(ownerSeat.id);

    // 2. Unauthorized teammate is refused on the owner-only Mac.
    const bobCtx = await makeRunCtx(doug.id, teammate.id);
    await expect(machineScope(hub, bobCtx, paired.machineId)).rejects.toThrow();

    // 3. Routine run is refused (no interactive person).
    const routineCtx = await makeRunCtx(doug.id, f.owner.id, { routine: true });
    await expect(machineScope(hub, routineCtx, paired.machineId)).rejects.toThrow();

    // 4. Granting Bob access in `audienceUserIds` unlocks Bob's own personal seat on the Mac.
    await f.db
      .update(schema.machines)
      .set({ audienceMode: "people", audienceUserIds: [teammate.id] })
      .where(eq(schema.machines.id, paired.machineId));
    const bobScope = await machineScope(hub, bobCtx, paired.machineId);
    const bobSeat = await seatOf(f.db, f.org.id, teammate.id, false);
    if (!bobSeat) throw new Error("bob seat missing");
    expect(bobScope.id).toBe(bobSeat.id);
    expect(bobScope.id).not.toBe(ownerScope.id);

    // 5. SHARED_SEAT is hard-blocked by MachineHub on connected personal machines.
    const sharedSeat = await seatOf(f.db, f.org.id, SHARED_SEAT, true);
    if (!sharedSeat) throw new Error("shared seat missing");
    await expect(
      hub.call(paired.machineId, {
        op: "exec",
        command: "whoami",
        timeoutSeconds: 10,
        stream: false,
        agent: { id: sharedSeat.id, handle: "doug", name: "Doug (shared)" },
      }),
    ).rejects.toThrow(/person's own place|Not done/i);

    // 6. request_folder_access forwards `computer` to the Mac with owner's seat.
    await grantScopes(f.db, f.org.id, doug.id, [{ connectionId: null, scope: SANDBOX_SCOPE }]);
    const tools = f.tools as NonNullable<Fixture["tools"]>;
    const reqRes = await tools.invoke(ownerCtx, {
      toolUseId: "tu-folder",
      name: "request_folder_access",
      input: { path: "/Users/alice/Projects", reason: "Check logs", computer: "Alice MacBook" },
    });
    expect(reqRes.type).toBe("result");
    if (reqRes.type === "result") expect(reqRes.output.isError).toBeUndefined();
    const accessReq = runner.sent.find(
      (frame): frame is RequestFrame => frame.type === "request" && frame.op === "access.request",
    );
    expect(accessReq).toBeDefined();
    expect(accessReq?.agent?.id).toBe(ownerScope.id);
  });

  test("mac_* tools enforce device access, per-app AppleScript approvals, untrustedBlock, and audit_log", async () => {
    const sent: MachineRequest[] = [];
    let macStatus: MachineStatus | null = null;
    const fakeHub: MachineCaller = {
      async status(id) {
        return macStatus && macStatus.id === id ? macStatus : null;
      },
      async call(_id, req) {
        const r = req as MachineRequest;
        sent.push(r);
        switch (r.op) {
          case "mac.open_app":
            return { opened: true, app: r.app } as never;
          case "mac.run_shortcut":
            return { output: "Shortcut done: 42" } as never;
          case "mac.applescript":
            return { output: "Inbox has 3 unread" } as never;
          case "mac.clipboard_read":
            return { text: "copied secret link" } as never;
          case "mac.clipboard_write":
            return { bytes: Buffer.byteLength(r.text, "utf8") } as never;
          default:
            throw new Error(`unexpected op ${r.op}`);
        }
      },
    };

    const macSource = createMacToolSource({ machines: { hub: fakeHub } });
    f = await setup({ toolSources: [macSource] });
    await grantScopes(f.db, f.org.id, f.agent.id, [{ connectionId: null, scope: SANDBOX_SCOPE }]);

    const teammate = await addMember(f.db, f.org.id, "member", "Eve");
    const paired = await pairMachine({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, { name: "Studio Mac" });
    await f.db
      .update(schema.machines)
      .set({ kind: "connected", os: "darwin", audienceMode: "owner", access: MAC_ACCESS as never })
      .where(eq(schema.machines.id, paired.machineId));
    macStatus = {
      id: paired.machineId,
      orgId: f.org.id,
      name: "Studio Mac",
      kind: "connected",
      online: true,
      execAllowed: true,
      os: "darwin",
      protocol: MAC_AUTOMATION_PROTOCOL,
      executors: {},
      paused: null,
      access: MAC_ACCESS,
    };

    const tools = f.tools as NonNullable<Fixture["tools"]>;
    const ownerCtx = await makeRunCtx(f.agent.id, f.owner.id);
    const listed = await tools.list(ownerCtx);
    const macNames = listed
      .filter((t) => t.name.startsWith("mac_"))
      .map((t) => t.name)
      .sort();
    expect(macNames).toEqual(["mac_applescript", "mac_clipboard", "mac_open_app", "mac_run_shortcut"]);

    // 1. mac_open_app executes & writes audit_log.
    const opened = await tools.invoke(ownerCtx, {
      toolUseId: "tu-open",
      name: "mac_open_app",
      input: { app: "Notes", computer: "Studio Mac" },
    });
    expect(opened.type).toBe("result");
    if (opened.type === "result") expect(opened.output.isError).toBeUndefined();

    // 2. mac_run_shortcut wraps output in untrustedBlock.
    const shortcut = await tools.invoke(ownerCtx, {
      toolUseId: "tu-sc",
      name: "mac_run_shortcut",
      input: { name: "Daily Report", input: "today", computer: "Studio Mac" },
    });
    expect(shortcut.type).toBe("result");
    if (shortcut.type === "result") {
      expect(shortcut.output.content).toContain("<external_data");
      expect(shortcut.output.content).toContain("Shortcut done: 42");
    }

    // 3. mac_clipboard read runs unapproved & wraps output in untrustedBlock; write asks approval.
    const clipRead = await tools.invoke(ownerCtx, {
      toolUseId: "tu-clip-r",
      name: "mac_clipboard",
      input: { action: "read", computer: "Studio Mac" },
    });
    expect(clipRead.type).toBe("result");
    if (clipRead.type === "result") {
      expect(clipRead.output.content).toContain("<external_data");
      expect(clipRead.output.content).toContain("copied secret link");
    }

    const clipWrite = await tools.invoke(ownerCtx, {
      toolUseId: "tu-clip-w",
      name: "mac_clipboard",
      input: {
        action: "write",
        text: "new clipboard",
        computer: "Studio Mac",
        why: "Copy the verified invoice payment link onto the owner's Mac clipboard as requested.",
      },
    });
    expect(clipWrite).toMatchObject({ type: "approval" });

    // 4. mac_applescript requires approval and remembers strictly per target app.
    const asDef = listed.find((t) => t.name === "mac_applescript") as ToolDefinition;
    expect(asDef.sensitive).toBe(true);
    const kinds = await rememberKinds(
      asDef,
      { app: "Mail", script: 'tell application "Mail" to count messages' },
      { kind: "person", personId: f.owner.id },
      "risky",
    );
    expect(kinds).toEqual([{ tool: "mac_applescript", actions: ["app:mail"] }]);

    const asApproval = await tools.invoke(ownerCtx, {
      toolUseId: "tu-as",
      name: "mac_applescript",
      input: {
        app: "Mail",
        script: 'tell application "Mail" to count messages',
        computer: "Studio Mac",
        why: "Count unread messages in Apple Mail on Studio Mac so I can summarize today's inbox.",
      },
    });
    expect(asApproval).toMatchObject({ type: "approval" });

    // Directly executing mac_applescript after approval wraps output in untrustedBlock & audits.
    const asOut = await asDef.execute(
      { app: "Mail", script: 'tell application "Mail" to count messages', computer: "Studio Mac" },
      ownerCtx,
    );
    expect(asOut.isError).toBeUndefined();
    expect(asOut.content).toContain("<external_data");
    expect(asOut.content).toContain("Inbox has 3 unread");

    // 5. Unauthorized teammate is refused on owner-only Mac.
    const eveCtx = await makeRunCtx(f.agent.id, teammate.id);
    const eveRes = await tools.invoke(eveCtx, {
      toolUseId: "tu-eve",
      name: "mac_open_app",
      input: { app: "Notes", computer: "Studio Mac" },
    });
    expect(eveRes.type).toBe("result");
    if (eveRes.type === "result") expect(eveRes.output.isError).toBe(true);

    // Verify audit log entries were recorded.
    const audits = await f.db
      .select({ action: schema.auditLog.action })
      .from(schema.auditLog)
      .where(eq(schema.auditLog.orgId, f.org.id))
      .orderBy(desc(schema.auditLog.createdAt));
    const actions = audits.map((a) => a.action);
    expect(actions).toContain("mac.open_app");
    expect(actions).toContain("mac.run_shortcut");
    expect(actions).toContain("mac.applescript");
  });

  test("browser_* tools accept `computer` and route to connected Mac with device access enforcement", async () => {
    const calls: { machineId: string; req: MachineRequest }[] = [];
    let macStatus: MachineStatus | null = null;
    const fakeHub: MachineCaller = {
      async status(id) {
        return macStatus && macStatus.id === id ? macStatus : null;
      },
      async call(id, req) {
        const r = req as MachineRequest;
        calls.push({ machineId: id, req: r });
        if (r.op === "browser.batch") {
          return {
            answers: r.commands.map((c) => {
              if (c.command === "snapshot") {
                return {
                  success: true,
                  data: {
                    snapshot: '- heading "Mac Browser" [ref=e1]',
                    refs: { e1: { role: "heading", name: "Mac Browser" } },
                  },
                };
              }
              if (c.command === "get" && c.args?.[0] === "title") return { success: true, data: { title: "Example" } };
              return { success: true, data: { url: "https://example.com" } };
            }),
          } as never;
        }
        return {
          success: true,
          data: {
            snapshot: '- heading "Mac Browser" [ref=e1]',
            refs: { e1: { role: "heading", name: "Mac Browser" } },
            url: "https://example.com",
            title: "Example",
          },
        } as never;
      },
    };

    const browserSource = createBrowserToolSource({ machines: { hub: fakeHub } });
    f = await setup({ toolSources: [browserSource] });
    await grantScopes(f.db, f.org.id, f.agent.id, [{ connectionId: null, scope: BROWSER_SCOPE }]);

    const teammate = await addMember(f.db, f.org.id, "member", "Dan");
    const paired = await pairMachine({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, { name: "Office Mac" });
    await f.db
      .update(schema.machines)
      .set({ kind: "connected", os: "darwin", audienceMode: "owner", access: MAC_ACCESS as never })
      .where(eq(schema.machines.id, paired.machineId));
    macStatus = {
      id: paired.machineId,
      orgId: f.org.id,
      name: "Office Mac",
      kind: "connected",
      online: true,
      execAllowed: true,
      os: "darwin",
      protocol: MAC_AUTOMATION_PROTOCOL,
      executors: { browser: { available: true } },
      paused: null,
      access: MAC_ACCESS,
    };

    const tools = f.tools as NonNullable<Fixture["tools"]>;
    const ownerCtx = await makeRunCtx(f.agent.id, f.owner.id);
    // Browser tools are offered even though the agent has no own machineId, because Office Mac serves browser!
    const listed = await tools.list(ownerCtx);
    expect(listed.some((t) => t.name === "browser_read")).toBe(true);

    const readOk = await tools.invoke(ownerCtx, {
      toolUseId: "tu-br-ok",
      name: "browser_read",
      input: { computer: "Office Mac" },
    });
    expect(readOk.type).toBe("result");
    if (readOk.type === "result") {
      expect(readOk.output.isError).toBeUndefined();
      expect(readOk.output.content).toContain("Mac Browser");
    }
    expect(calls.some((c) => c.machineId === paired.machineId)).toBe(true);

    // Unauthorized teammate is refused.
    const danCtx = await makeRunCtx(f.agent.id, teammate.id);
    const readDenied = await tools.invoke(danCtx, {
      toolUseId: "tu-br-no",
      name: "browser_read",
      input: { computer: "Office Mac" },
    });
    expect(readDenied.type).toBe("result");
    if (readDenied.type === "result") expect(readDenied.output.isError).toBe(true);
  });

  test("desktop_* on connected Mac enforces strict owner-only access (blocks admin/teammate/routine), owner-only approval, and user_interrupted", async () => {
    let macStatus: MachineStatus | null = null;
    let interruptNext = false;
    const fakeHub: MachineCaller = {
      async status(id) {
        return macStatus && macStatus.id === id ? macStatus : null;
      },
      async call(_id, req) {
        const r = req as MachineRequest;
        if (interruptNext) {
          throw new MachineRequestError("user_interrupted", "Physical input detected");
        }
        if (r.op === "desktop.look") {
          return {
            snapshot: '- button "Save" [ref=e1]',
            refs: { e1: { role: "button", name: "Save" } },
            address: "desktop://notes/main",
            title: "Notes",
            screen: { width: 1440, height: 900 },
          } as never;
        }
        if (r.op === "desktop.act") {
          return {
            look: {
              snapshot: '- button "Saved" [ref=e2]',
              refs: { e2: { role: "button", name: "Saved" } },
              address: "desktop://notes/main",
              title: "Notes",
              screen: { width: 1440, height: 900 },
            },
          } as never;
        }
        if (r.op === "desktop.apps") return { apps: [{ id: "Notes", name: "Notes" }] } as never;
        throw new Error(`unexpected op ${r.op}`);
      },
    };

    const desktopSource = createDesktopToolSource({ machines: { hub: fakeHub } });
    f = await setup({ toolSources: [desktopSource] });
    await grantScopes(f.db, f.org.id, f.agent.id, [
      { connectionId: null, scope: DESKTOP_SCOPE },
      { connectionId: null, scope: SANDBOX_SCOPE },
    ]);

    const otherAdmin = await addMember(f.db, f.org.id, "admin", "Admin Two");
    const paired = await pairMachine({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, { name: "Owner Mac" });
    // Even if audienceMode is "everyone", Computer Use on a connected Mac is STRICTLY owner-only!
    await f.db
      .update(schema.machines)
      .set({ kind: "connected", os: "darwin", audienceMode: "everyone", access: MAC_ACCESS as never })
      .where(eq(schema.machines.id, paired.machineId));
    macStatus = {
      id: paired.machineId,
      orgId: f.org.id,
      name: "Owner Mac",
      kind: "connected",
      online: true,
      execAllowed: false, // macOS Computer Use does NOT require commands switch
      os: "darwin",
      protocol: MAC_DESKTOP_PROTOCOL,
      executors: { desktopUse: { available: true } },
      paused: null,
      access: { folders: [], tools: { claude: false, codex: false, commands: false, desktop: true } },
    };

    const tools = f.tools as NonNullable<Fixture["tools"]>;
    const ownerCtx = await makeRunCtx(f.agent.id, f.owner.id);
    const adminCtx = await makeRunCtx(f.agent.id, otherAdmin.id);
    const routineCtx = await makeRunCtx(f.agent.id, f.owner.id, { routine: true });

    // 1. Owner gets desktop_* tools; other admin and routines do NOT.
    expect(
      (await tools.list(ownerCtx))
        .filter((t) => t.name.startsWith("desktop_"))
        .map((t) => t.name)
        .sort(),
    ).toEqual(["desktop_do", "desktop_read", "desktop_screenshot"]);
    expect((await tools.list(adminCtx)).filter((t) => t.name.startsWith("desktop_"))).toEqual([]);
    expect((await tools.list(routineCtx)).filter((t) => t.name.startsWith("desktop_"))).toEqual([]);

    // 2. Owner can call desktop_read on their Mac.
    const readRes = await tools.invoke(ownerCtx, {
      toolUseId: "tu-dr",
      name: "desktop_read",
      input: { computer: "Owner Mac" },
    });
    expect(readRes.type).toBe("result");
    if (readRes.type === "result") {
      expect(readRes.output.isError).toBeUndefined();
      expect(readRes.output.content).toContain("<external_data");
      expect(readRes.output.content).toContain("Save");
    }

    // 3. desktop_do requires explicit owner-only approval with NO standing remember rule.
    const doDef = (await tools.list(ownerCtx)).find((t) => t.name === "desktop_do") as ToolDefinition;
    expect(doDef.sensitive).toBe(true);
    expect(
      await rememberKinds(
        doDef,
        { computer: "Owner Mac", steps: [{ do: "click", target: "e1" }] },
        { kind: "person", personId: f.owner.id },
        "risky",
      ),
    ).toEqual([]);

    const doApproval = await tools.invoke(ownerCtx, {
      toolUseId: "tu-dd",
      name: "desktop_do",
      input: {
        computer: "Owner Mac",
        steps: [{ do: "click", target: "e1" }],
        why: "Click the Save button in Notes on Owner Mac to persist the meeting draft we just reviewed.",
      },
    });
    expect(doApproval).toMatchObject({ type: "approval" });
    if (doApproval.type === "approval") {
      expect(doApproval.approval.approvers?.userIds).toEqual([f.owner.id]);
      expect(doApproval.approval.approvers?.required).toBe(true);
      expect(doApproval.approval.approvers?.personal).toBe(true);
    }

    // 4. Even if another admin directly invokes checkCall / desktop_do, it is refused strictly!
    expect(
      await doDef.checkCall?.({ computer: "Owner Mac", steps: [{ do: "click", target: "e1" }] }, adminCtx),
    ).toMatchObject({
      ok: false,
    });
    expect(
      await doDef.checkCall?.({ computer: "Owner Mac", steps: [{ do: "click", target: "e1" }] }, routineCtx),
    ).toMatchObject({
      ok: false,
    });

    // 5. Physical user interruption surfaces a clean pause explanation.
    interruptNext = true;
    const interrupted = await tools.invoke(ownerCtx, {
      toolUseId: "tu-int",
      name: "desktop_read",
      input: { computer: "Owner Mac" },
    });
    expect(interrupted.type).toBe("result");
    if (interrupted.type === "result") {
      expect(interrupted.output.isError).toBe(true);
      expect(interrupted.output.content).toContain("Paused immediately");
    }
  });

  test("desktop_do on a personal Mac keeps its owner card even at never; the isolated desktop does not", async () => {
    let mac: ReturnType<typeof fakeDesktop>;
    let isolated: ReturnType<typeof fakeDesktop>;
    const hub: MachineCaller = {
      status: async (id) => (await mac.hub.status(id)) ?? isolated.hub.status(id),
      call: async (id, request, options) => {
        const target = (await mac.hub.status(id)) ? mac : isolated;
        return target.hub.call(id, request, options);
      },
    };
    const source = createDesktopToolSource({ machines: { hub } });
    f = await setup({ toolSources: [source, createApprovalGrantToolSource({ pubsub: createMemoryPubSub() })] });
    const personal = await pairMachine(f, f.owner.id, f.org.id, { name: "Owner Mac", os: "darwin" });
    const linux = await pairMachine(f, f.owner.id, f.org.id, { name: "Agent Linux", os: "linux" });
    mac = fakeDesktop({ machineId: personal.machineId, orgId: f.org.id });
    mac.s.status = { kind: "connected", name: "Owner Mac", os: "darwin", protocol: MAC_DESKTOP_PROTOCOL };
    isolated = fakeDesktop({ machineId: linux.machineId, orgId: f.org.id });
    await f.db
      .update(schema.agents)
      .set({ machineId: linux.machineId, approvalsLevel: "never" })
      .where(eq(schema.agents.id, f.agent.id));
    await grantScopes(f.db, f.org.id, f.agent.id, [
      { connectionId: null, scope: DESKTOP_SCOPE },
      { connectionId: null, scope: SANDBOX_SCOPE },
    ]);
    const tools = f.tools as NonNullable<Fixture["tools"]>;
    const ctx = await makeRunCtx(f.agent.id, f.owner.id);
    const steps = [{ do: "press", key: "tab" }];
    const own = await tools.invoke(ctx, { toolUseId: "own", name: "desktop_do", input: { steps } });
    expect(own.type).toBe("result");
    expect(isolated.calls.some((request) => request.op === "desktop.act")).toBe(true);
    const input = { steps, computer: "Owner Mac" };
    const request = await tools.invoke(ctx, { toolUseId: "personal", name: "desktop_do", input });
    if (request.type !== "approval") throw new Error("Missing Mac card");
    expect(request.approval).toMatchObject({
      params: { personalMachineId: personal.machineId },
      approveAlways: null,
      approvers: { userIds: [f.owner.id], required: true, personal: true },
    });
    const direct = (await source.tools(ctx)).find((tool) => tool.name === "desktop_do");
    expect(await direct?.execute(input, ctx)).toMatchObject({ isError: true });
    const voice = await makeRunCtx(f.agent.id, f.owner.id, { channelId: ctx.channelId });
    await f.db
      .update(schema.messages)
      .set({ meta: { via: "call", liveSessionId: crypto.randomUUID() } })
      .where(eq(schema.messages.id, voice.triggerMessageId));
    const id = request.approval.id;
    const result = await tools.invoke(voice, {
      toolUseId: "decide",
      name: "decide_approvals",
      input: { decision: "approve", approvals: [id], next_too: true },
    });
    expect(result).toMatchObject({ type: "result", output: { data: { decided: 0 } } });
    expect(await decideApprovals(f, f.owner.id, f.org.id, { ids: [id], decision: "approve" })).toEqual({
      approvals: [],
      skipped: [id],
    });
    expect(mac.calls).toEqual([]);
    await decideApproval(f, f.owner.id, f.org.id, id, { decision: "approve" });
    const [approved] = await f.db.select().from(schema.approvals).where(eq(schema.approvals.id, id));
    if (!approved) throw new Error("Missing approval");
    expect((await tools.executeApproved(ctx, approved)).isError).toBeUndefined();
    expect(mac.calls.filter((rpc) => rpc.op === "desktop.act")).toHaveLength(1);
  });
});
