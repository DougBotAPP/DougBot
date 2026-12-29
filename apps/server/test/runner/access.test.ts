import { afterEach, expect, test } from "bun:test";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { MachineRequest, RunnerAccess } from "@dougbot/adapters/machine-protocol";
import {
  AccessRequests,
  addFolder,
  allowedFor,
  checkFolder,
  parseAgents,
  realFoldersFor,
  reduceAccess,
  refusedFolder,
  removeFolder,
  resolveAgentHandle,
  setFolderAgents,
  setTool,
  widens,
} from "../../runner/access";
import { ComputerUseStops } from "../../runner/computer-use";
import { RUNNER_CONTAINED_ENV } from "../../runner/contained";
import { type HandlerContext, handleRequest, type RequestScope } from "../../runner/handlers";
import { resolveInRoots } from "../../runner/paths";
import type { TaskManager } from "../../runner/tasks";
import { errorCode, removeDirs, tempDir } from "./helpers";

const dirs: string[] = [];
afterEach(() => removeDirs(dirs));

const posix = process.platform !== "win32";
const AGENT = { id: "0193aaaa-bbbb-7ccc-8ddd-eeeeffff0000", handle: "dev", name: "Dev" };
const OTHER = { id: "0193bbbb-bbbb-7ccc-8ddd-eeeeffff0000", handle: "ops", name: "Ops" };
const scope = (): RequestScope => ({ signal: new AbortController().signal, output: () => {} });

function setup(tools: Partial<RunnerAccess["tools"]> = {}) {
  const ws = tempDir("ws-");
  const granted = tempDir("grant-");
  const outside = tempDir("out-");
  dirs.push(ws, granted, outside);
  writeFileSync(path.join(granted, "report.md"), "granted");
  writeFileSync(path.join(outside, "secret.txt"), "nope");
  let access: RunnerAccess = {
    folders: [{ path: granted, agents: [AGENT.id] }],
    tools: { claude: false, codex: false, commands: true, ...tools },
  };
  let paused = false;
  const ctx: HandlerContext = {
    workspaceReal: ws,
    exec: true,
    token: "agm_x",
    access: () => access,
    paused: () => paused,
  };
  return {
    ws,
    granted,
    outside,
    ctx,
    setAccess: (a: RunnerAccess) => {
      access = a;
    },
    pause: (p: boolean) => {
      paused = p;
    },
  };
}

const read = (p: string, agent = AGENT): MachineRequest => ({ op: "read", path: p, maxBytes: 1000, agent });

test("pause, cancel and per-agent stop win over in-flight grants, even after an immediate resume", async () => {
  const requests: MachineRequest[] = [
    { op: "apps.run", agent: AGENT, command: "list-apps", args: [] },
    { op: "desktop.look", agent: AGENT },
    { op: "desktop.apps", agent: AGENT },
    { op: "desktop.capture", agent: AGENT },
  ];
  for (const request of requests) {
    const { ctx, pause } = setup({ desktop: true });
    let revision = 0;
    const stops = new ComputerUseStops();
    ctx.computerUse = stops;
    ctx.personalControlRevision = () => revision;
    const controller = new AbortController();
    const start = () => errorCode(() => handleRequest(ctx, request, { ...scope(), signal: controller.signal }));
    const pending = start();
    pause(true);
    expect(await pending).toBe("paused");
    pause(false);
    const interrupted = start();
    revision++;
    expect(await interrupted).toBe("paused");
    const stopped = start();
    stops.stop(AGENT.id);
    expect(await stopped).toBe("not_allowed");
    ctx.computerUse = undefined;
    const aborted = start();
    controller.abort();
    expect(await aborted).toBe("internal");
  }
});

