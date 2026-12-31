import { afterEach, describe, expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import { type ModelRequest, modelForTier, systemText } from "@dougbot/providers";
import type { FakeReply } from "@dougbot/providers/testing";
import {
  addChannelMember,
  addRunStep,
  type Brain,
  type BrainEvent,
  type BrainTurn,
  brainModelForTier,
  createAgent,
  createJobHandlers,
  drainOutbox,
  executeToolForRun,
  grantScopes,
  handToWork,
  issueRunToolToken,
  type PolicyTool,
  postPersonMessage,
  talkAllows,
  talkFellShort,
  talkHolds,
  talkRefuses,
  talkStateOf,
  verifyRunToolToken,
} from "../src";
import { type Fixture, setup } from "./fixtures";
import { computerAgent, macStatus, pairMachine } from "./machine-fixtures";
import { ALL_GITHUB_SCOPES, fakeGithub } from "./tool-fixtures";

let f: Fixture;
afterEach(async () => {
  await f?.machineHub?.stop();
  await f?.close();
});

const OWN = "claude-sonnet-5-5";
const CHEAP = modelForTier("anthropic", "small") ?? "";
const lastText = (req: ModelRequest) => JSON.stringify(req.messages.at(-1)?.content);
const inAgentDm = (req: ModelRequest) => systemText(req.system).includes("A private conversation between agents");
const pr = { repo: "acme/app", pr: 7 };
const call = (name: string, input: Record<string, unknown> = pr): FakeReply => ({
  chunks: [],
  toolUses: [{ name, input }],
});

/** @dev asks (or hands work to) @infra; `infra` is what the models of @infra do, by the model asked. */
async function talk(
  infra: (req: ModelRequest, cheap: boolean) => FakeReply,
  options: { lane?: boolean; via?: "ask_agent" | "tell_agent" } = {},
) {
  const github = fakeGithub();
  const calls: string[] = [];
  const via = options.via ?? "ask_agent";
  f = await setup({
    askAgent: true,
    talkLane: options.lane ?? true,
    toolSources: [github.source],
    reply: (req) => {
      if (inAgentDm(req)) {
        calls.push(req.model);
        return infra(req, req.model === CHEAP);
      }
      const last = lastText(req);
      if (last.includes("tool_result") || !last.includes("release")) return { chunks: ["ok"] };
      return call(via, { agent: "@infra", [via === "ask_agent" ? "question" : "message"]: "Is PR 7 ready?" });
    },
  });
  const agent = await createAgent(
    f.db,
    f.owner.id,
    f.org.id,
    { name: "Infra", handle: "infra", role: "Infra", instructions: "", credentialId: f.credential.id },
    { model: OWN },
  );
  await grantScopes(f.db, f.org.id, agent.id, ALL_GITHUB_SCOPES);
  await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
    body: "@dev check the release",
  });
  await drainOutbox(f.db, f.handlers);
  const [asked] = await f.db.select().from(schema.agentConsultations);
  const [run] = await f.db
    .select()
    .from(schema.agentRuns)
    .where(eq(schema.agentRuns.id, asked?.targetRunId ?? ""));
  const steps = await f.db
    .select()
    .from(schema.agentRunSteps)
    .where(eq(schema.agentRunSteps.runId, run?.id ?? ""))
    .orderBy(schema.agentRunSteps.seq);
  const trail = steps.flatMap((s) => (s.kind === "context" && s.data.talk ? [s.data.talk] : []));
  return { github, calls, asked, run, trail, agent };
}

