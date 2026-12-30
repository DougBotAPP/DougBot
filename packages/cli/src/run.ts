import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { createTerm, type Spinner, type Term } from "@dougbot/setup/src/term";
import { type Client, createClient, discover, type Fetch, serverUrl, ToolError } from "./api";
import { type Args, parseArgs } from "./args";
import { CliError } from "./errors";
import { type Project, projectAt, real } from "./git";
import { allowHere, homesHere, isHere } from "./here";
import { install, uninstall, update } from "./install";
import { openBrowser, signIn } from "./signin";
import { installSkill } from "./skill";
import { configDir, createStore, type SignIn, type Store } from "./store";
import { fill, type Lang, langOf, TEXTS, type Text } from "./text";
import type { Agent, Agents, Diff, Landing, Projects, PullAnswer, Request, RequestDetail } from "./types";
import { VERSION } from "./version";

/**
 * `doug` (docs/adr/doug-0220-local-folder-and-cli.md): the DEV area from the terminal. A client of the server's `/mcp`
 * and nothing more: every permission is the person's, checked there, and what an agent asks is answered in DougBot.
 */

export interface Io {
  argv: string[];
  env: Record<string, string | undefined>;
  cwd: string;
  stdin: NodeJS.ReadStream;
  stdout: NodeJS.WriteStream;
  stderr: NodeJS.WriteStream;
  fetch: Fetch;
}

const DEFAULT_SERVER = "https://dougbot.app";
/** With no terminal (another AI running it) a wait ends within two minutes, which is as long as those programs give. */
const QUIET_WAIT_S = 100;
/** How long one question to the server waits for the agent (the server's own limit). */
const STEP_S = 45;
const MOVING = ["planning", "preparing", "working"];
/** How long the computer is given to hear that a folder was allowed. */
const ALLOW_MS = 40_000;

/** A server's or an agent's words on a terminal: no escape, no control character, nothing that turns the line around. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what it takes out
const UNSAFE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
export const safe = (text: string) => text.replace(UNSAFE, "");

interface Ctx {
  io: Io;
  args: Args;
  lang: Lang;
  text: Text;
  term: Term;
  store: Store;
  json: boolean;
  /** Someone is at the keyboard: questions may be asked. */
  person: boolean;
  say: (value: unknown) => void;
}

export async function run(io: Io): Promise<number> {
  const json = io.argv.includes("--json");
  let text = TEXTS[langOf(undefined, io.env)];
  let term = createTerm({ words: text, out: io.stderr, env: io.env, inherited: true });
  try {
    const args = parseArgs(io.argv);
    const lang = langOf(args.values.lang, io.env);
    text = TEXTS[lang];
    // People read it on the screen; with --json, or a pipe, what a program reads is alone on the output.
    const out = json || !io.stdout.isTTY ? io.stderr : io.stdout;
    term = createTerm({ words: text, out, env: io.env, inherited: true, input: io.stdin as never });
    const ctx: Ctx = {
      io,
      args,
      lang,
      text,
      term,
      store: createStore(configDir(io.env)),
      json,
      person: !json && io.stdin.isTTY === true && term.interactive,
      say: (value) => void io.stdout.write(`${JSON.stringify(value, null, 2)}\n`),
    };
    return await command(ctx);
  } catch (error) {
    const said = wordsOf(error, text);
    if (json) {
      io.stdout.write(`${JSON.stringify({ error: { code: said.code, message: said.message, fix: said.fix } })}\n`);
    } else term.fail(said.message, said.fix);
    return said.exit;
  }
}

function wordsOf(error: unknown, text: Text): { code: string; message: string; fix?: string; exit: number } {
  if (error instanceof CliError) {
    const words = text.errors[error.code];
    const message = words ? fill(words, { message: safe(error.message) }) : safe(error.message);
    return { code: error.code, message, ...(error.fix ? { fix: error.fix } : {}), exit: error.exit };
  }
  if (error instanceof ToolError) {
    const code = error.refusal?.code ?? "refused";
    const words = text.errors[code];
    const values = Object.fromEntries(
      Object.entries(error.refusal?.params ?? {}).map(([k, v]) => [k, safe(String(v ?? ""))]),
    );
    return { code, message: words ? fill(words, values) : safe(error.message), exit: 1 };
  }
  return { code: "unexpected", message: safe(error instanceof Error ? error.message : String(error)), exit: 1 };
}

