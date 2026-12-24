import { afterEach, describe, expect, test } from "bun:test";
import { sealSecret, secretAad } from "@dougbot/adapters";
import { and, asc, eq, isNull, schema } from "@dougbot/db";
import type { ModelRequest } from "@dougbot/providers";
import {
  answerQuestion,
  createJobHandlers,
  declineSecret,
  deliverSecret,
  drainOutbox,
  executeToolForRun,
  expireSecretRequests,
  grantScopes,
  type MachineHub,
  postPersonMessage,
  releaseSecretWaits,
  SECRET_TTL_MS,
  type SecretRequestView,
  setAgentComputerTarget,
  taskManager,
} from "../src";
import { runAuthorityById } from "../src/authority";
import { computerPrompt } from "../src/brains/prompt";
import { isAgentOnlyNotice } from "../src/notices";
import { scriptedCli, statusOf } from "./cli-session-fixtures";
import { type Fixture, setup } from "./fixtures";
import { fakeRunner, pairMachine, RUNNER } from "./machine-fixtures";

// A request for a secret nobody answers right away (docs/adr/0027-secrets-to-agent-computers.md, addendum of
// 2026-12-24): its run goes on after 15 minutes, its card stays open for a day, and the answer brings the agent back.

let f: Fixture;
afterEach(async () => {
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.machineHub?.stop();
  await current?.close();
});

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** What a runner keeps an unanswered request's key for, as it says in its `keypair` answer. */
const KEEPS_MS = 25 * HOUR;
const VALUE = "npm_s3cr3t_value_0123456789";

const lastText = (req: ModelRequest) => JSON.stringify(req.messages.at(-1)?.content);

const ASK_BETA = {
  name: "ask_user",
  input: {
    why: "A versão muda para quem já usa o pacote, e isso é uma escolha sua.",
    question: "Publico como beta?",
    choices: ["Sim", "Não"],
  },
};

interface World {
  /** More of the request's input: its `code`, its `site`. */
  input?: Record<string, unknown>;
  keepsMs?: number;
  /** What the agent does once it reads that nobody gave it yet. */
  meanwhile?: (req: ModelRequest) => unknown;
}

/** @dev asks for NPM_TOKEN to publish a package, and publishes once it reads that the token came. */
async function world({ input = {}, keepsMs, meanwhile }: World = {}) {
  const read: string[] = [];
  f = await setup({
    machines: true,
    askUser: true,
    reply: ((req: ModelRequest) => {
      const last = lastText(req);
      read.push(last);
      if (last.includes("was delivered to your computer")) return { chunks: ["Pacote publicado."] };
      if (last.includes("you stopped waiting"))
        return meanwhile?.(req) ?? { chunks: ["Deixei o pacote montado. Falta só o token do npm."] };
      if (last.includes("tool_result")) return { chunks: ["Certo."] };
      if (last.includes("publica"))
        return {
          chunks: ["Preciso do token do npm."],
          toolUses: [
            { name: "request_secret", input: { name: "NPM_TOKEN", purpose: "publicar o pacote no npm", ...input } },
          ],
        };
      return { chunks: ["ok"] };
    }) as never,
  });
  await grantScopes(f.db, f.org.id, f.agent.id, [{ connectionId: null, scope: "sandbox:run" }]);
  const deps = { db: f.db, pubsub: f.pubsub, publicUrl: "https://chat.example.com" };
  const paired = await pairMachine(deps, f.owner.id, f.org.id, { name: "Build box", ...RUNNER, exec: true });
  const runner = fakeRunner(f.machineHub as MachineHub, { sites: true, ...(keepsMs ? { keepsMs } : {}) });
  await runner.hello(paired.token);
  await setAgentComputerTarget(deps, f.owner.id, f.org.id, f.agent.id, paired.machineId);
  await say("@dev publica o pacote");
  const row = await request();
  return { runner, read, row, run: await runOf(row.runId) };
}

