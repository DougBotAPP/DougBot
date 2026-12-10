// A fake Devin CLI (`devin`) for runner tests, speaking the Agent Client Protocol on `devin acp` the way its session
// modes and options are listed (docs.devin.ai/cli). `--version` prints a version, `models list --format json` a list.
// Each start appends its argv, cwd, the env that matters and its config file to $FAKE_DEVIN_LOG (one JSON line), and so
// does each request it gets.
//
// Sessions are kept in its data folder (`XDG_DATA_HOME`): one that isn't there fails `session/load`. What the prompt
// says decides the turn: by default a paragraph, a shell call of its own, a call to our bridge and the answer, with
// tokens. "LIMIT": out of the plan's credits; "AUTH": not signed in; "ASK": a permission request for a command of its
// own, then the answer; "OWNTOOL": a tool of its own announced, waiting to be stopped.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const env = process.env;
const log = (entry) => {
  if (env.FAKE_DEVIN_LOG) appendFileSync(env.FAKE_DEVIN_LOG, `${JSON.stringify(entry)}\n`);
};

if (args[0] === "--version") {
  process.stdout.write("devin 2026.12.3 (abc1234)\n");
  process.exit(0);
}
if (args[0] === "models") {
  process.stdout.write(JSON.stringify([{ uid: "swe-1-6-fast", display_name: "SWE-1.6 Fast" }]));
  process.exit(0);
}
if (args[0] !== "acp") {
  process.stderr.write(`unknown command ${args[0]}\n`);
  process.exit(1);
}

const configFile = path.join(env.XDG_CONFIG_HOME ?? "", "devin", "config.json");
log({
  start: true,
  args,
  cwd: process.cwd(),
  dataHome: env.XDG_DATA_HOME ?? null,
  configHome: env.XDG_CONFIG_HOME ?? null,
  config: existsSync(configFile) ? JSON.parse(readFileSync(configFile, "utf8")) : null,
  ghConfig: env.GH_CONFIG_DIR ?? null,
});

const store = path.join(env.XDG_DATA_HOME || ".", "fake-devin-sessions.json");
const sessions = () => (existsSync(store) ? JSON.parse(readFileSync(store, "utf8")) : {});
const keep = (id) => {
  mkdirSync(path.dirname(store), { recursive: true });
  writeFileSync(store, JSON.stringify({ ...sessions(), [id]: true }));
};
const MODES = ["accept-edits", "smart", "ask", "plan", "bypass"].map((id) => ({ id, name: id }));
const modes = () => ({ currentModeId: "smart", availableModes: MODES });

let askId = 0;
const asked = new Map();
let running = null;
const send = (m) => process.stdout.write(`${JSON.stringify(m)}\n`);
const update = (sessionId, u) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: u } });
const ask = (method, params) =>
  new Promise((resolve) => {
    const id = `ask${++askId}`;
    asked.set(id, resolve);
    send({ jsonrpc: "2.0", id, method, params });
  });
const text = (t) => [{ type: "content", content: { type: "text", text: t } }];
const USAGE = { inputTokens: 700, outputTokens: 20, totalTokens: 720 };

async function prompt(id, params) {
  const sid = params.sessionId;
  const said = params.prompt.map((b) => b.text ?? "").join("");
  log({ method: "session/prompt", sessionId: sid, text: said });
  const cancelled = new Promise((resolve) => {
    running = { cancel: resolve };
  });
  const done = (stopReason, usage = USAGE) => {
    running = null;
    send({ jsonrpc: "2.0", id, result: { stopReason, usage } });
  };
  const fail = (code, message) => {
    running = null;
    send({ jsonrpc: "2.0", id, error: { code, message } });
  };
  if (said.includes("LIMIT")) return fail(-32603, "Internal error: out of ACUs for this billing cycle");
  if (said.includes("AUTH")) return fail(-32000, "Not logged in. Run devin auth login.");
  if (said.includes("OWNTOOL")) {
    update(sid, { sessionUpdate: "tool_call", toolCallId: "own", title: "exec", kind: "execute", status: "pending" });
    await cancelled;
    return done("cancelled");
  }
  if (said.includes("ASK")) {
    const answer = await ask("session/request_permission", {
      sessionId: sid,
      toolCall: { toolCallId: "call_ask", title: "exec", kind: "execute" },
      options: [
        { optionId: "once", kind: "allow_once", name: "Allow once" },
        { optionId: "reject", kind: "reject_once", name: "Reject" },
      ],
    });
    log({ permissionAnswer: answer });
    update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Asked." } });
    return done("end_turn");
  }
  update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Let me check. " } });
  update(sid, { sessionUpdate: "tool_call", toolCallId: "c1", title: "exec", kind: "execute", status: "pending" });
  update(sid, {
    sessionUpdate: "tool_call_update",
    toolCallId: "c1",
    status: "completed",
    rawInput: { command: "ls" },
    content: text("a.txt\n"),
  });
  update(sid, {
    sessionUpdate: "tool_call",
    toolCallId: "c2",
    title: "mcp__agenteschat_agentes__post_message",
    kind: "other",
    status: "pending",
  });
  update(sid, { sessionUpdate: "tool_call_update", toolCallId: "c2", status: "completed", content: text("ok") });
  update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done." } });
  done("end_turn");
}

let buffer = "";
process.stdin.on("data", (chunk) => {
  buffer += chunk.toString("utf8");
  let nl = buffer.indexOf("\n");
  while (nl >= 0) {
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    nl = buffer.indexOf("\n");
    if (!line) continue;
    const m = JSON.parse(line);
    if (m.id !== undefined && !m.method) {
      asked.get(m.id)?.(m.result ?? m.error);
      asked.delete(m.id);
      continue;
    }
    log({ method: m.method, params: m.params ?? null });
    const reply = (result) => send({ jsonrpc: "2.0", id: m.id, result });
    if (m.method === "initialize") reply({ protocolVersion: 1, agentCapabilities: { loadSession: true } });
    else if (m.method === "session/new") {
      const sessionId = `ses_${Date.now().toString(36)}`;
      keep(sessionId);
      reply({ sessionId, modes: modes() });
    } else if (m.method === "session/load") {
      if (!sessions()[m.params.sessionId])
        send({ jsonrpc: "2.0", id: m.id, error: { code: -32602, message: "no such session" } });
      else {
        update(m.params.sessionId, { sessionUpdate: "user_message_chunk", content: { type: "text", text: "old" } });
        reply({ modes: modes() });
      }
    } else if (m.method === "session/set_mode") reply({});
    else if (m.method === "session/prompt") void prompt(m.id, m.params);
    else if (m.method === "session/cancel") running?.cancel();
    else if (m.id !== undefined)
      send({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "Method not found" } });
  }
});
process.stdin.on("end", () => process.exit(0));