async function command(ctx: Ctx): Promise<number> {
  const { args, io, text } = ctx;
  if (args.on.version) {
    io.stdout.write(`${VERSION}\n`);
    return 0;
  }
  if (args.on.help || args.command === "help" || args.command === "") {
    io.stdout.write(`${text.usage}\n`);
    return 0;
  }
  switch (args.command) {
    case "login":
      return login(ctx);
    case "logout":
      return logout(ctx);
    case "dev":
      return dev(ctx);
    case "status":
      return status(ctx);
    case "diff":
      return diff(ctx);
    case "start":
      return start(ctx);
    case "pr":
      return pull(ctx);
    case "apply":
      return apply(ctx);
    case "list":
      return list(ctx);
    case "agents":
      return agents(ctx);
    case "projects":
      return projects(ctx);
    case "skill":
      return skill(ctx);
    case "install":
      return installed(ctx);
    case "update":
      return updated(ctx);
    case "uninstall":
      return uninstalled(ctx);
    default:
      throw new CliError("cli.unknown_command", args.command, undefined, 2);
  }
}

// ── The connection ───────────────────────────────────────────────────────────

function connected(ctx: Ctx): Client {
  const { io, store } = ctx;
  const token = io.env.DOUG_TOKEN?.trim();
  const stored = store.read();
  if (token) {
    const server = serverUrl(io.env.DOUG_SERVER || stored.server || DEFAULT_SERVER);
    const own: SignIn = { server, access: token, workspace: { id: "", name: "" }, person: "" };
    return createClient({ store, signIn: own, kept: false, fetch: io.fetch });
  }
  if (!stored.signIn) throw new CliError("cli.signed_out", "", undefined, 3);
  return createClient({ store, signIn: stored.signIn, kept: true, fetch: io.fetch });
}

async function login(ctx: Ctx): Promise<number> {
  const { io, args, store, term, text } = ctx;
  const stored = store.read();
  const typed = args.values.server ?? args.words[0] ?? io.env.DOUG_SERVER ?? stored.signIn?.server ?? stored.server;
  const asked = serverUrl(typed || DEFAULT_SERVER);
  const wait = term.spin(asked);
  const endpoints = await discover(asked, io.fetch).catch((error) => {
    wait.fail(asked);
    throw error;
  });
  wait.done(endpoints.issuer);
  const server = endpoints.issuer;
  let got: Pick<SignIn, "access" | "refresh" | "expiresAt" | "clientId">;
  if (args.on.token) got = { access: await tokenTyped(ctx) };
  else
    got = await signIn({
      endpoints,
      fetch: io.fetch,
      text,
      show: (url, opened) => {
        term.info(text.signing, [opened ? text.opened : text.openIt, `$ ${url}`]);
        if (ctx.person && !opened) term.text(text.paste, true);
      },
      open: (url) => openBrowser(url, io.env as NodeJS.ProcessEnv),
      input: ctx.person ? io.stdin : null,
      output: io.stderr,
    });
  const next: SignIn = { ...got, server, workspace: { id: "", name: "" }, person: "" };
  const client = createClient({ store, signIn: next, kept: false, fetch: io.fetch });
  const who = await client.call<Agents>("dev_agents", {}, { read: true }).catch((error) => {
    throw args.on.token && error instanceof CliError && error.code === "cli.signed_out"
      ? new CliError("cli.bad_token", "")
      : error;
  });
  store.update((s) => ({ ...s, server, signIn: { ...next, workspace: who.workspace, person: who.person } }));
  if (stored.signIn && stored.signIn.access !== next.access) await revoke(ctx, stored.signIn);
  if (ctx.json) ctx.say({ server, workspace: who.workspace, person: who.person });
  else {
    term.step(fill(text.signedIn, { workspace: safe(who.workspace.name), person: safe(who.person) }));
    if (ctx.person && !args.on.yes) await offerSkill(ctx);
    if (!who.agents.some((a) => !a.reason || a.reason === "computer_offline")) term.warn(text.noAgents);
    term.text(text.next);
  }
  return 0;
}

