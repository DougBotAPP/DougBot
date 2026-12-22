import { afterEach, describe, expect, test } from "bun:test";
import { DESKTOP_USE_PROTOCOL, type MachineRequest, PERSON_APPS_PROTOCOL } from "@dougbot/adapters";
import { eq, schema } from "@dougbot/db";
import {
  BROWSER_GUIDANCE,
  BROWSER_SCOPE,
  buildRunContext,
  computerControlsText,
  createBrowserToolSource,
  createDesktopToolSource,
  createPersonAppsToolSource,
  DESKTOP_SCOPE,
  decideApproval,
  describeCapabilities,
  desktopUseUnavailableText,
  devicesForRequester,
  devicesText,
  explicitPersonalBrowserRequest,
  grantScopes,
  insertMessage,
  type MachineCaller,
  type MachineStatus,
  machineDesktopUseStatus,
  machinePersonAppsStatus,
  PERSON_APPS_GUIDANCE,
  PERSON_BROWSER_DISCONNECTED_TEXT,
  PERSON_BROWSER_GUIDANCE,
  PERSON_BROWSER_PREFER_TEXT,
  personBrowserStatus,
  SANDBOX_SCOPE,
  setTabLink,
  type ToolContext,
} from "../src";
import { addMember, type Fixture, setup } from "./fixtures";
import { pairMachine } from "./machine-fixtures";

let f: Fixture;
afterEach(async () => {
  await f?.close();
  f = undefined as never;
});

const SNAPSHOT = {
  app: "Notepad",
  snapshot_id: "s9win",
  complete: true,
  tree: {
    role: "window",
    name: "notes.txt - Notepad",
    children: [{ role: "textfield", name: "Text Editor", ref_id: "@s9win:e1", value: "Hello" }],
  },
};

async function makeCtx(userId: string, body = "open Notepad on my Windows PC"): Promise<ToolContext> {
  const trigger = await insertMessage(f.db, {
    orgId: f.org.id,
    channelId: f.general.id,
    author: { type: "person", userId },
    body,
  });
  const [run] = await f.db
    .insert(schema.agentRuns)
    .values({
      orgId: f.org.id,
      agentId: f.agent.id,
      channelId: f.general.id,
      threadRootId: trigger.id,
      triggerMessageId: trigger.id,
      trigger: "mention",
      hop: 1,
      status: "running",
    })
    .returning();
  if (!run) throw new Error("failed to insert run");
  return {
    db: f.db,
    orgId: f.org.id,
    agentId: f.agent.id,
    runId: run.id,
    channelId: f.general.id,
    threadRootId: trigger.id,
    triggerMessageId: trigger.id,
  };
}

function multiHub(statuses: Map<string, MachineStatus>, responder?: (machineId: string, r: MachineRequest) => unknown) {
  const calls: { machineId: string; request: MachineRequest }[] = [];
  const hub: MachineCaller = {
    async status(id) {
      return statuses.get(id) ?? null;
    },
    async call(id, request) {
      calls.push({ machineId: id, request });
      return (responder?.(id, request) ?? { ok: true, data: {} }) as never;
    },
  };
  return { hub, calls };
}