const say = async (body: string) => {
  const m = await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, { body });
  await drainOutbox(f.db, f.handlers);
  return m;
};
const requests = () => f.db.select().from(schema.secretRequests).orderBy(asc(schema.secretRequests.createdAt));
const request = async () => {
  const [row] = await requests();
  if (!row) throw new Error("no secret request");
  return row;
};
const runs = () => f.db.select().from(schema.agentRuns).orderBy(asc(schema.agentRuns.createdAt));
const runOf = async (id: string) => {
  const run = (await runs()).find((r) => r.id === id);
  if (!run) throw new Error("no run");
  return run;
};
const secretDeps = () => ({ ...(f.sandboxDeps as NonNullable<typeof f.sandboxDeps>), pubsub: f.pubsub });
const give = async (row: Awaited<ReturnType<typeof request>>) => {
  const target: SecretRequestView["target"] = row.site ? { kind: "site", site: row.site } : { kind: "env" };
  const box = await sealSecret(
    row.publicKey,
    VALUE,
    secretAad({ requestId: row.id, orgId: f.org.id, name: row.name, target }),
  );
  await deliverSecret(secretDeps(), f.owner.id, f.org.id, row.id, box);
  await drainOutbox(f.db, f.handlers);
};
/** The minute the workers look, `after` the request was made. */
const at = (row: { createdAt: Date }, after: number) => new Date(row.createdAt.getTime() + after);
const release = async (now: Date) => {
  const released = await releaseSecretWaits({ db: f.db }, now);
  await drainOutbox(f.db, f.handlers);
  return released;
};
const expire = async (now: Date) => {
  const expired = await expireSecretRequests({ db: f.db, pubsub: f.pubsub }, now);
  await drainOutbox(f.db, f.handlers);
  return expired;
};
/** What the agent wrote to people. */
const replies = async () =>
  (await f.db.select().from(schema.messages))
    .filter((m) => m.authorType === "agent" && !m.meta.secretRequest && !m.meta.notice)
    .map((m) => m.body);
const inbox = () =>
  f.db
    .select()
    .from(schema.notifications)
    .where(and(eq(schema.notifications.kind, "secret_request"), isNull(schema.notifications.doneAt)));