/** A personal token from a pipe or typed out of sight: never on the command line, where the shell keeps it. */
async function tokenTyped(ctx: Ctx): Promise<string> {
  if (ctx.person) return (await ctx.term.ask(ctx.text.tokenPrompt, { secret: true })).trim();
  let read = "";
  for await (const chunk of ctx.io.stdin) read += String(chunk);
  if (!read.trim()) throw new CliError("cli.bad_token", "");
  return read.trim();
}

async function revoke(ctx: Ctx, old: SignIn): Promise<void> {
  if (!old.refresh || !old.clientId) return;
  await ctx.io
    .fetch(`${old.server}/api/oauth/revoke`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: old.refresh, client_id: old.clientId }).toString(),
      signal: AbortSignal.timeout(10_000),
    })
    .catch(() => {});
}

async function logout(ctx: Ctx): Promise<number> {
  const { signIn: old } = ctx.store.read();
  if (old) {
    await revoke(ctx, old);
    ctx.store.update(({ signIn: _, lastAgent: __, ...rest }) => rest);
  }
  if (ctx.json) ctx.say({ signed_out: Boolean(old) });
  else ctx.term.step(old ? fill(ctx.text.signedOut, { server: old.server }) : ctx.text.notSignedIn);
  return 0;
}

// ── A new request ────────────────────────────────────────────────────────────

const REPO = /^[\w.-]+\/[\w.-]+$/;

/** The project a command is about: the folder it runs in, the one named, or a GitHub repository. */
function projectAsked(
  ctx: Ctx,
  opts?: { includeLoose?: boolean },
): { local: Project | null; repo: string | null; folder: string } {
  const asked = ctx.args.values.project;
  const folder = real(resolve(ctx.io.cwd, asked ?? "."));
  const local = projectAt(folder, opts);
  if (local) return { local, repo: local.repo, folder };
  return { local: null, repo: asked && REPO.test(asked) ? asked : null, folder };
}

const bare = (name: string) => name.replace(/^@/, "").toLowerCase();
const agentNamed = (all: Agent[], name: string) =>
  all.find((a) => a.handle.toLowerCase() === bare(name) || a.name.toLowerCase() === bare(name) || a.id === name);

/** Why each one can't: what to change is there. */
const noneReady = (all: Agent[], text: Text) =>
  new CliError(
    "cli.no_ready_agent",
    "",
    all
      .slice(0, 5)
      .map((a) => `@${a.handle}: ${text.reasons[a.reason ?? ""] ?? text.offline}`)
      .join(". ") || text.noAgents,
  );

/** Who does it: the one named, the last one, or the ones this project can go to, asked when there are several. */
async function pickAgent(ctx: Ctx, all: Agent[], last: string | undefined, project: ProjectAsked): Promise<Agent> {
  const { args, text } = ctx;
  if (args.values.agent) {
    const named = agentNamed(all, args.values.agent);
    if (!named) throw new CliError("cli.no_agent", args.values.agent);
    return named;
  }
  const homes = homesHere(ctx.io.env);
  const ready = all.filter((a) => a.ready);
  const here = project.local ? ready.filter((a) => isHere(a.computer, homes)) : [];
  const able = here.length > 0 ? here : project.repo ? ready : [];
  if (able.length === 0) {
    if (ready[0]) throw new CliError("cli.not_here", ready[0].name, text.errors["cli.not_here_fix"]);
    throw noneReady(all, text);
  }
  const before = able.find((a) => a.id === last);
  if (before || able.length === 1 || !ctx.person) return before ?? (able[0] as Agent);
  const id = await ctx.term.choose(
    text.pickAgent,
    able.map((a) => ({ value: a.id, label: `${safe(a.name)} · ${safe(a.computer?.name ?? "")}` })),
    (able[0] as Agent).id,
  );
  return able.find((a) => a.id === id) as Agent;
}
type ProjectAsked = ReturnType<typeof projectAsked>;

