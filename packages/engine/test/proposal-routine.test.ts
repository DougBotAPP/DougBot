import { afterEach, describe, expect, test } from "bun:test";
import { and, eq, schema } from "@dougbot/db";
import { decideProposal, openPersonAgentDm, proposeChange } from "../src";
import { type Fixture, setup } from "./fixtures";

let f: Fixture;
afterEach(async () => {
  await f?.close();
});

/** An idea of the fixture's agent: a rule for its instructions, carrying a routine to make (or not). */
async function idea(routine: boolean, change = "Toda sexta às 17h, monte o relatório da semana.") {
  const dm = await openPersonAgentDm(f.db, f.org.id, f.owner.id, f.agent.id);
  const made = await proposeChange(
    { db: f.db, pubsub: f.pubsub, judge: f.context.judge },
    {
      orgId: f.org.id,
      agentId: f.agent.id,
      target: "agent_instructions",
      change,
      rationale: "Relatório toda sexta: já fiz 3 vezes à mão.",
      requesterId: f.owner.id,
      ...(routine
        ? {
            routine: {
              name: "Relatório toda sexta",
              prompt: "Monte o relatório da semana dos clientes e me mostre antes de mandar.",
              rule: { freq: "weekly", byWeekday: ["FR"], time: "17:00" },
              channelId: dm.id,
              threadId: null,
            },
          }
        : {}),
    },
  );
  const [p] = made.proposals;
  if (!p) throw new Error("no proposal");
  return { p, dm };
}

const routinesOf = () =>
  f.db
    .select()
    .from(schema.routines)
    .where(and(eq(schema.routines.orgId, f.org.id), eq(schema.routines.agentId, f.agent.id)));
const instructions = async () =>
  (await f.db.select().from(schema.agents).where(eq(schema.agents.id, f.agent.id)))[0]?.instructions ?? "";

describe("an idea that is a routine to make (Decisões' Criar rotina)", () => {
  test("accepting it makes the routine as the person, in the conversation it names, and leaves the text alone", async () => {
    f = await setup();
    const { p, dm } = await idea(true);
    expect(p.routine?.name).toBe("Relatório toda sexta");
    const before = await instructions();
    const decided = await decideProposal(f.db, f.owner.id, f.org.id, p.id, "accept", { pubsub: f.pubsub });
    expect(decided.status).toBe("accepted");
    const made = await routinesOf();
    expect(made).toHaveLength(1);
    expect(made[0]?.name).toBe("Relatório toda sexta");
    expect(made[0]?.createdByUserId).toBe(f.owner.id);
    expect(made[0]?.triggerType).toBe("schedule");
    expect(JSON.stringify(made[0]?.target)).toContain(dm.id);
    expect(JSON.stringify(made[0]?.rule)).toContain("FR");
    // Its text is not the agent's to carry: the routine asks it each Friday.
    expect(await instructions()).toBe(before);
  });

  test("a plain idea changes the text and makes no routine; refusing a routine idea makes none", async () => {
    f = await setup();
    const plain = await idea(false);
    expect(plain.p.routine ?? null).toBeNull();
    await decideProposal(f.db, f.owner.id, f.org.id, plain.p.id, "accept", { pubsub: f.pubsub });
    expect(await instructions()).toContain("Toda sexta às 17h");
    expect(await routinesOf()).toHaveLength(0);
    const asked = await idea(true, "Toda segunda, revise a pauta.");
    await decideProposal(f.db, f.owner.id, f.org.id, asked.p.id, "reject", { pubsub: f.pubsub });
    expect(await routinesOf()).toHaveLength(0);
  });
});