describe("a secret nobody gives right away", () => {
  test("after 15 minutes the run goes on with what doesn't need it, and the card stays open for a day", async () => {
    const { row, run } = await world({ keepsMs: KEEPS_MS });
    expect(run.status).toBe("waiting_input");
    expect(row.expiresAt.getTime() - row.createdAt.getTime()).toBeGreaterThan(SECRET_TTL_MS - MINUTE);
    expect(row.expiresAt.getTime() - row.createdAt.getTime()).toBeLessThanOrEqual(SECRET_TTL_MS + MINUTE);

    // Before its time nothing moves.
    expect(await release(at(row, 14 * MINUTE))).toBe(0);
    expect((await runOf(run.id)).status).toBe("waiting_input");

    expect(await release(at(row, 16 * MINUTE))).toBe(1);
    expect((await runOf(run.id)).status).toBe("done");
    expect(await replies()).toContain("Deixei o pacote montado. Falta só o token do npm.");
    // The person can still answer it where it was, and their inbox still has it.
    expect(await expire(at(row, 16 * MINUTE))).toBe(0);
    expect((await request()).status).toBe("pending");
    expect(await inbox()).toHaveLength(1);
    // Once is enough.
    expect(await release(at(row, 17 * MINUTE))).toBe(0);
  });

  test("given hours later: the agent goes back to the task by itself, for the same person, and says it is done", async () => {
    const { row, run, read, runner } = await world({ keepsMs: KEEPS_MS });
    await release(at(row, 16 * MINUTE));
    const before = (await runs()).length;

    await give(row);
    expect(runner.secrets.get("NPM_TOKEN")).toBe(VALUE);
    const all = await runs();
    expect(all).toHaveLength(before + 1);
    const back = all.at(-1);
    if (!back) throw new Error("no run came back");
    expect(back.status).toBe("done");
    expect(await replies()).toContain("Pacote publicado.");
    // It reads what came, what for and what it was asked, never the value.
    const told = read.at(-1) as string;
    expect(told).toContain("NPM_TOKEN was delivered to your computer");
    expect(told).toContain("publicar o pacote no npm");
    expect(told).toContain("publica o pacote");
    expect(told).toContain("without asking the person again");
    expect(read.join("\n")).not.toContain(VALUE);
    // On behalf of who asked, as the first run was.
    const authority = await runAuthorityById(f.db, f.org.id, back.id);
    expect(authority).toEqual(await runAuthorityById(f.db, f.org.id, run.id));
    expect(authority).toMatchObject({ kind: "person", personId: f.owner.id });
    // People never read the notice itself.
    const [notice] = (await f.db.select().from(schema.messages)).filter((m) => m.body.includes("was delivered to"));
    expect(isAgentOnlyNotice(notice?.meta)).toBe(true);
    expect(await inbox()).toHaveLength(0);
  });

  test("the run it left is paused on a question by then: the answer to that still brings it back", async () => {
    const { row, run } = await world({
      keepsMs: KEEPS_MS,
      meanwhile: () => ({
        chunks: [],
        toolUses: [ASK_BETA],
      }),
    });
    await release(at(row, 16 * MINUTE));
    expect((await runOf(run.id)).status).toBe("waiting_input");
    const [q] = await f.db.select().from(schema.agentQuestions);
    if (!q) throw new Error("no question");
    // The secret it went on without is still open, and holds nothing.
    expect(await release(at(row, 20 * MINUTE))).toBe(0);
    await answerQuestion({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, q.id, { choice: "Sim" });
    await drainOutbox(f.db, f.handlers);
    expect((await runOf(run.id)).status).toBe("done");
    expect((await request()).status).toBe("pending");
  });

  test("declined later: written for the agent, and nobody is woken for it", async () => {
    const { row } = await world({ keepsMs: KEEPS_MS });
    await release(at(row, 16 * MINUTE));
    const before = (await runs()).length;
    await declineSecret({ db: f.db, pubsub: f.pubsub, sandbox: f.sandboxDeps }, f.owner.id, f.org.id, row.id);
    await drainOutbox(f.db, f.handlers);
    expect(await runs()).toHaveLength(before);
    const notices = (await f.db.select().from(schema.messages)).filter((m) => m.body.includes("declined to give"));
    expect(notices).toHaveLength(1);
    // The next message the person writes is a run that knows it.
    await say("@dev e agora?");
    expect(await runs()).toHaveLength(before + 1);
  });

  test("nobody within the day: it closes, says a day, and wakes nobody", async () => {
    const { row, runner } = await world({ keepsMs: KEEPS_MS });
    await release(at(row, 16 * MINUTE));
    const before = (await runs()).length;
    expect(await expire(at(row, 25 * HOUR))).toBe(1);
    expect((await request()).status).toBe("expired");
    expect(runner.keys.has(row.id)).toBe(false);
    expect(await runs()).toHaveLength(before);
    expect(await inbox()).toHaveLength(0);
    const [notice] = (await f.db.select().from(schema.messages)).filter((m) =>
      m.body.includes("No one gave NPM_TOKEN"),
    );
    expect(notice?.body).toContain("within a day");
  });

  test("a one-time code is worth nothing later: its card still closes after 15 minutes", async () => {
    const { row, run } = await world({
      keepsMs: KEEPS_MS,
      input: { name: "LOGIN_CODE", site: "app.example.com", code: { digits: 6 }, purpose: "entrar para publicar" },
    });
    expect(row.codeDigits).toBe(6);
    expect(Math.round((row.expiresAt.getTime() - row.createdAt.getTime()) / MINUTE)).toBe(15);
    expect(await release(at(row, 16 * MINUTE))).toBe(0);
    expect(await expire(at(row, 16 * MINUTE))).toBe(1);
    expect((await runOf(run.id)).status).toBe("done");
  });

  test("a computer from before drops the key after an hour: the card closes ahead of that", async () => {
    const { row } = await world();
    expect(Math.round((row.expiresAt.getTime() - row.createdAt.getTime()) / MINUTE)).toBe(55);
    // Its run still goes on after 15 minutes, and an answer within the hour still brings it back.
    expect(await release(at(row, 16 * MINUTE))).toBe(1);
    await give(row);
    expect(await replies()).toContain("Pacote publicado.");
  });

  test("asked again while its card is open: answered at once, with no second card and no new wait", async () => {
    let again = 0;
    const { row, run } = await world({
      keepsMs: KEEPS_MS,
      meanwhile: () =>
        again++ === 0
          ? {
              chunks: [],
              toolUses: [{ name: "request_secret", input: { name: "NPM_TOKEN", purpose: "publicar o pacote no npm" } }],
            }
          : { chunks: ["Deixei o pacote montado."] },
    });
    // The clock the tool reads is the real one: the request is made to look 16 minutes old.
    await f.db
      .update(schema.secretRequests)
      .set({ createdAt: new Date(Date.now() - 16 * MINUTE) })
      .where(eq(schema.secretRequests.id, row.id));
    expect(await release(new Date())).toBe(1);
    expect(again).toBe(2);
    expect(await requests()).toHaveLength(1);
    expect((await runOf(run.id)).status).toBe("done");
    expect(await replies()).toContain("Deixei o pacote montado.");
  });

  test("given at the very minute the workers look: the run reads the secret itself, once", async () => {
    const { row, run, read } = await world({ keepsMs: KEEPS_MS });
    await give(row);
    expect(await release(at(row, 16 * MINUTE))).toBe(0);
    expect((await runOf(run.id)).status).toBe("done");
    expect(await runs()).toHaveLength(1);
    expect(read.filter((r) => r.includes("was delivered to your computer"))).toHaveLength(1);
  });

  test("a task that went on without its secret no longer reads as waiting on the person", async () => {
    const { row, run } = await world({
      keepsMs: KEEPS_MS,
      meanwhile: () => ({
        chunks: [],
        toolUses: [ASK_BETA],
      }),
    });
    const cardOf = async () =>
      (await taskManager(f.db, f.owner.id, f.org.id)).tasks.find((t) => t.runId === run.id)?.work?.card;
    expect(row.messageId).not.toBeNull();
    expect(await cardOf()).toBe(row.messageId);
    await f.db
      .update(schema.secretRequests)
      .set({ createdAt: new Date(Date.now() - 16 * MINUTE) })
      .where(eq(schema.secretRequests.id, row.id));
    await release(new Date());
    const [q] = await f.db.select().from(schema.agentQuestions);
    // The older card is the secret's, but it is the question that holds the task.
    expect(await cardOf()).toBe(q?.messageId);
  });
});

describe("the same on a computer's own AI, as a CLI session", () => {
  test("its session goes on without the secret, and again by itself once it comes", async () => {
    f = await setup({ machines: true });
    await grantScopes(f.db, f.org.id, f.agent.id, [{ connectionId: null, scope: "sandbox:run" }]);
    const deps = { db: f.db, pubsub: f.pubsub, publicUrl: "https://chat.example.com" };
    const { token, machineId } = await pairMachine(deps, f.owner.id, f.org.id, {
      name: "Build box",
      ...RUNNER,
      exec: true,
    });
    const runner = fakeRunner(f.machineHub as MachineHub, { sites: true, keepsMs: KEEPS_MS });
    await runner.hello(token);
    await f.db
      .update(schema.agents)
      .set({ machineId, brain: "claude_code", cliSession: true })
      .where(eq(schema.agents.id, f.agent.id));
    const prompts: string[] = [];
    const { brain, seen } = scriptedCli((n, turn) => {
      prompts.push(computerPrompt(turn));
      return (async function* () {
        if (n === 0) {
          const input = { name: "NPM_TOKEN", purpose: "publicar o pacote no npm", target: "env" };
          const call = { id: "ask-1", name: "request_secret", input };
          const id = { orgId: turn.orgId, agentId: turn.agentId, runId: turn.runId, machineId };
          yield {
            type: "tool_call" as const,
            ...call,
            executed: await executeToolForRun(f.jobDeps, id, call),
          };
          yield { type: "usage" as const, input: 10, output: 2, source: "plan" as const };
          yield { type: "done" as const, text: "" };
        } else if (n === 1) yield { type: "done" as const, text: "Deixei o pacote montado. Falta só o token do npm." };
        else yield { type: "done" as const, text: "Pacote publicado." };
      })();
    });
    f.handlers = createJobHandlers({
      ...f.jobDeps,
      brains: { claude_code: () => brain },
      machines: { status: async (id) => statusOf(id) },
    });
    await say("@dev publica o pacote");
    const row = await request();
    expect((await runOf(row.runId)).status).toBe("waiting_input");
    expect(seen).toHaveLength(1);

    expect(await release(at(row, 16 * MINUTE))).toBe(1);
    expect((await runOf(row.runId)).status).toBe("done");
    expect(seen).toHaveLength(2);
    expect(seen[1]?.session).toMatchObject({ id: seen[0]?.session?.id, resume: true });
    expect(prompts[1]).toContain("What came of your waiting call:\nrequest_secret: No one gave NPM_TOKEN yet");
    expect(await replies()).toContain("Deixei o pacote montado. Falta só o token do npm.");

    await give(row);
    expect(runner.secrets.get("NPM_TOKEN")).toBe(VALUE);
    expect(seen).toHaveLength(3);
    expect(prompts[2]).toContain("NPM_TOKEN was delivered to your computer");
    expect(prompts[2]).toContain("publica o pacote");
    expect(prompts.join("\n")).not.toContain(VALUE);
    expect(await replies()).toContain("Pacote publicado.");
  });
});