/** The project on the agent's computer: a folder allowed for it here, else its repository on GitHub. */
async function placeOf(
  ctx: Ctx,
  client: Client,
  agent: Agent,
  project: ProjectAsked,
): Promise<{ folder: string } | { repo: string }> {
  const { term, text } = ctx;
  const { local, repo } = project;
  const homes = homesHere(ctx.io.env);
  if (local && isHere(agent.computer, homes)) {
    const look = () =>
      client.call<Projects>("dev_projects", { agent: agent.handle, folder: local.root }, { read: true });
    let found = await look();
    const has = () => found.projects[0]?.path;
    if (found.state === "ready" && !has()) found = await allow(ctx, agent, local, found, look);
    const path = has();
    if (path) {
      if (local.loose > 0)
        term.text(local.loose === 1 ? text.looseOne : fill(text.loose, { count: local.loose }), true);
      return { folder: path };
    }
    if (found.state === "offline") throw new CliError("mission.computer_offline", "");
    if (found.state === "outdated") throw new CliError("mission.runner_outdated", "");
    if (found.state === "not_yours" && !repo) throw new CliError("dev.not_your_computer", "");
    if (found.state === "no_computer") throw new CliError("mission.no_computer", "");
  }
  if (!repo) {
    if (!local) throw new CliError("cli.not_project", project.folder, text.errors["cli.not_project_fix"]);
    throw new CliError("cli.not_here", agent.name, text.errors["cli.not_here_fix"]);
  }
  if (local)
    term.text(
      fill(text.fromGitHub, { agent: safe(agent.name), computer: safe(agent.computer?.name ?? ""), repo }),
      true,
    );
  return { repo };
}

/** The person lets the agent into the folder: asked here, and allowed by this computer's own DougBot. */
async function allow(ctx: Ctx, agent: Agent, local: Project, found: Projects, look: () => Promise<Projects>) {
  const { term, text } = ctx;
  const command = found.allow_command ?? "";
  const refused = () =>
    new CliError(
      "cli.folder_not_allowed",
      local.root,
      fill(text.errors["cli.folder_not_allowed_fix"] ?? "", { command: safe(command) }),
    );
  const home = homesHere(ctx.io.env).find((h) => h.machineId === agent.computer?.id);
  if (!ctx.person || !home) throw refused();
  const values = { agent: safe(agent.name), folder: local.root };
  const yes = await term.confirm(
    fill(text.allowTitle, values),
    text.allowAsk,
    true,
    text.allowText.map((line) => fill(line, values)),
  );
  if (!yes) throw refused();
  const answer = await allowHere(home, local.root, agent.handle, ctx.io.env);
  if (answer === "absent") throw refused();
  if (answer !== "allowed") throw new CliError("cli.folder_refused", answer.refused);
  const wait = term.spin(text.allowing);
  for (const until = Date.now() + ALLOW_MS; Date.now() < until; ) {
    await new Promise((r) => setTimeout(r, 1_500));
    const now = await look();
    if (now.projects.length > 0) {
      wait.done(fill(text.allowed, values));
      return now;
    }
  }
  wait.warn(text.allowing);
  throw refused();
}

async function dev(ctx: Ctx): Promise<number> {
  const { args, text, term, store } = ctx;
  const goal = args.words.join(" ").trim();
  if (!goal) throw new CliError("cli.no_goal", "", undefined, 2);
  const project = projectAsked(ctx);
  if (!project.local && !project.repo)
    throw new CliError("cli.not_project", project.folder, text.errors["cli.not_project_fix"]);
  const client = connected(ctx);
  const found = await client.call<Agents>("dev_agents", {}, { read: true });
  const workspace = found.workspace.id;
  const agent = await pickAgent(ctx, found.agents, store.read().lastAgent?.[workspace], project);
  const place = await placeOf(ctx, client, agent, project);
  const made = await client.call<Request>("dev_new", {
    agent: agent.handle,
    goal,
    ...place,
    ...(args.values.ai ? { ai: args.values.ai } : {}),
    ...(args.values.model ? { model: args.values.model } : {}),
    ...(args.values.title ? { title: args.values.title } : {}),
  });
  if (!ctx.io.env.DOUG_TOKEN) store.update((s) => ({ ...s, lastAgent: { ...s.lastAgent, [workspace]: agent.id } }));
  term.step(fill(text.asked, { agent: safe(agent.name) }));
  if (args.on.noWait) {
    if (ctx.json) ctx.say({ ...made, settled: false });
    else {
      term.text(fill(text.stillWorking, { id: short(made.id) }), true);
      term.command(made.url, text.follow);
    }
    return 0;
  }
  if (!ctx.json) term.command(made.url, text.follow);
  const until = deadline(ctx);
  let now = await follow(ctx, client, made.id, until);
  if (now.state === "plan_ready") {
    if (!ctx.json) plan(ctx, now);
    const go =
      args.on.yes ||
      (ctx.person && (await term.confirm(fill(text.startTitle, { agent: safe(agent.name) }), text.startAsk, true)));
    if (!go) {
      if (ctx.json) ctx.say({ ...now, settled: true });
      else term.text(fill(text.later, { id: short(now.id) }));
      return 0;
    }
    await client.call("dev_start", { id: now.id });
    term.step(text.started);
    now = await follow(ctx, client, now.id, until);
  }
  return report(ctx, now);
}