describe("a colleague's question (doug-0258)", () => {
  test("reads and an answer stay on the cheap model, and no later run resumes its session", async () => {
    const { github, calls, asked, run, trail } = await talk((req) =>
      lastText(req).includes("tool_result") ? { chunks: ["Yes, PR 7 is ready."] } : call("github_get_pr"),
    );
    expect(calls).toEqual([CHEAP, CHEAP]);
    expect(github.executed.map((e) => e.tool)).toEqual(["github_get_pr"]);
    expect(asked).toMatchObject({ status: "answered", answer: "Yes, PR 7 is ready." });
    expect(run).toMatchObject({ status: "done", brainSessionId: null });
    expect(trail).toEqual([{ state: "open", brain: "model", model: CHEAP }]);
  });

  test("its first try to act never runs: the agent's own AI does the whole request, once", async () => {
    const { github, calls, asked, trail } = await talk((req, cheap) => {
      if (cheap) return lastText(req).includes("tool_result") ? call("github_merge_pr") : call("github_get_pr");
      // Nothing of the cheap pass is in what the agent's own AI reads.
      expect(JSON.stringify(req.messages)).not.toContain("github_get_pr");
      return lastText(req).includes("tool_result")
        ? { chunks: ["Merged."] }
        : call("github_merge_pr", { ...pr, why: "The checks passed and the merge was asked for." });
    });
    expect(calls.slice(0, 3)).toEqual([CHEAP, CHEAP, OWN]);
    expect(calls.slice(2).every((m) => m === OWN)).toBe(true);
    expect(trail).toEqual([
      { state: "open", brain: "model", model: CHEAP },
      { state: "stopped", tool: "github_merge_pr" },
      { state: "work", why: "acted" },
    ]);
    // The merge asks a person, as it does for the agent's own AI: one card, of the run that works.
    expect(github.executed.map((e) => e.tool)).toEqual(["github_get_pr"]);
    expect(await f.db.select().from(schema.approvals)).toHaveLength(1);
    expect(asked?.status).toBe("open");
  });

  test("calls made together with the one that acts don't run either", async () => {
    const { github } = await talk((_req, cheap) => {
      if (!cheap) return { chunks: ["Done."] };
      return { chunks: [], toolUses: ["github_merge_pr", "github_get_pr"].map((name) => ({ name, input: pr })) };
    });
    expect(github.executed).toEqual([]);
  });

  test.each([
    ["it says it is blocked", "Status: blocked\nI have no access."],
    ["it says it is partial", "**Status:** partial"],
    ["it answers nothing", ""],
  ])("the agent's own AI answers when %s", async (_name, said) => {
    const { asked, calls, trail } = await talk((_req, cheap) => ({ chunks: [cheap ? said : "PR 7 is ready."] }));
    expect(asked?.answer).toBe("PR 7 is ready.");
    expect(calls).toEqual([CHEAP, OWN]);
    expect(trail.at(-1)).toEqual({ state: "work", why: "unfinished" });
  });

  test("a cheap model that fails costs nothing but its try", async () => {
    const { asked, trail, run } = await talk((_req, cheap) => {
      if (cheap) throw new Error("model gone");
      return { chunks: ["PR 7 is ready."] };
    });
    expect(asked?.answer).toBe("PR 7 is ready.");
    expect(run?.status).toBe("done");
    expect(trail.at(-1)).toEqual({ state: "work", why: "failed" });
  });

  test("work handed over never meets the cheap model", async () => {
    const { calls, trail } = await talk(() => ({ chunks: ["Done."] }), { via: "tell_agent" });
    expect(new Set(calls)).toEqual(new Set([OWN]));
    expect(trail).toEqual([]);
  });

  test("off, nothing changes", async () => {
    const { calls, trail } = await talk(() => ({ chunks: ["Yes."] }), { lane: false });
    expect(calls).toEqual([OWN]);
    expect(trail).toEqual([]);
  });
});

describe("a colleague on a computer", () => {
  const SMALL = brainModelForTier("claude_code", "small") ?? "";
  type Seen = { model?: string; cliSession?: boolean; held: boolean; resume?: boolean; id?: string };

  /** @infra asks @dev, who thinks with Claude Code; `script` is what its turns do, with the tool each one calls. */
  async function ask(
    script: (turn: BrainTurn, cheap: boolean, use: (name: string) => Promise<BrainEvent>) => AsyncGenerator<BrainEvent>,
  ) {
    const github = fakeGithub();
    const seen: Seen[] = [];
    f = await setup({
      askAgent: true,
      talkLane: true,
      toolSources: [github.source],
      reply: (req) =>
        lastText(req).includes("release") && !lastText(req).includes("tool_result")
          ? call("ask_agent", { agent: "@dev", question: "Is PR 7 ready?" })
          : { chunks: ["ok"] },
    });
    const machineId = await computerAgent(f, { brainModel: "opus", cliSession: true, brainFallback: false });
    await grantScopes(f.db, f.org.id, f.agent.id, ALL_GITHUB_SCOPES);
    const infra = await createAgent(
      f.db,
      f.owner.id,
      f.org.id,
      { name: "Infra", handle: "infra", role: "Infra", instructions: "", credentialId: f.credential.id },
      { model: OWN },
    );
    await addChannelMember(f.db, f.owner.id, f.org.id, f.general.id, { agentId: infra.id });
    const brain: Brain = {
      kind: "claude_code",
      async *run(turn) {
        const held = await talkHolds(f.db, turn.runId);
        seen.push({
          model: turn.model,
          cliSession: turn.cliSession,
          held,
          resume: turn.session?.resume,
          id: turn.session?.id,
        });
        const id = { orgId: turn.orgId, agentId: turn.agentId, runId: turn.runId, machineId };
        let n = 0;
        yield* script(turn, turn.model === SMALL, async (name) => {
          const c = { id: `c-${seen.length}-${++n}`, name, input: pr };
          return { type: "tool_call", ...c, executed: await executeToolForRun(f.jobDeps, id, c) };
        });
      },
    };
    const handlers = createJobHandlers({
      ...f.jobDeps,
      brains: { claude_code: () => brain },
      machines: { status: async (id) => macStatus(id) },
    });
    await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "@infra check the release",
    });
    await drainOutbox(f.db, handlers);
    const [asked] = await f.db.select().from(schema.agentConsultations);
    return { github, seen, asked };
  }

  test("answers on the small tier, outside its own session, with the CLI's tools locked", async () => {
    const { github, seen, asked } = await ask(async function* (_turn, _cheap, use) {
      yield await use("github_get_pr");
      yield { type: "done", text: "PR 7 is ready." };
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ model: SMALL, held: true });
    expect(seen[0]?.cliSession).toBeFalsy();
    expect(github.executed.map((e) => e.tool)).toEqual(["github_get_pr"]);
    expect(asked).toMatchObject({ status: "answered", answer: "PR 7 is ready." });
  });

  test("once it acts, its own AI starts over with its usual tools and nothing the cheap one did", async () => {
    let after: BrainEvent | undefined;
    const { github, seen, asked } = await ask(async function* (_turn, cheap, use) {
      if (!cheap) {
        yield { type: "done", text: "Checked it myself: ready." };
        return;
      }
      yield await use("github_merge_pr");
      // A CLI slow to die tries again: refused as well, a read too.
      after = await use("github_get_pr");
      yield after;
      yield { type: "done", text: "Merged!" };
    });
    expect(github.executed).toEqual([]);
    expect(seen.map((s) => [s.model, s.held])).toEqual([
      [SMALL, true],
      ["opus", false],
    ]);
    // The same id would make the CLI resume the cheap model's conversation ("already in use").
    expect(seen[1]?.resume).toBe(false);
    expect(seen[1]?.id).not.toBe(seen[0]?.id);
    expect(asked?.answer).toBe("Checked it myself: ready.");
  });
});

