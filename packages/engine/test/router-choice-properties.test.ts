import { afterEach, beforeEach, expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import {
  AGENT_CHIME_IN_MAX_HOP,
  AGENT_CHIME_IN_SCORE,
  type Agent,
  buildRunContext,
  CHANNEL_LEAD_PROMPT,
  createAgent,
  DEFAULT_NEED,
  DEFAULT_ROUTER_POLICY,
  insertMessage,
  loadReplyPolicy,
  type Message,
  RouterChainEnd,
  type RoutingInput,
  type RoutingResult,
  routeMessage,
  setChannelLeadMode,
} from "../src";
import { addMember, type Fixture, setup } from "./fixtures";

let f: Fixture;
beforeEach(async () => {
  f = await setup();
  await setChannelLeadMode(f.db, f.owner.id, f.org.id, "explicit");
});
afterEach(async () => {
  await f.close();
});

const teammate = (handle: string) =>
  createAgent(f.db, f.owner.id, f.org.id, { name: handle, handle }, { model: f.agent.model });

// A fresh channel isolates history and the hourly fallback cap. Finish the previous example's
// queued runs so they don't fill an agent's concurrent task limit across channels.
async function room(agents: Agent[], { other, lead }: { other?: string; lead?: Agent } = {}) {
  const orgId = f.org.id;
  const channelId = crypto.randomUUID();
  await f.db.update(schema.agentRuns).set({ status: "done" }).where(eq(schema.agentRuns.status, "queued"));
  await f.db.insert(schema.channels).values({
    id: channelId,
    orgId,
    name: `routing-${channelId}`,
    leadMode: lead ? "agent" : "none",
    leadAgentId: lead?.id,
  });
  await f.db
    .insert(schema.channelMembers)
    .values([
      { orgId, channelId, userId: f.owner.id },
      ...(other ? [{ orgId, channelId, userId: other }] : []),
      ...agents.map(({ id }) => ({ orgId, channelId, agentId: id })),
    ]);
  let time = Date.now() - 60_000;
  return (body: string, { agent, threadId, hop = 1 }: { agent?: Agent; threadId?: string; hop?: number } = {}) =>
    insertMessage(f.db, {
      orgId,
      channelId,
      threadId,
      author: agent
        ? { type: "agent", agentId: agent.id, runId: null, stretchId: null, hop }
        : { type: "person", userId: f.owner.id },
      body,
      createdAt: new Date(++time),
    });
}

async function route(message: Message, scores: RoutingResult | RouterChainEnd) {
  const seen: RoutingInput[] = [];
  const result = await routeMessage(
    {
      db: f.db,
      policy: { ...DEFAULT_ROUTER_POLICY, maxHops: 4 },
      strategy: {
        name: "fixed",
        async decide(input) {
          seen.push(input);
          if (scores instanceof RouterChainEnd) throw scores;
          return scores;
        },
      },
    },
    { orgId: f.org.id, messageId: message.id },
  );
  const [decision] = await f.db
    .select()
    .from(schema.routingDecisions)
    .where(eq(schema.routingDecisions.messageId, message.id));
  expect(seen).toHaveLength(result.skipped || decision?.strategy === "rule:people" ? 0 : 1);
  expect(decision?.selectedAgentIds).toEqual(result.selected);
  expect(result.runs.map((r) => r.agentId)).toEqual(result.selected ?? []);
  return { ...result, input: seen[0], decision };
}

test("0c14709659 25f14870a3 a lone agent keeps the strategy's decision even as channel lead", async () => {
  for (const lead of [undefined, f.agent]) {
    for (const needsAgent of [0, DEFAULT_NEED, 1]) {
      for (const score of [0, 1]) {
        const say = await room([f.agent], { lead });
        await say("Já conferi o título.", { agent: f.agent });
        const result = await route(await say("Pode revisar o texto?"), {
          agents: [{ agentId: f.agent.id, score }],
          needsAgent,
        });
        expect(result.input?.aloneWith).toBe(f.agent.handle);
        expect(result.input?.hasChannelLead).toBe(Boolean(lead));
        expect(result.selected).toEqual(score === 1 ? [f.agent.id] : []);
        expect(result.decision?.strategy).toBe("fixed");
      }
    }
  }
});

test("38c1ec80ba 1c3f29b25d da174235e8 a greeting alone with the team reaches one agent with guidance to answer", async () => {
  const qa = await teammate("qa");
  const bia = await addMember(f.db, f.org.id, "member", "Bia");
  for (const lead of [undefined, f.agent]) {
    for (const other of [undefined, bia.id]) {
      for (const [body, emoji] of [
        ["bom dia!", "☀️"],
        ["obrigada!", "🙏"],
      ] as const) {
        const say = await room([f.agent, qa], { other, lead });
        const result = await route(await say(body), {
          agents: [{ agentId: qa.id, score: 0.3 }],
          needsAgent: 0.1,
          social: { react: true, emoji },
        });
        expect(result.input?.aloneWith).toBeNull();
        if (other || emoji === "🙏") {
          expect(result.selected).toEqual([]);
          continue;
        }
        // ADR 0137 retired the coordinator. The lead or best candidate gets the greeting rule through its pass policy.
        const answering = lead ?? qa;
        expect(result.selected).toEqual([answering.id]);
        expect(result.decision?.strategy).toBe(lead ? "rule:lead" : "rule:alone");
        expect(result.reacted).toBeUndefined();
        const [run] = result.runs;
        if (!run) throw new Error("Missing greeting run");
        const policy = await loadReplyPolicy(f.db, f.org.id, run.id);
        expect(policy?.mayPass).toBe(true);
        const context = await buildRunContext(f.db, run, answering, { maxMessages: 10, mayPass: policy?.mayPass });
        const why = context.system.find((block) => block.text.startsWith("# Why you were called"));
        expect(why?.text).toMatch(/A greeting.*one short friendly line/);
        expect(context.system.some((block) => block.text.includes(CHANNEL_LEAD_PROMPT))).toBe(Boolean(lead));
      }
    }
  }
});

test("c8538da64b a short follow-up stays with the latest speaker across both orders and thread locations", async () => {
  const qa = await teammate("qa");
  for (const [first, last] of [
    [f.agent, qa],
    [qa, f.agent],
  ] as const) {
    for (const location of ["channel", "thread", "back in channel"]) {
      const say = await room([first, last]);
      const root = await say(`@${first.handle} como está a revisão?`);
      expect(root.mentionedAgentIds).toEqual([first.id]);
      const threadId = location === "channel" ? undefined : root.id;
      await say("Já conferi o texto.", { agent: first, threadId });
      await say("Encontrei uma divergência.", { agent: last, threadId });
      const next = await say("Você confirmou?", { threadId: location === "thread" ? threadId : undefined });
      const result = await route(next, {
        agents: [
          { agentId: first.id, score: 0.75 },
          { agentId: last.id, score: 0.65 },
        ],
        needsAgent: 1,
      });
      expect(result.input?.continuityHandle).toBe(last.handle);
      expect(result.selected).toEqual([last.id]);
      expect(result.decision?.reason).toStartWith("follow-up");
    }
  }
});

test("3125e0b182 3b15a005a4 a thanks after an answer starts no run and only the answering agent may react", async () => {
  const qa = await teammate("qa");
  for (const lead of [undefined, qa]) {
    for (const mention of ["", "@dev "]) {
      for (const social of [undefined, { react: true, emoji: "🙏" }]) {
        const say = await room([f.agent, qa], { lead });
        await say(`${mention}o texto ficou pronto?`);
        await say("Já está no Drive.", { agent: f.agent });
        await say("Os testes terminaram.", { agent: qa });
        const result = await route(await say("valeu"), { agents: [], needsAgent: 0, social });
        expect(result.selected).toEqual([]);
        expect(result.reacted).toEqual(social ? { agentId: f.agent.id, reaction: "🙏" } : undefined);
      }
    }
  }
});

test("25f14870a3 de5655f111 the previous speaker owes a reply at the need threshold or on a question unless routing failed", async () => {
  const qa = await teammate("qa");
  const bia = await addMember(f.db, f.org.id, "member", "Bia");
  for (const mark of [".", "?", "？", "؟"]) {
    for (const step of ["low", "threshold", "failed", "skipped"]) {
      const say = await room([f.agent, qa], { other: bia.id, lead: f.agent });
      await say("A revisão está pronta.", { agent: qa });
      const message = await say(`O restante eu confiro depois do almoço${mark}`);
      const result = await route(
        message,
        step === "failed" || step === "skipped"
          ? new RouterChainEnd(step === "failed" ? ["timeout"] : [])
          : { agents: [], needsAgent: step === "threshold" ? DEFAULT_NEED : DEFAULT_NEED - Number.EPSILON },
      );
      if (step === "skipped" || (step === "low" && mark === ".")) {
        expect(result.selected).toEqual([]);
        continue;
      }
      expect(result.selected).toEqual([qa.id]);
      expect(result.decision?.strategy).toBe("rule:default");
      const [run] = result.runs;
      if (!run) throw new Error("Missing fallback run");
      expect((await loadReplyPolicy(f.db, f.org.id, run.id))?.mayPass).toBe(step === "failed");
    }
  }
});

test("d97b7350ac unmentioned agent replies enter the outbox below the hop limit and can bring in one new voice", async () => {
  const qa = await teammate("qa");
  const ops = await teammate("ops");
  const writer = await teammate("writer");
  for (const lead of [undefined, f.agent]) {
    for (const hop of [AGENT_CHIME_IN_MAX_HOP - 1, AGENT_CHIME_IN_MAX_HOP, AGENT_CHIME_IN_MAX_HOP + 1]) {
      for (const score of [AGENT_CHIME_IN_SCORE - Number.EPSILON, AGENT_CHIME_IN_SCORE, 1]) {
        const say = await room([f.agent, qa, ops, writer], { lead });
        const root = await say("Revisão em andamento.", { agent: f.agent });
        const message = await say("Há um erro na publicação.", { agent: qa, threadId: root.id, hop });
        const jobs = await f.db
          .select({ kind: schema.outbox.kind, payload: schema.outbox.payload })
          .from(schema.outbox)
          .where(eq(schema.outbox.dedupeKey, `message.posted:${message.id}`));
        const deep = hop >= AGENT_CHIME_IN_MAX_HOP;
        expect(jobs).toEqual(deep ? [] : [{ kind: "message.posted", payload: { messageId: message.id } }]);
        const result = await route(message, {
          agents: [
            { agentId: f.agent.id, score: 1 },
            { agentId: qa.id, score: 1 },
            { agentId: ops.id, score },
            { agentId: writer.id, score: score - 0.05 },
          ],
          forEveryone: 1,
          needsAgent: 1,
        });
        if (deep || lead) {
          expect(result.skipped).toBe(deep ? "hop_limit" : "no_candidates");
          continue;
        }
        expect(result.seenBy?.sort()).toEqual([ops.id, writer.id].sort());
        expect(result.runs.map((r) => [r.agentId, r.hop])).toEqual(
          score >= AGENT_CHIME_IN_SCORE ? [[ops.id, hop + 1]] : [],
        );
      }
    }
  }
});

test("af19b06870 only a person is @mentioned, even when the question discusses an agent by name", async () => {
  const bia = await addMember(f.db, f.org.id, "admin", "Bia");
  await f.db
    .update(schema.organizationMembers)
    .set({ handle: "bia" })
    .where(eq(schema.organizationMembers.userId, bia.id));
  const qa = await teammate("qa");
  const unexpected = [];
  // An administrator can also be @mentioned without joining the channel (ADR 0151).
  for (const other of [bia.id, undefined]) {
    for (const subject of ["relatório", "relatório do Dev"]) {
      for (const needsAgent of [0, 1]) {
        const say = await room([f.agent, qa], { other });
        const message = await say(`@bia, você leu o ${subject}?`);
        expect(message.mentionedUserIds).toEqual([bia.id]);
        expect(message.mentionedAgentIds).toEqual([]);
        const result = await route(message, { agents: [{ agentId: qa.id, score: 1 }], needsAgent });
        expect(result.decision?.reason).toContain("for people");
        if (result.selected?.length)
          unexpected.push({ body: message.body, member: Boolean(other), needsAgent, reason: result.decision?.reason });
      }
    }
  }
  expect(unexpected).toEqual([]);
});