/** An id's end, as the request's branch has it: its start is the time it was made, the same for two of one minute. */
const short = (id: string) => id.slice(-8);

// ── Following it ─────────────────────────────────────────────────────────────

/** When a wait ends: never on a terminal, within `QUIET_WAIT_S` for a program, or as `--wait=` says. */
function deadline(ctx: Ctx): number {
  const { wait } = ctx.args;
  if (typeof wait === "number") return Date.now() + wait * 1_000;
  return ctx.person ? Number.POSITIVE_INFINITY : Date.now() + QUIET_WAIT_S * 1_000;
}

async function follow(ctx: Ctx, client: Client, id: string, until: number): Promise<RequestDetail> {
  const { text, term } = ctx;
  let spinner: Spinner | null = null;
  const show = (now: RequestDetail) => {
    const label = { planning: text.planning, preparing: text.preparing, working: text.working }[now.state];
    const said = fill(label ?? text.working, { agent: safe(now.agent?.name ?? "") });
    const files = now.changes?.files.length ?? 0;
    const detail = [now.plan.total ? `${now.plan.done}/${now.plan.total}` : "", files ? countOf(ctx, now) : ""]
      .filter(Boolean)
      .join(" · ");
    // A log gets no turning mark: one line when it starts is enough.
    if (!spinner) spinner = term.spin(said, detail || null);
    else spinner.update(said, detail || null);
  };
  const status = (seconds: number) =>
    client.call<RequestDetail>("dev_status", { id, ...(seconds > 0 ? { wait_seconds: seconds } : {}) }, { read: true });
  let now = await status(0);
  while (MOVING.includes(now.state) && Date.now() < until) {
    show(now);
    now = await status(Math.max(1, Math.min(STEP_S, Math.ceil((until - Date.now()) / 1_000))));
  }
  const last = spinner as Spinner | null;
  if (last && !MOVING.includes(now.state)) last.done(stateOf(ctx, now));
  else last?.warn(stateOf(ctx, now));
  return now;
}

const stateOf = (ctx: Ctx, r: Request) =>
  `${safe(r.agent?.name ?? "")}: ${ctx.text.states[r.state] ?? safe(r.state)}`.replace(/^: /, "");

function countOf(ctx: Ctx, r: RequestDetail): string {
  const files = r.changes?.files ?? [];
  const add = files.reduce((n, f) => n + f.additions, 0);
  const del = files.reduce((n, f) => n + f.deletions, 0);
  const said = files.length === 1 ? ctx.text.filesOne : fill(ctx.text.files, { count: files.length });
  return `${said} (+${add} −${del})`;
}

function plan(ctx: Ctx, now: RequestDetail) {
  const items = safe(now.plan.untrusted_text ?? "")
    .split("\n")
    .filter(Boolean);
  ctx.term.info(
    ctx.text.plan,
    items.map((line) => line.replace(/^\[[ x]\] /, "")),
    "numbered",
  );
}