test("apps.run skips unused folder grants and workspace resolution while enforcing opt-in", async () => {
  const { ctx } = setup();
  let accessCalls = 0;
  ctx.access = () => {
    accessCalls++;
    return {
      folders: [{ path: "/nonexistent/grant", agents: [AGENT.id] }],
      tools: { claude: false, codex: false, commands: true },
    };
  };
  ctx.workspaceReal = path.join(ctx.workspaceReal, "missing-workspace-parent", "ws");
  ctx.personalAppsAllowed = () => true;
  let ran = false;
  ctx.apps = {
    run: async () => {
      ran = true;
      return { ok: true, data: { apps: [] } };
    },
  } as unknown as HandlerContext["apps"];
  expect(await handleRequest(ctx, { op: "apps.run", agent: AGENT, command: "list-apps", args: [] }, scope())).toEqual({
    ok: true,
    data: { apps: [] },
  });
  expect(ran).toBe(true);
  expect(accessCalls).toBe(0);
});

test("access: relative paths stay in the agent's folder; absolute ones only inside its allowed folders", async () => {
  const { ctx, granted, outside } = setup();
  const write = {
    op: "write" as const,
    path: "notes.txt",
    base64: Buffer.from("mine").toString("base64"),
    agent: AGENT,
  };
  expect(await handleRequest(ctx, write, scope())).toEqual({ size: 4 });
  expect(await handleRequest(ctx, read("notes.txt"), scope())).toMatchObject({ size: 4 });

  // Inside the allowed folder: read, write, list (entries come back absolute).
  const r = (await handleRequest(ctx, read(path.join(granted, "report.md")), scope())) as { base64: string };
  expect(Buffer.from(r.base64, "base64").toString()).toBe("granted");
  await handleRequest(
    ctx,
    {
      op: "write",
      path: path.join(granted, "new", "out.txt"),
      base64: Buffer.from("x").toString("base64"),
      agent: AGENT,
    },
    scope(),
  );
  const listed = (await handleRequest(ctx, { op: "list", path: granted, depth: 2, agent: AGENT }, scope())) as {
    entries: { path: string }[];
  };
  expect(listed.entries.map((e) => e.path)).toContain(path.join(granted, "new", "out.txt").split(path.sep).join("/"));

  // Outside every allowed folder, '..' out of one, or another agent's grant: not allowed.
  expect(await errorCode(() => handleRequest(ctx, read(path.join(outside, "secret.txt")), scope()))).toBe(
    "not_allowed",
  );
  expect(
    await errorCode(() => handleRequest(ctx, read(`${granted}/../${path.basename(outside)}/secret.txt`), scope())),
  ).toBe("not_allowed");
  expect(await errorCode(() => handleRequest(ctx, read(path.join(granted, "report.md"), OTHER), scope()))).toBe(
    "not_allowed",
  );
  // Relative paths still can't leave the agent's folder.
  expect(await errorCode(() => handleRequest(ctx, read("../x"), scope()))).toBe("outside_workspace");
});

