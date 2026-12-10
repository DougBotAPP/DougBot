import { afterEach, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { parseDevinLoginUrl, parseDevinStatus } from "../../runner/accounts";
import { type CodexBrainEvent, CodexThreads } from "../../runner/brain-codex";
import {
  devinConfig,
  devinMode,
  devinProblem,
  devinSessionKey,
  devinTurnEnv,
  isDevinBridge,
  runDevinTurn,
} from "../../runner/brain-devin";
import { parseDevinModels } from "../../runner/executors";
import type { Spawn } from "../../runner/scope-gate";
import { removeDirs, tempDir } from "./helpers";

const dirs: string[] = [];
afterEach(() => {
  delete process.env.FAKE_DEVIN_LOG;
  removeDirs(dirs);
});

const posix = process.platform !== "win32";
const FAKE = path.join(import.meta.dir, "fake-devin.mjs");
const RUN = "0193aaaa-0000-7000-8000-0000000000d1";
const SESSION = "0193cccc-0000-7000-8000-0000000000d1";
const ACCOUNT = "0193eeee-0000-7000-8000-0000000000d1";
const fakeSpawn: Spawn = ((_file, args, options) => spawn(process.execPath, [FAKE, ...args], options)) as Spawn;

const logOf = (file: string) =>
  readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));

function setup() {
  const root = tempDir("brain-devin-");
  dirs.push(root);
  const ws = path.join(root, "ws");
  const home = path.join(root, "home");
  const account = path.join(root, "account");
  for (const d of [ws, home, account]) mkdirSync(d, { recursive: true });
  const logFile = path.join(root, "log.jsonl");
  process.env.FAKE_DEVIN_LOG = logFile;
  const events: CodexBrainEvent[] = [];
  const sessions = new CodexThreads(path.join(root, "sessions.json"));
  const input = {
    runId: RUN,
    sessionId: SESSION,
    cwd: ws,
    system: "You are Dev.",
    prompt: "hi",
    mcp: { token: "t" },
    account: { id: ACCOUNT, home: account },
  };
  const opts = {
    sessions,
    emit: (e: CodexBrainEvent) => events.push(e),
    signal: new AbortController().signal,
    runnerHome: home,
    spawn: fakeSpawn,
    exitGraceMs: 200,
  };
  return { root, ws, account, logFile, events, sessions, input, opts };
}

test("the bridge, the modes and the config by profile", () => {
  expect(isDevinBridge("mcp__agenteschat_agentes__post_message")).toBe(true);
  expect(isDevinBridge("exec")).toBe(false);
  expect(devinMode("work", false)).toBe("bypass");
  expect(devinMode("plan", false)).toBe("ask");
  expect(devinMode("work", true)).toBe("ask");
  expect(devinConfig("work", false)).toEqual({ version: 1, auto_update: false });
  expect(devinConfig("work", true)).toMatchObject({
    subagents_enabled: false,
    permissions: { allow: ["mcp__agenteschat_agentes__*"], deny: expect.arrayContaining(["exec", "edit"]) },
  });
  expect(devinConfig("plan", false)).toMatchObject({ permissions: { deny: ["edit", "exec"] } });
  expect(devinSessionKey(SESSION, ACCOUNT, "/w")).toContain("/w");
});

test("the account's folders, never the person's own Devin", () => {
  const env = devinTurnEnv({
    inherited: { HOME: "/home/p", PATH: "/bin" },
    cwd: "/w",
    home: "/acct",
    platform: "linux",
  });
  expect(env.XDG_DATA_HOME).toBe("/acct");
  expect(env.XDG_CONFIG_HOME).toBe(path.join("/acct", "config"));
  expect(env.GH_CONFIG_DIR).toBe(path.join("/home/p", ".config", "gh"));
  expect(env.PWD).toBe("/w");
});

test("a problem is a plan's limit, a sign-in, or a failure", () => {
  expect(devinProblem("out of ACUs for this billing cycle")[0]).toEqual({ type: "limit" });
  expect(devinProblem("Not logged in")[0]).toMatchObject({ code: "not_logged_in" });
  expect(devinProblem("boom", true)[0]).toMatchObject({ code: "devin_failed", worked: true });
});