describe("the lock", () => {
  const tool = (name: string, scope: string, extra: Partial<PolicyTool> = {}): PolicyTool => ({
    name,
    scope,
    ...extra,
  });

  test("only what the policy table knows as a read passes", () => {
    for (const read of [
      tool("search_context", "context:read"),
      tool("web_fetch", ""),
      tool("crm_list", "custom:c1:read", { connectionId: "c1" }),
      tool("set_goal", ""),
    ])
      expect([read.name, talkAllows(read)]).toEqual([read.name, true]);
    for (const act of [
      tool("run_code", "sandbox:run"),
      tool("permission_prompt", ""),
      tool("work_in_background", ""),
      tool("browser_open", "browser:use"),
      tool("browser_do", "browser:use"),
      tool("create_artifact", "drive:write"),
      tool("remember", "memory:write"),
      tool("ask_agent", ""),
      tool("tell_agent", ""),
      tool("send_dm", ""),
      tool("ask_user", ""),
      tool("request_approval", ""),
      tool("whatsapp_send", "whatsapp:send"),
      tool("crm_list", "custom:c1:read", { connectionId: "c1", sensitive: true }),
      tool("crm_get", "custom:c1:write", { connectionId: "c1" }),
      tool("a_tool_nobody_classified", ""),
    ])
      expect([act.name, talkAllows(act)]).toEqual([act.name, false]);
  });

  test("once stopped, a read is refused too; the turn's token dies before the agent's own AI may act", async () => {
    f = await setup({ askAgent: true });
    const message = await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "@dev hello",
    });
    const [run] = await f.db
      .update(schema.agentRuns)
      .set({ status: "running", brainSessionId: "cheap" })
      .where(eq(schema.agentRuns.triggerMessageId, message.id))
      .returning();
    if (!run) throw new Error("no run");
    const { machineId } = await pairMachine({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id);
    const token = await issueRunToolToken(f.db, { orgId: f.org.id, agentId: f.agent.id, machineId, runId: run.id });
    const read = tool("search_context", "context:read");
    const act = tool("run_code", "sandbox:run");

    await addRunStep(f.db, run, "context", { talk: { state: "open" } });
    expect(await talkRefuses(f.db, run, read)).toBe(false);
    expect(await talkHolds(f.db, run.id)).toBe(true);
    expect(await talkRefuses(f.db, run, act)).toBe(true);
    expect(await talkRefuses(f.db, run, read)).toBe(true);
    expect(await talkHolds(f.db, run.id)).toBe(true);
    expect((await verifyRunToolToken(f.db, machineId, token)).ok).toBe(true);

    expect(await handToWork(f.db, run.id, "acted")).toBe(true);
    expect((await verifyRunToolToken(f.db, machineId, token)).ok).toBe(false);
    expect(await talkStateOf(f.db, run.id)).toBe("work");
    expect(await talkRefuses(f.db, run, act)).toBe(false);
    const [after] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, run.id));
    expect(after).toMatchObject({ transcript: null, brainSessionId: null, status: "running" });
  });

  test("an answer's own status decides, never a word inside it", () => {
    expect(["", "Status: blocked", "- **Status:** partial", "ok\nStatus: bloqueado"].every(talkFellShort)).toBe(true);
    expect(["Status: done", "The PR was blocked yesterday.", "Order status: shipped"].some(talkFellShort)).toBe(false);
  });
});