test("access: a mission's work never writes in the person's project, nor in an allowed folder that holds it", async () => {
  const { ctx, granted } = setup();
  const site = path.join(granted, "site");
  mkdirSync(site);
  writeFileSync(path.join(site, "preco.js"), "de antes");
  const held = { ...AGENT, readOnlyFolders: [site] };
  const write = (p: string, agent: typeof AGENT = held): MachineRequest => ({
    op: "write",
    path: p,
    base64: Buffer.from("x").toString("base64"),
    agent,
  });
  const exec = (command: string, cwd?: string): MachineRequest => ({
    op: "exec",
    command,
    timeoutSeconds: 10,
    stream: false,
    agent: held,
    ...(cwd ? { cwd } : {}),
  });
  const code = (req: MachineRequest) => errorCode(() => handleRequest(ctx, req, scope()));

  expect(await code(write(path.join(site, "preco.js")))).toBe("not_allowed");
  expect(await code(write(path.join(granted, "ao-lado.txt")))).toBe("not_allowed");
  expect(await code(exec("echo oi", site))).toBe("not_allowed");
  expect(await code(exec(`cd ${site} && git commit -am oi`))).toBe("not_allowed");
  // `run_code` writes a script and runs it: the folder is named inside.
  await handleRequest(
    ctx,
    {
      ...write("run-1.sh"),
      base64: Buffer.from(`cd ${site}\necho oi > preco.js\n`).toString("base64"),
    } as MachineRequest,
    scope(),
  );
  expect(await code(exec("bash run-1.sh"))).toBe("not_allowed");
  expect(readFileSync(path.join(site, "preco.js"), "utf8")).toBe("de antes");
  // Reading it, and its own folder, stay; so does the folder for work that is no mission's.
  expect(await handleRequest(ctx, read(path.join(site, "preco.js"), held), scope())).toMatchObject({ size: 8 });
  expect(await handleRequest(ctx, write("copia.js"), scope())).toEqual({ size: 1 });
  expect(await handleRequest(ctx, write(path.join(site, "conversa.txt"), AGENT), scope())).toEqual({ size: 1 });

  // What a turn and a task may write in: nothing of the person's, unless the turn only reads.
  const grants: (string[] | undefined)[] = [];
  const took = async (...args: unknown[]) => {
    grants.push((args.find((a) => (a as { grants?: string[] })?.grants) as { grants?: string[] } | undefined)?.grants);
    return { taskId: "t" };
  };
  const working = {
    ...ctx,
    access: () => ({ ...ctx.access?.(), tools: { ...ctx.access?.().tools, claude: true } }) as RunnerAccess,
    tasks: { start: took } as unknown as TaskManager,
    brains: { turn: took } as unknown as HandlerContext["brains"],
  } as HandlerContext;
  const turn = (mode: "plan" | "work", agent: typeof AGENT = held) =>
    ({
      op: "brain.turn",
      kind: "claude_code",
      runId: "0193aaaa-0000-7000-8000-000000000001",
      session: { id: "0193aaaa-0000-7000-8000-000000000002", resume: false },
      system: "",
      prompt: "oi",
      mcp: { token: "t" },
      permissions: { mode },
      agent,
    }) as MachineRequest;
  for (const req of [turn("work"), turn("plan"), turn("work", AGENT)]) await handleRequest(working, req, scope());
  expect(grants).toEqual([[], [granted], [granted]]);
});

test.skipIf(!posix)("access: a symlink inside an allowed folder that points outside is refused", async () => {
  const { ctx, granted, outside } = setup();
  symlinkSync(outside, path.join(granted, "escape"));
  symlinkSync(path.join(outside, "secret.txt"), path.join(granted, "file-link"));
  expect(await errorCode(() => handleRequest(ctx, read(path.join(granted, "escape", "secret.txt")), scope()))).toBe(
    "not_allowed",
  );
  expect(await errorCode(() => handleRequest(ctx, read(path.join(granted, "file-link")), scope()))).toBe("not_allowed");
  const planted = {
    op: "write" as const,
    path: path.join(granted, "escape", "planted.txt"),
    base64: Buffer.from("x").toString("base64"),
    agent: AGENT,
  };
  expect(await errorCode(() => handleRequest(ctx, planted, scope()))).toBe("not_allowed");
  // Listing the allowed folder skips the link that leaves it.
  const listed = (await handleRequest(ctx, { op: "list", path: granted, depth: 1, agent: AGENT }, scope())) as {
    entries: { path: string }[];
  };
  expect(listed.entries.some((e) => e.path.endsWith("/escape"))).toBe(false);
  expect(await errorCode(() => resolveInRoots([granted], path.join(granted, "escape")))).toBe("not_allowed");
});