/** Where a request stands, as a person reads it: what it did, what it waits for, and the next command. */
function report(ctx: Ctx, now: RequestDetail): number {
  const { term, text } = ctx;
  const moving = MOVING.includes(now.state);
  if (ctx.json) {
    ctx.say({ ...now, settled: !moving });
    return now.state === "failed" ? 1 : 0;
  }
  const files = now.changes?.files ?? [];
  if (now.state === "failed") term.fail(stateOf(ctx, now), safe(now.error?.untrusted_text ?? ""));
  if (files.length > 0) {
    const list = files.slice(0, 12).map((f) => `${safe(f.path)}  +${f.additions} −${f.deletions}`);
    if (files.length > 12) list.push(fill(text.moreFiles, { count: files.length - 12 }));
    term.info(countOf(ctx, now), list);
  } else if (now.state === "idle") term.text(text.noFiles, true);
  if (now.pull) term.command(now.pull.url, `PR #${now.pull.number}`);
  const applied = now.changes?.your_folder;
  if (applied?.applied) term.step(fill(text.inYourFolder, { branch: safe(applied.branch) }));
  if (now.open_question) term.info(text.question, [safe(now.open_question.untrusted_text)]);
  if (now.state === "needs_you") term.command(now.url, text.waitingYou);
  else if (moving) term.text(fill(text.stillWorking, { id: short(now.id) }), true);
  else if (now.state === "plan_ready") term.text(fill(text.later, { id: short(now.id) }), true);
  else if (files.length > 0 && !applied?.applied) term.text(applied ? text.afterwards : text.afterwardsRemote, true);
  return now.state === "failed" ? 1 : 0;
}

// ── A request already made ───────────────────────────────────────────────────

const same = (a: string | null, b: string | null) => Boolean(a && b && a.toLowerCase() === b.toLowerCase());