test("the CLI's models, its login address and its status", () => {
  expect(parseDevinModels('[{"uid":"swe-1-6-fast","display_name":"SWE-1.6 Fast"}]')).toEqual([
    { id: "swe-1-6-fast", label: "SWE-1.6 Fast" },
  ]);
  expect(parseDevinModels('{"models":[{"id":"opus"}]}')).toEqual([{ id: "opus" }]);
  expect(parseDevinModels("not json")).toEqual([]);
  expect(parseDevinLoginUrl("Open https://app.devin.ai/cli/auth?token_flow=manual&x=1 to sign in")).toBe(
    "https://app.devin.ai/cli/auth?token_flow=manual&x=1",
  );
  expect(parseDevinLoginUrl("https://evil.example/devin.ai")).toBeNull();
  expect(parseDevinStatus(1, "Not logged in", false)).toMatchObject({ loggedIn: false });
  expect(parseDevinStatus(0, "Logged in as a@b.c", true)).toMatchObject({ loggedIn: true });
});

test.skipIf(!posix)(
  "a work turn: bypass mode, our bridge, Devin's own tool on the transcript, the answer and its tokens",
  async () => {
    const { logFile, events, sessions, input, opts, account, ws } = setup();
    await runDevinTurn({ ...input, model: "opus" }, opts);
    expect(events.at(-1)).toEqual({ type: "done", text: "Done.", session: { id: SESSION } });
    expect(events).toContainEqual(
      expect.objectContaining({ type: "tool_call", name: "exec", input: { command: "ls" } }),
    );
    // Our bridge's call is the engine's to record.
    expect(events.some((e) => e.type === "tool_call" && e.name.includes("agenteschat"))).toBe(false);
    expect(events).toContainEqual(expect.objectContaining({ type: "usage", input: 700, output: 20, source: "plan" }));
    const log = logOf(logFile);
    const start = log.find((l) => l.start);
    expect(start.args).toEqual(["acp", "--process-model", "in-process", "--model", "opus"]);
    expect(start.dataHome).toBe(account);
    expect(start.config).toEqual({ version: 1, auto_update: false });
    const created = log.find((l) => l.method === "session/new");
    expect(created.params.cwd).toBe(ws);
    expect(created.params.mcpServers[0].name).toBe("agenteschat_agentes");
    expect(log.find((l) => l.method === "session/set_mode").params.modeId).toBe("bypass");
    // A new session's first prompt carries the context.
    expect(log.find((l) => l.method === "session/prompt" && l.text).text).toContain("You are Dev.");
    expect(sessions.get(devinSessionKey(SESSION, ACCOUNT, ws))).toBeTruthy();

    // The next turn loads it: the context isn't sent again, and the replayed history isn't this turn's.
    events.length = 0;
    await runDevinTurn({ ...input, prompt: "again" }, opts);
    expect(events.at(-1)).toMatchObject({ type: "done", text: "Done." });
    const second = logOf(logFile);
    expect(second.filter((l) => l.method === "session/load")).toHaveLength(1);
    const prompts = second.filter((l) => l.method === "session/prompt" && l.text);
    expect(prompts.at(-1).text).not.toContain("You are Dev.");
  },
  20_000,
);

test.skipIf(!posix)(
  "a chat turn stops at Devin's own tool; plan answers its permission requests with a refusal",
  async () => {
    const { logFile, events, input, opts } = setup();
    await runDevinTurn({ ...input, prompt: "OWNTOOL", chat: true }, opts);
    expect(events.at(-1)).toMatchObject({ type: "error", code: "tools_not_locked" });
    expect(logOf(logFile).find((l) => l.start).config).toMatchObject({ subagents_enabled: false });

    events.length = 0;
    await runDevinTurn({ ...input, sessionId: SESSION.replace(/1$/, "2"), prompt: "ASK", profile: "plan" }, opts);
    expect(events.at(-1)).toMatchObject({ type: "done", text: "Asked." });
    expect(logOf(logFile).find((l) => l.permissionAnswer).permissionAnswer).toEqual({
      outcome: { outcome: "selected", optionId: "reject" },
    });
  },
  20_000,
);

test.skipIf(!posix)(
  "a plan out of credits is its limit; a signed-out account is said so; a missing CLI is missing",
  async () => {
    const { events, input, opts, root } = setup();
    await runDevinTurn({ ...input, prompt: "LIMIT" }, opts);
    expect(events.slice(-2)).toMatchObject([{ type: "limit" }, { type: "error", code: "plan_limit" }]);
    events.length = 0;
    await runDevinTurn({ ...input, sessionId: SESSION.replace(/1$/, "3"), prompt: "AUTH" }, opts);
    expect(events.at(-1)).toMatchObject({ type: "error", code: "not_logged_in" });
    events.length = 0;
    const nowhere = ((_file, args, options) => spawn(path.join(root, "no-such-devin"), args, options)) as Spawn;
    await runDevinTurn(input, { ...opts, spawn: nowhere });
    expect(events).toEqual([expect.objectContaining({ type: "error", code: "devin_missing" })]);
  },
  20_000,
);