test("tools: commands off refuses exec and shell tasks; Claude Code and Codex need their own switch", async () => {
  const { ctx, setAccess } = setup({ commands: false });
  const tasks = { start: async () => ({ taskId: "t" }) } as unknown as TaskManager;
  const withTasks = { ...ctx, tasks };
  expect(
    await errorCode(() =>
      handleRequest(ctx, { op: "exec", command: "echo hi", timeoutSeconds: 10, stream: false, agent: AGENT }, scope()),
    ),
  ).toBe("exec_disabled");
  const task = (executor: "shell" | "claude" | "codex"): MachineRequest => ({
    op: "task.start",
    taskId: "0193aaaa-0000-7000-8000-000000000001",
    executor,
    command: "echo hi",
    prompt: "do it",
    agent: AGENT,
  });
  expect(await errorCode(() => handleRequest(withTasks, task("shell"), scope()))).toBe("exec_disabled");
  expect(await errorCode(() => handleRequest(withTasks, task("claude"), scope()))).toBe("not_allowed");
  expect(await errorCode(() => handleRequest(withTasks, task("codex"), scope()))).toBe("not_allowed");
  const brain: MachineRequest = {
    op: "brain.turn",
    runId: "run-00000001",
    kind: "claude_code",
    session: { id: "0193aaaa-0000-7000-8000-000000000001", resume: false },
    system: "",
    prompt: "hi",
    agent: AGENT,
  } as unknown as MachineRequest;
  expect(await errorCode(() => handleRequest(ctx, brain, scope()))).toBe("not_allowed");

  setAccess({ folders: [], tools: { claude: true, codex: false, commands: false } });
  expect(await errorCode(() => handleRequest(withTasks, task("claude"), scope()))).toBe("ok");
  expect(await errorCode(() => handleRequest(withTasks, task("codex"), scope()))).toBe("not_allowed");
});

test("paused: new work is refused with `paused`; status and output still answer", async () => {
  const { ctx, pause } = setup();
  pause(true);
  const tasks = { status: () => ({ tasks: [] }) } as unknown as TaskManager;
  for (const req of [
    read("notes.txt"),
    { op: "list", path: "", depth: 1, agent: AGENT },
    { op: "exec", command: "echo hi", timeoutSeconds: 10, stream: false, agent: AGENT },
    { op: "write", path: "a.txt", base64: "", agent: AGENT },
  ] as MachineRequest[]) {
    expect(await errorCode(() => handleRequest(ctx, req, scope()))).toBe("paused");
  }
  expect(await handleRequest({ ...ctx, tasks }, { op: "task.status", agent: AGENT }, scope())).toEqual({ tasks: [] });
  pause(false);
  expect(await errorCode(() => handleRequest(ctx, { op: "list", path: "", depth: 1, agent: AGENT }, scope()))).toBe(
    "ok",
  );
});