describe("Windows paired PC with Linux main server", () => {
  async function connected(hub: MachineCaller, statuses: Map<string, MachineStatus>) {
    const appsSource = createPersonAppsToolSource({ machines: { hub }, enabled: true });
    f = await setup({ toolSources: [appsSource] });

    // Linux main server assigned to agent (system mode -> apps unavailable).
    const linux = await pairMachine({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, { name: "Linux Server" });
    await f.db
      .update(schema.machines)
      .set({
        os: "linux",
        kind: "host",
        executors: { mode: "system", apps: { available: false, code: "apps_own_users" } } as never,
      })
      .where(eq(schema.machines.id, linux.machineId));
    await f.db.update(schema.agents).set({ machineId: linux.machineId }).where(eq(schema.agents.id, f.agent.id));

    // Paired personal Windows PC (desktopUse unavailable, apps available).
    const win = await pairMachine({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, { name: "Escritório Windows" });
    await f.db
      .update(schema.machines)
      .set({
        os: "windows",
        kind: "connected",
        audienceMode: "owner",
        online: true,
        executors: {
          apps: { available: true },
          desktopUse: {
            available: false,
            code: "desktop_use_linux",
            reason: "Desktop use runs on Linux computers only",
          },
        } as never,
      })
      .where(eq(schema.machines.id, win.machineId));

    statuses.set(linux.machineId, {
      id: linux.machineId,
      orgId: f.org.id,
      name: "Linux Server",
      kind: "host",
      os: "linux",
      online: true,
      execAllowed: true,
      mode: "system",
      protocol: PERSON_APPS_PROTOCOL,
      access: { folders: [], tools: { claude: true, codex: true, commands: true, desktop: true } },
      executors: {
        mode: "system",
        desktopUse: { available: true },
        apps: { available: false, code: "apps_own_users", reason: "Agents work as their own users" },
      },
    });
    statuses.set(win.machineId, {
      id: win.machineId,
      orgId: f.org.id,
      name: "Escritório Windows",
      kind: "connected",
      os: "windows",
      online: true,
      execAllowed: true,
      protocol: PERSON_APPS_PROTOCOL,
      access: { folders: [], tools: { claude: true, codex: false, commands: true, browser: true, desktop: false } },
      executors: {
        apps: { available: true },
        desktopUse: { available: false, code: "desktop_use_linux", reason: "Desktop use runs on Linux computers only" },
      },
    });

    await grantScopes(f.db, f.org.id, f.agent.id, [
      { connectionId: null, scope: DESKTOP_SCOPE },
      { connectionId: null, scope: SANDBOX_SCOPE },
    ]);

    const ownerCtx = await makeCtx(f.owner.id);
    const tools = f.tools as NonNullable<Fixture["tools"]>;
    expect((await tools.list(ownerCtx)).filter((t) => t.name.startsWith("apps_"))).toEqual([]);
    const status = statuses.get(win.machineId);
    if (!status) throw new Error("Missing PC");
    status.executors.apps = { available: true, code: "apps_opted_in" };
    const offered = (await tools.list(ownerCtx))
      .filter((t) => t.name.startsWith("apps_"))
      .map((t) => t.name)
      .sort();
    expect(offered).toEqual(["apps_act", "apps_list", "apps_read"]);

    return { ownerCtx, tools, win, linux, status };
  }
  test("a delayed button stays read-only across complete, ambiguous and interrupted reads", async () => {
    const button = { role: "button", name: "Submit", ref_id: "@s9win:e2" };
    let n = 0;
    let mode = "late";
    function reply() {
      n++;
      if (mode === "permission") statuses.clear();
      const children =
        mode === "duplicate"
          ? [button, { ...button, ref_id: "@s9win:e3" }]
          : (mode === "late" || mode === "switch") && n === 1
            ? []
            : [{ ...button, enabled: mode !== "disabled" }];
      return {
        ok: true,
        data: {
          ...SNAPSHOT,
          window: { id: mode === "switch" && n > 1 ? "another" : "first" },
          complete: mode !== "partial",
          tree: { ...SNAPSHOT.tree, name: mode === "change" ? "Other" : "Form", children },
        },
      };
    }

    const statuses = new Map<string, MachineStatus>();
    const { hub, calls } = multiHub(statuses, (_id, r) => {
      if (r.op !== "apps.run") return undefined;
      if (r.command === "list-apps") return { ok: true, data: { apps: [{ name: "Notepad" }, { name: "Excel" }] } };
      if (r.command === "snapshot") return reply();
      return { ok: true, data: { action: r.command } };
    });

    const { ownerCtx, tools } = await connected(hub, statuses);
    const check = async (id: string) => {
      mode = id;
      n = 0;
      const r = await tools.invoke(ownerCtx, {
        toolUseId: id,
        name: "apps_read",
        input: { app: "Notepad", wait_for_button: { window: "Form", name: "Submit" } },
      });
      if (r.type !== "result") throw Error("expected a read");
      return r.output;
    };
    expect((await check("late")).content).toContain("One enabled");
    expect(n).toBe(2);
    expect((await check("switch")).content).toContain("Window changed");
    expect((await check("duplicate")).content).toContain("ambiguous");
    expect((await check("disabled")).isError).toBe(true);
    expect((await check("partial")).content).toContain("Incomplete");
    expect((await check("change")).content).toContain("Window changed");
    expect((await check("permission")).isError).toBe(true);
    expect(calls.every((c) => c.request.op === "apps.run" && c.request.command === "snapshot")).toBe(true);
  });

  test("apps_* targets the owner's paired Windows PC while keeping the Linux server as main computer", async () => {
    const statuses = new Map<string, MachineStatus>();
    const { hub, calls } = multiHub(statuses, (_id, r) => {
      if (r.op !== "apps.run") return undefined;
      if (r.command === "list-apps") return { ok: true, data: { apps: [{ name: "Notepad" }, { name: "Excel" }] } };
      if (r.command === "snapshot") return { ok: true, data: SNAPSHOT };
      return { ok: true, data: { action: r.command } };
    });

    const { ownerCtx, tools, win, linux } = await connected(hub, statuses);
    // Auto-selects the owner's paired Windows PC when omitted (Linux server stays main computer).
    const listed = await tools.invoke(ownerCtx, { toolUseId: "t1", name: "apps_list", input: {} });
    if (listed.type !== "result") throw new Error("expected result");
    expect(listed.output.isError).toBeFalsy();
    expect(listed.output.content).toContain("Escritório Windows");
    expect(listed.output.content).toContain("Notepad");
    expect(calls.at(-1)?.machineId).toBe(win.machineId);

    // Explicit `computer` targeting works for read + act + follow-up read on the same Windows PC.
    const read = await tools.invoke(ownerCtx, {
      toolUseId: "t2",
      name: "apps_read",
      input: { app: "Notepad", computer: "Escritório Windows" },
    });
    if (read.type !== "result") throw new Error("expected result");
    expect(read.output.content).toContain("Notepad on Escritório Windows");

    const acted = await tools.invoke(ownerCtx, {
      toolUseId: "t3",
      name: "apps_act",
      input: { do: "type", ref: "@s9win:e1", text: " world", why: "Type the requested text into the owner’s Notepad." },
    });
    if (acted.type !== "approval") throw new Error("expected owner approval");
    expect(calls).toHaveLength(2);
    await decideApproval(f, f.owner.id, f.org.id, acted.approval.id, { decision: "approve" });
    const [approved] = await f.db.select().from(schema.approvals).where(eq(schema.approvals.id, acted.approval.id));
    if (!approved) throw new Error("Missing approval");
    const output = await tools.executeApproved(ownerCtx, approved);
    expect(output.content).toContain("Done: type in Notepad");
    expect(output.content).toContain("Notepad on Escritório Windows");
    expect(calls.filter((c) => c.machineId === win.machineId).length).toBe(4);

    // Agent's main computer is still the Linux server.
    const [agentRow] = await f.db.select().from(schema.agents).where(eq(schema.agents.id, f.agent.id));
    expect(agentRow?.machineId).toBe(linux.machineId);

    // Unauthorized teammate cannot use owner's private Windows PC.
    const bob = await addMember(f.db, f.org.id, "member", "Bob");
    const bobCtx = await makeCtx(bob.id);
    const bobTools = (await tools.list(bobCtx)).filter((t) => t.name.startsWith("apps_"));
    expect(bobTools).toEqual([]);
  });

  test("desktopUse on Windows reports platform unavailability (not switched_off) and distinguishes PERSON_APPS_ENABLED", async () => {
    const statuses = new Map<string, MachineStatus>();
    const { hub } = multiHub(statuses);
    f = await setup();

    const win = await pairMachine({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, { name: "PC do Lucas" });
    statuses.set(win.machineId, {
      id: win.machineId,
      orgId: f.org.id,
      name: "PC do Lucas",
      kind: "connected",
      os: "windows",
      online: true,
      execAllowed: true,
      protocol: DESKTOP_USE_PROTOCOL,
      // Windows has desktop switch false, AND desktopUse.available=false.
      access: { folders: [], tools: { claude: false, codex: false, commands: true, desktop: false } },
      executors: {
        apps: { available: true },
        desktopUse: { available: false, code: "desktop_use_linux", reason: "Desktop use runs on Linux computers only" },
      },
    });

    const st = await machineDesktopUseStatus(hub, f.org.id, win.machineId);
    expect(st.available).toBe(false);
    if (st.available) throw new Error("expected unavailable");
    expect(st.code).toBe("not_ready");
    expect(st.os).toBe("windows");
    expect(st.appsAvailable).toBe(true);

    // Server has PERSON_APPS_ENABLED=false -> tells exact server setting + Chrome panel distinction.
    const textOff = desktopUseUnavailableText(st, { personAppsEnabled: false });
    expect(textOff).toContain("platform limitation, not a disabled toggle");
    expect(textOff).toContain("PERSON_APPS_ENABLED");
    expect(textOff).toContain("person_browser_*");
    expect(textOff).not.toContain("desktop is turned off");

    // Server has PERSON_APPS_ENABLED=true -> points agent directly to apps_* with computer name.
    const textOn = desktopUseUnavailableText(st, { personAppsEnabled: true });
    expect(textOn).toContain('apps_list / apps_read / apps_act with computer: "PC do Lucas"');
    expect(textOn).toContain("person_browser_*");

    // Verify desktop_read tool surfaces this exact message when targeting the Windows PC.
    await f.db
      .update(schema.machines)
      .set({ os: "windows", kind: "connected", online: true })
      .where(eq(schema.machines.id, win.machineId));
    await grantScopes(f.db, f.org.id, f.agent.id, [
      { connectionId: null, scope: DESKTOP_SCOPE },
      { connectionId: null, scope: SANDBOX_SCOPE },
    ]);
    const desktopSource = createDesktopToolSource({ machines: { hub }, personAppsEnabled: false });
    // Invoke desktop_read directly via the definition.
    const ctx = await makeCtx(f.owner.id);
    // Give agent a Linux home so desktop_read is listed, then call with computer: "PC do Lucas".
    const linux = await pairMachine({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, { name: "Linux" });
    await f.db.update(schema.agents).set({ machineId: linux.machineId }).where(eq(schema.agents.id, f.agent.id));
    statuses.set(linux.machineId, {
      id: linux.machineId,
      orgId: f.org.id,
      name: "Linux",
      kind: "host",
      os: "linux",
      online: true,
      execAllowed: true,
      mode: "system",
      protocol: DESKTOP_USE_PROTOCOL,
      access: { folders: [], tools: { claude: false, codex: false, commands: true, desktop: true } },
      executors: { desktopUse: { available: true } },
    });
    const readTool = (await desktopSource.tools(ctx)).find((t) => t.name === "desktop_read");
    if (!readTool) throw new Error("expected desktop_read");
    const out = await readTool.execute({ computer: "PC do Lucas" }, ctx);
    expect(out.isError).toBe(true);
    expect(out.content).toContain("platform limitation, not a disabled toggle");
    expect(out.content).toContain("PERSON_APPS_ENABLED");

    // Also verify machinePersonAppsStatus distinguishes outdated protocol vs ready.
    const appsOutdated = await machinePersonAppsStatus(hub, f.org.id, win.machineId);
    expect(appsOutdated).toMatchObject({ available: false, code: "outdated", machineName: "PC do Lucas" });
    statuses.set(win.machineId, {
      ...(statuses.get(win.machineId) as MachineStatus),
      protocol: PERSON_APPS_PROTOCOL,
    });
    const appsReady = await machinePersonAppsStatus(hub, f.org.id, win.machineId);
    expect(appsReady).toMatchObject({ available: true, machineName: "PC do Lucas", online: true });
  });

  test("computer_status and devicesText clearly distinguish local apps, visual desktop, PERSON_APPS_ENABLED, and Chrome panel", async () => {
    f = await setup();
    const linux = await pairMachine({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, { name: "Linux VPS" });
    await f.db.update(schema.agents).set({ machineId: linux.machineId }).where(eq(schema.agents.id, f.agent.id));

    const win = await pairMachine({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, { name: "PC Windows" });
    await f.db
      .update(schema.machines)
      .set({
        os: "windows",
        kind: "connected",
        online: true,
        lastSeenAt: new Date(),
        execAllowed: true,
        executors: {
          apps: { available: true },
          desktopUse: { available: false, code: "desktop_use_linux", reason: "Linux only" },
        } as never,
      })
      .where(eq(schema.machines.id, win.machineId));

    const ctx = await makeCtx(f.owner.id);

    // With PERSON_APPS_ENABLED=false and panel disconnected:
    const statusOff = await devicesForRequester(ctx, "", { personAppsEnabled: false });
    expect(statusOff.text).toContain("PC Windows");
    expect(statusOff.text).toContain("PERSON_APPS_ENABLED is off");
    expect(statusOff.text).toContain("not supported on Windows (platform limitation, not a disabled toggle)");
    expect(statusOff.text).toContain("Chrome via extension panel): disconnected");

    // With PERSON_APPS_ENABLED=true and panel connected:
    await setTabLink(f.db, {
      orgId: f.org.id,
      userId: f.owner.id,
      link: { linkId: "panel-123456", allowed: true, mode: "approve" },
    });
    const statusOn = await devicesForRequester(ctx, "", { personAppsEnabled: true });
    expect(statusOn.text).toContain('local apps: ready (apps_list / apps_read / apps_act with computer: "PC Windows")');
    expect(statusOn.text).toContain("Chrome via extension panel): connected");

    // Pure helper checks:
    expect(
      computerControlsText(
        {
          name: "WinPC",
          kind: "connected",
          os: "windows",
          access: null,
          executors: { apps: { available: true }, desktopUse: { available: false, code: "desktop_use_linux" } },
        },
        { personAppsEnabled: false },
      ),
    ).toContain("PERSON_APPS_ENABLED");

    // devicesText mentions Windows capability distinction:
    const prompt = devicesText({ computers: [{ name: "PC Windows", os: "windows" }], phones: [] });
    expect(prompt).toContain("visual desktop screen control (`desktop_*`) is not supported");
    expect(prompt).toContain("PERSON_APPS_ENABLED");
    expect(prompt).toContain("person_browser_*");
  });
});

describe("Personal browser prioritization and disconnected-panel guidance", () => {
  test("explicitPersonalBrowserRequest matches explicit personal browser tab asks and ignores generic or agent browser asks", () => {
    for (const yes of [
      "Leia a aba aberta no meu navegador",
      "Olha o que está na minha aba atual",
      "Acesse o meu Chrome e verifique o painel",
      "Read my open browser tab please",
      "Check what's in my personal browser",
      "Look at the tab I have open in Chrome",
    ]) {
      expect(explicitPersonalBrowserRequest(yes)).toBe(true);
    }
    for (const no of [
      "Abra https://example.com no navegador",
      "Use o seu navegador para pesquisar preços",
      "Open example.com in your browser",
      "Use the agent's browser to check the docs",
      "Abra o Excel no meu PC",
      "hi",
    ]) {
      expect(explicitPersonalBrowserRequest(no)).toBe(false);
    }
  });

  test("browser_read redirects to person_browser_* when panel is connected, and guides user when disconnected", async () => {
    const statuses = new Map<string, MachineStatus>();
    const { hub, calls } = multiHub(statuses);
    const browserSource = createBrowserToolSource({ machines: { hub }, pubsub: undefined });
    f = await setup({ toolSources: [browserSource] });

    const linux = await pairMachine({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, { name: "Linux Server" });
    await f.db.update(schema.agents).set({ machineId: linux.machineId }).where(eq(schema.agents.id, f.agent.id));
    statuses.set(linux.machineId, {
      id: linux.machineId,
      orgId: f.org.id,
      name: "Linux Server",
      kind: "host",
      os: "linux",
      online: true,
      execAllowed: true,
      mode: "system",
      protocol: PERSON_APPS_PROTOCOL,
      access: { folders: [], tools: { claude: false, codex: false, commands: true, browser: true } },
      executors: { browser: { available: true } },
    });
    await grantScopes(f.db, f.org.id, f.agent.id, [{ connectionId: null, scope: BROWSER_SCOPE }]);

    const tools = f.tools as NonNullable<Fixture["tools"]>;

    // 1. Disconnected panel + explicit personal browser request -> refuses agent browser and gives panel guidance.
    const ctxDisconnected = await makeCtx(f.owner.id, "Leia a aba aberta no meu navegador");
    const stOff = await personBrowserStatus(f.db, f.org.id, f.owner.id);
    expect(stOff).toMatchObject({ connected: false, reason: "panel_disconnected" });
    const outOff = await tools.invoke(ctxDisconnected, { toolUseId: "b1", name: "browser_read", input: {} });
    if (outOff.type !== "result") throw new Error("expected result");
    expect(outOff.output.isError).toBe(true);
    expect(outOff.output.content).toBe(PERSON_BROWSER_DISCONNECTED_TEXT);
    expect(calls).toHaveLength(0);

    // buildRunContext also injects disconnected panel guidance for the turn.
    const [runOff] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, ctxDisconnected.runId));
    if (!runOff) throw new Error("run missing");
    const builtOff = await buildRunContext(f.db, runOff, f.agent, { maxMessages: 10, toolsAvailable: true });
    expect(builtOff.system.map((s) => s.text).join("\n")).toContain(PERSON_BROWSER_DISCONNECTED_TEXT);

    // 2. Connected panel + explicit personal browser request -> redirects to person_browser_* without opening agent browser.
    await setTabLink(f.db, {
      orgId: f.org.id,
      userId: f.owner.id,
      link: { linkId: "panel-abcdef", allowed: true, mode: "approve" },
    });
    const stOn = await personBrowserStatus(f.db, f.org.id, f.owner.id);
    expect(stOn).toMatchObject({ connected: true });
    const outOn = await tools.invoke(ctxDisconnected, { toolUseId: "b2", name: "browser_read", input: {} });
    if (outOn.type !== "result") throw new Error("expected result");
    expect(outOn.output.isError).toBe(true);
    expect(outOn.output.content).toBe(PERSON_BROWSER_PREFER_TEXT);
    expect(calls).toHaveLength(0);

    // capabilities.ts guidance distinguishes browser_*, person_browser_*, and apps_*.
    const capText = describeCapabilities([
      { name: "browser_read", description: "", scope: BROWSER_SCOPE },
      { name: "person_browser_read", description: "", scope: BROWSER_SCOPE },
      { name: "apps_list", description: "", scope: DESKTOP_SCOPE },
    ]);
    expect(capText).toContain(BROWSER_GUIDANCE);
    expect(capText).toContain(PERSON_BROWSER_GUIDANCE);
    expect(capText).toContain(PERSON_APPS_GUIDANCE);
  });
});