/** The request named (the start of its id is enough), or this folder's latest. */
async function requestId(ctx: Ctx, client: Client): Promise<string> {
  const given = ctx.args.words[0]?.replace(/^#/, "").toLowerCase();
  if (given && /^[0-9a-f]{8}-[0-9a-f-]{27}$/.test(given)) return given;
  const lists = async (closed: boolean) =>
    (
      await client.call<{ requests: Request[] }>(
        "dev_list",
        { limit: 50, ...(closed ? { closed } : {}) },
        { read: true },
      )
    ).requests;
  const project = given ? null : projectAsked(ctx, { includeLoose: false });
  for (const closed of [false, true]) {
    const all = await lists(closed);
    const fits = given
      ? all.filter((r) => r.id.startsWith(given) || r.id.endsWith(given))
      : all.filter(
          (r) =>
            same(r.project.repo, project?.repo ?? null) ||
            Boolean(project?.local && r.project.folder && real(r.project.folder) === project.local.root),
        );
    if (given && fits.length > 1) throw new CliError("cli.many_ids", given);
    if (fits[0]) return fits[0].id;
  }
  throw given ? new CliError("cli.unknown_id", given) : new CliError("cli.none_here", "");
}

async function status(ctx: Ctx): Promise<number> {
  const client = connected(ctx);
  const id = await requestId(ctx, client);
  const now = await follow(ctx, client, id, ctx.args.wait === undefined ? 0 : deadline(ctx));
  if (!ctx.json) {
    ctx.term.info(safe(now.title.untrusted_text), [stateOf(ctx, now)]);
    if (now.state === "plan_ready") plan(ctx, now);
    if (now.state !== "needs_you") ctx.term.command(now.url);
  }
  return report(ctx, now);
}

async function start(ctx: Ctx): Promise<number> {
  const client = connected(ctx);
  const id = await requestId(ctx, client);
  const now = await client.call<RequestDetail>("dev_start", { id });
  ctx.term.step(ctx.text.started);
  if (ctx.args.on.noWait) {
    if (ctx.json) ctx.say({ ...now, settled: false });
    return 0;
  }
  return report(ctx, await follow(ctx, client, id, deadline(ctx)));
}

async function diff(ctx: Ctx): Promise<number> {
  const { io, args, text, term } = ctx;
  const client = connected(ctx);
  const id = await requestId(ctx, client);
  const got = await client.call<Diff>(
    "dev_diff",
    { id, max_chars: 400_000, ...(args.values.file ? { file: args.values.file } : {}) },
    { read: true },
  );
  if (ctx.json) {
    ctx.say(got);
    return 0;
  }
  const patch = safe(got.patch.untrusted_text);
  if (!patch.trim()) term.text(text.noDiff);
  else if (io.stdout.isTTY) page(ctx, colored(ctx, patch));
  else io.stdout.write(patch.endsWith("\n") ? patch : `${patch}\n`);
  if (got.truncated) term.warn(text.cut, got.url);
  return 0;
}

function colored(ctx: Ctx, patch: string): string {
  if (ctx.term.depth === 1) return patch;
  const paint = (code: number, line: string) => `\x1b[${code}m${line}\x1b[0m`;
  return patch
    .split("\n")
    .map((line) => {
      if (/^(diff |index |--- |\+\+\+ |new file|deleted file|rename |similarity )/.test(line)) return paint(1, line);
      if (line.startsWith("@@")) return paint(2, line);
      if (line.startsWith("+")) return paint(32, line);
      if (line.startsWith("-")) return paint(31, line);
      return line;
    })
    .join("\n");
}

/** What doesn't fit on the screen opens in `less`, as git does it; without it, the text is written as it is. */
function page(ctx: Ctx, body: string) {
  const { io } = ctx;
  if (body.split("\n").length > (io.stdout.rows || 24) && process.platform !== "win32") {
    const done = spawnSync("less", ["-R", "-F", "-X"], {
      input: body,
      stdio: ["pipe", "inherit", "inherit"],
      env: { ...io.env, LESSSECURE: "1" } as NodeJS.ProcessEnv,
    });
    if (!done.error) return;
  }
  io.stdout.write(`${body}\n`);
}

async function pull(ctx: Ctx): Promise<number> {
  const { text, term } = ctx;
  const client = connected(ctx);
  const id = await requestId(ctx, client);
  const wait = term.spin("GitHub");
  const got = await client
    .call<PullAnswer>("dev_pull_request", { id, ...(ctx.args.on.draft ? { draft: true } : {}) })
    .catch((error) => {
      wait.fail("GitHub");
      throw error;
    });
  const states = got.checks.map((c) => c.status);
  const checks = states.includes("failed")
    ? "failed"
    : states.some((s) => s === "running" || s === "queued")
      ? "running"
      : states.includes("passed")
        ? "passed"
        : null;
  const said = fill(got.existing ? text.pullUpdated : text.pullOpen, { number: got.pull.number });
  wait.done(checks ? `${said}, ${text.checks[checks]}` : said);
  if (ctx.json) ctx.say(got);
  else if (ctx.io.stdout.isTTY) term.command(safe(got.pull.url));
  else ctx.io.stdout.write(`${safe(got.pull.url)}\n`);
  return 0;
}

async function apply(ctx: Ctx): Promise<number> {
  const { text, term } = ctx;
  const client = connected(ctx);
  const got = await client.call<Landing>("dev_apply", { id: await requestId(ctx, client) });
  const done = got.state === "landed" || got.state === "already";
  if (ctx.json) {
    ctx.say(got);
    return done ? 0 : 1;
  }
  const values = { branch: safe(got.branch), url: got.url };
  if (done) {
    term.step(fill(text[got.state as "landed" | "already"], values));
    return 0;
  }
  const fix = got.state === "conflict" ? text.conflictFix : got.state === "local_changes" ? text.localFix : "";
  term.warn(fill(text[got.state], values), ...got.files.slice(0, 12).map(safe));
  if (fix) term.text(fill(fix, values));
  return 1;
}

async function list(ctx: Ctx): Promise<number> {
  const got = await connected(ctx).call<{ requests: Request[] }>(
    "dev_list",
    ctx.args.on.closed ? { closed: true } : {},
    { read: true },
  );
  if (ctx.json) ctx.say(got);
  else if (got.requests.length === 0) ctx.term.text(ctx.text.none);
  else
    for (const r of got.requests) {
      const where = r.project.repo ?? r.project.folder?.split(/[\\/]/).at(-1) ?? "";
      ctx.term.info(safe(r.title.untrusted_text), [
        [short(r.id), safe(where), stateOf(ctx, r)].filter(Boolean).join(" · "),
      ]);
    }
  return 0;
}

async function agents(ctx: Ctx): Promise<number> {
  const got = await connected(ctx).call<Agents>("dev_agents", {}, { read: true });
  const homes = homesHere(ctx.io.env);
  const all = got.agents.map((a) => ({ ...a, here: isHere(a.computer, homes) }));
  if (ctx.json) {
    ctx.say({ ...got, agents: all });
    return 0;
  }
  if (all.length === 0) ctx.term.text(ctx.text.noAgents);
  for (const a of all) {
    const where = a.here ? ctx.text.here : safe(a.computer?.name ?? "");
    const state = a.ready ? ctx.text.ready : (ctx.text.reasons[a.reason ?? ""] ?? ctx.text.offline);
    ctx.term.info(`${safe(a.name)} (@${safe(a.handle)})`, [[state, where].filter(Boolean).join(" · ")]);
  }
  return 0;
}

async function projects(ctx: Ctx): Promise<number> {
  const { text, term, store } = ctx;
  const client = connected(ctx);
  const found = await client.call<Agents>("dev_agents", {}, { read: true });
  const homes = homesHere(ctx.io.env);
  const named = ctx.args.values.agent ?? ctx.args.words[0];
  const agent = named
    ? agentNamed(found.agents, named)
    : (found.agents.find((a) => a.id === store.read().lastAgent?.[found.workspace.id]) ??
      found.agents.find((a) => isHere(a.computer, homes)) ??
      found.agents.find((a) => a.computer));
  if (!agent) throw named ? new CliError("cli.no_agent", named) : noneReady(found.agents, text);
  const got = await client.call<Projects>("dev_projects", { agent: agent.handle }, { read: true });
  if (ctx.json) {
    ctx.say({ agent: agent.handle, ...got });
    return 0;
  }
  if (got.projects.length === 0)
    term.text(
      got.state === "ready"
        ? fill(text.noProjects, { agent: safe(agent.name), computer: safe(got.computer?.name ?? "") })
        : `${safe(agent.name)}: ${text.reasons[got.state === "outdated" ? "runner_outdated" : got.state === "no_computer" ? "no_computer" : "computer_offline"]}`,
    );
  for (const p of got.projects)
    term.info(safe(p.name), [
      safe(p.path),
      [p.repo, p.branch]
        .filter(Boolean)
        .map((x) => safe(x as string))
        .join(" · "),
    ]);
  return 0;
}

// ── On this computer ─────────────────────────────────────────────────────────

async function offerSkill(ctx: Ctx): Promise<void> {
  const { term, text } = ctx;
  if (installSkill(ctx.io.env, { look: true }).every((s) => s.current)) return;
  if (await term.confirm(text.skillTitle, text.skillAsk, true)) for (const at of put(ctx)) term.step(at);
}
const put = (ctx: Ctx) => installSkill(ctx.io.env).map((s) => fill(ctx.text.skillAt, { path: s.path }));

function skill(ctx: Ctx): number {
  if (ctx.json) ctx.say({ skills: installSkill(ctx.io.env).map((s) => s.path) });
  else for (const line of put(ctx)) ctx.term.step(line);
  return 0;
}

function sayInstalled(ctx: Ctx, at: { path: string; onPath: boolean }) {
  ctx.term.step(fill(ctx.text.installed, { path: at.path }));
  if (!at.onPath) ctx.term.text(ctx.text.onPath);
}

/** What the installers and the desktop app run: puts this very file where the shell finds it. */
function installed(ctx: Ctx): number {
  const { args, store, text } = ctx;
  const at = install({ env: ctx.io.env, runtime: args.values.runtime, runner: args.values.runner });
  if ("foreign" in at) throw new CliError("foreign", fill(text.foreign, { path: at.foreign }));
  if (args.values.server) store.update((s) => ({ ...s, server: serverUrl(args.values.server as string) }));
  if (ctx.json) ctx.say(at);
  else sayInstalled(ctx, at);
  return 0;
}

/** Its connection ends with it: nothing that signs in is left behind. */
async function uninstalled(ctx: Ctx): Promise<number> {
  const { signIn: old } = ctx.store.read();
  if (old) await revoke(ctx, old);
  ctx.store.remove();
  const gone = uninstall(ctx.io.env);
  if (ctx.json) ctx.say({ removed: gone });
  else ctx.term.step(ctx.text.uninstalled);
  return 0;
}

async function updated(ctx: Ctx): Promise<number> {
  const stored = ctx.store.read();
  const server = stored.signIn?.server ?? stored.server ?? DEFAULT_SERVER;
  const changed = await update(server, ctx.io.fetch, ctx.io.env);
  if (ctx.json) ctx.say({ updated: changed });
  else ctx.term.step(ctx.text.updated);
  return 0;
}