test("system folders, the home itself and the runner's own folder can't be allowed", () => {
  const home = os.homedir();
  expect(refusedFolder("/", "/", { home })).toMatch(/system folder/);
  expect(refusedFolder(home, home, { home })).toMatch(/home folder/);
  expect(refusedFolder("/etc/ssh", "/etc/ssh", { home })).toMatch(/system folder/);
  expect(refusedFolder("/System/Library", "/System/Library", { home })).toMatch(/system folder/);
  expect(refusedFolder("/usr/local/lib", "/usr/local/lib", { home })).toMatch(/system folder/);
  // A symlink can't smuggle one in: the real path is checked too.
  expect(refusedFolder("/Users/me/link", "/etc", { home })).toMatch(/system folder/);
  expect(refusedFolder("/srv/r/home", "/srv/r/home", { home, runnerHome: "/srv/r/home" })).toMatch(/key/);
  expect(refusedFolder("/srv/r", "/srv/r", { home, runnerHome: "/srv/r/home" })).toMatch(/key/);
  expect(refusedFolder("/data", "/data", { home, workspace: "/data/agentes" })).toMatch(/every agent/);
  expect(refusedFolder(path.join(home, "Projects"), path.join(home, "Projects"), { home })).toBeNull();

  const ok = tempDir("proj-");
  dirs.push(ok);
  expect(checkFolder(ok)).toBe(ok);
  expect(() => checkFolder(path.join(ok, "missing"))).toThrow(/doesn't exist/);
  writeFileSync(path.join(ok, "file.txt"), "");
  expect(() => checkFolder(path.join(ok, "file.txt"))).toThrow(/not a folder/);
  if (posix) {
    try {
      checkFolder("/");
      throw new Error("allowed /");
    } catch (err) {
      expect((err as { code?: string }).code).toBe("invalid_path");
    }
  }
});

test("in the runner's box a folder that isn't there is one its owner hasn't shown to the box", () => {
  const was = process.env[RUNNER_CONTAINED_ENV];
  process.env[RUNNER_CONTAINED_ENV] = "1";
  try {
    const ok = tempDir("proj-");
    dirs.push(ok);
    expect(checkFolder(ok)).toBe(ok);
    expect(() => checkFolder(path.join(ok, "missing"))).toThrow(/isn't in this computer's box.*box allow <folder>/);
  } finally {
    if (was === undefined) delete process.env[RUNNER_CONTAINED_ENV];
    else process.env[RUNNER_CONTAINED_ENV] = was;
  }
});

test("access transforms: add merges, remove for one agent or all, set agents, tools", () => {
  const empty: RunnerAccess = { folders: [], tools: { claude: true, codex: true, commands: false } };
  let a = addFolder(empty, "/data/p", ["a1"]);
  a = addFolder(a, "/data/p", ["a2", "a1"]);
  expect(a.folders).toEqual([{ path: "/data/p", agents: ["a1", "a2"] }]);
  expect(allowedFor(a, "a1", "/data/p/src/x.ts")).toBe(true);
  expect(allowedFor(a, "a3", "/data/p/src/x.ts")).toBe(false);
  expect(allowedFor(a, "a1", "/data/px")).toBe(false);
  a = removeFolder(a, "/data/p", "a1");
  expect(a.folders).toEqual([{ path: "/data/p", agents: ["a2"] }]);
  a = setFolderAgents(a, "/data/p", ["a3"]);
  expect(a.folders[0]?.agents).toEqual(["a3"]);
  expect(setTool(a, "commands", true).tools.commands).toBe(true);
  expect(removeFolder(a, "/data/p").folders).toEqual([]);
  expect(empty.folders).toEqual([]); // never mutated
  expect(resolveAgentHandle([{ id: "a1", handle: "dev", name: "Dev" }], "@Dev")?.id).toBe("a1");
});

test("access.reduce from the site never widens", () => {
  const before: RunnerAccess = {
    folders: [
      { path: "/data/p", agents: ["a1", "a2"] },
      { path: "/data/q", agents: ["a1"] },
    ],
    tools: { claude: true, codex: false, commands: true },
  };
  const cases = [
    { removeFolder: { path: "/data/p", agentId: "a1" } },
    { removeFolder: { path: "/data/q" } },
    { removeFolder: { path: "/elsewhere" } },
    { disableTool: "commands" },
    // Attempts to widen are ignored.
    { disableTool: "codex" },
    { disableTool: "everything" },
    { removeFolder: { path: "/data/new", agentId: "a9" }, addFolder: { path: "/data/new" } },
    { enableTool: "codex", folders: [{ path: "/", agents: ["a1"] }] },
  ];
  for (const req of cases) {
    const after = reduceAccess(before, req as Parameters<typeof reduceAccess>[1]);
    expect(widens(after, before)).toBe(false);
  }
  expect(reduceAccess(before, { removeFolder: { path: "/data/p", agentId: "a1" } }).folders[0]).toEqual({
    path: "/data/p",
    agents: ["a2"],
  });
  expect(reduceAccess(before, { disableTool: "commands" }).tools).toEqual({
    claude: true,
    codex: false,
    commands: false,
  });
});

test("pending requests: kept 24 h, expired ones come out with their decision", () => {
  const home = tempDir("home-");
  dirs.push(home);
  let now = Date.parse("2026-10-17T10:00:00Z");
  const store = new AccessRequests(home, () => now);
  const r = store.add({
    requestId: "req-00000001",
    agent: { id: "a1", name: "Dev", handle: "dev" },
    path: "/data/p",
    reason: "tests",
  });
  expect(r.expiresAt).toBe("2026-10-18T10:00:00.000Z");
  // The same id again keeps the first.
  store.add({ requestId: "req-00000001", agent: { id: "a1", name: "Dev", handle: "dev" }, path: "/other", reason: "" });
  expect(new AccessRequests(home, () => now).list()).toHaveLength(1);
  now += 25 * 3600_000;
  expect(store.expire().map((x) => x.requestId)).toEqual(["req-00000001"]);
  expect(store.list()).toEqual([]);
  expect(store.undelivered()).toEqual([{ requestId: "req-00000001", decision: "expired" }]);
  store.delivered(["req-00000001"]);
  expect(store.undelivered()).toEqual([]);
});

test("the agents' list keeps what draws each bot on its desktop's wallpaper, checked and cut (doug-0163)", () => {
  const [ada, bad] = parseAgents([
    {
      id: "a",
      handle: "ada",
      name: "Ada",
      role: "x".repeat(500),
      rightHand: true,
      look: { color: "#ff5a8a", shape: "hexagono", extra: 1 },
    },
    { id: "b", handle: "bo", name: "Bo", role: 7, rightHand: "yes", look: { shape: 3 } },
  ]);
  expect(ada).toEqual({
    id: "a",
    handle: "ada",
    name: "Ada",
    role: "x".repeat(120),
    rightHand: true,
    look: { color: "#ff5a8a", shape: "hexagono" },
  });
  expect(bad).toEqual({ id: "b", handle: "bo", name: "Bo" });
});

test("AccessRequests.expire batch-partitions and saves once while keeping unexpired entries and MAX_REQUESTS cap", () => {
  const home = tempDir("access-expire-");
  dirs.push(home);
  let now = Date.parse("2026-10-17T10:00:00Z");
  const store = new AccessRequests(home, () => now);
  for (let i = 0; i < 30; i++) {
    store.add({
      requestId: `req-exp-${String(i).padStart(4, "0")}`,
      agent: { id: "a1", name: "Dev", handle: "dev" },
      path: `/data/p${i}`,
      reason: "test",
    });
  }
  now += 20 * 3600_000;
  store.add({
    requestId: "req-keep-0001",
    agent: { id: "a1", name: "Dev", handle: "dev" },
    path: "/data/keep",
    reason: "fresh",
  });
  now += 5 * 3600_000;
  const expired = store.expire();
  expect(expired).toHaveLength(30);
  expect(store.list().map((r) => r.requestId)).toEqual(["req-keep-0001"]);
  expect(store.undelivered()).toHaveLength(30);
  expect(store.undelivered().every((d) => d.decision === "expired")).toBe(true);
  // Persisted to disk cleanly in a fresh reader.
  const reloaded = new AccessRequests(home, () => now);
  expect(reloaded.list().map((r) => r.requestId)).toEqual(["req-keep-0001"]);
  expect(reloaded.undelivered()).toHaveLength(30);
});

test.skipIf(!posix)(
  "realFoldersFor resolves grants concurrently, preserves order, deduplicates symlinks, and skips vanished paths",
  async () => {
    const base = tempDir("realfolders-");
    dirs.push(base);
    const d1 = path.join(base, "one");
    const d2 = path.join(base, "two");
    const alias1 = path.join(base, "alias-one");
    mkdirSync(d1);
    mkdirSync(d2);
    symlinkSync(d1, alias1);
    const access: RunnerAccess = {
      folders: [
        { path: d1, agents: [AGENT.id] },
        { path: path.join(base, "missing"), agents: [AGENT.id] },
        { path: alias1, agents: [AGENT.id] },
        { path: d2, agents: [AGENT.id] },
        { path: d2, agents: [OTHER.id] },
      ],
      tools: { claude: false, codex: false, commands: true },
    };
    expect(await realFoldersFor(access, AGENT.id)).toEqual([d1, d2]);
  },
);
