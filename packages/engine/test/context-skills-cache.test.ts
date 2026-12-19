import { afterEach, describe, expect, test } from "bun:test";
import { asc, eq, schema } from "@dougbot/db";
import { laidOut, type ModelRequest } from "@dougbot/providers";
import { type ContextBlock, drainOutbox, postPersonMessage, thisTurnText, turnNotes } from "../src";
import { type Fixture, setup } from "./fixtures";

/**
 * docs/adr/0050-stable-prompt-prefix.md: what the trigger's words match among the skills (built-in knowledge such as web-scraping) changes from one
 * request to the next. In the API brain's system it moved the cached prefix: the next run in the same place read none of
 * the conversation from the cache. The model brain reads it with the turn's notes, after the trigger, instead.
 */

let f: Fixture;
afterEach(async () => {
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

/** The system as the adapters send it (the per-turn blocks left out, read after the trigger). */
const sentSystem = (r: ModelRequest) => {
  const sent = laidOut(r);
  return typeof sent.system === "string"
    ? sent.system
    : sent.system.map((b) => `${b.cache ? "[cache] " : ""}${b.text}`).join("\n\n");
};
const sentTrigger = (r: ModelRequest) => JSON.stringify(laidOut(r).messages.at(-1)?.content);

test("skills matched by the request don't change the API brain's cached system prefix; the model still reads them", async () => {
  f = await setup({ skillTools: true, reply: () => ({ chunks: ["ok"] }) });
  for (const body of ["@dev oi", "@dev e aí, tudo certo?", "@dev raspa os preços da loja https://loja.example"]) {
    await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, { body });
    await drainOutbox(f.db, f.handlers);
  }
  const [, before, scraping] = f.provider.calls.map((c) => c.request);
  if (!before || !scraping) throw new Error("three calls expected");

  // The same system, byte for byte, with or without a matched built-in knowledge.
  expect(sentSystem(scraping)).toBe(sentSystem(before));
  // The model still reads it, with this turn's notes after the request.
  expect(sentTrigger(scraping)).toContain("web-scraping");
  expect(sentTrigger(before)).not.toContain("web-scraping");

  // And the prefix check agrees: nothing broke between the two runs.
  const steps = await f.db
    .select({ data: schema.agentRunSteps.data })
    .from(schema.agentRunSteps)
    .where(eq(schema.agentRunSteps.kind, "model_call"))
    .orderBy(asc(schema.agentRunSteps.createdAt));
  expect(steps.at(-1)?.data.prefix).toMatchObject({ changed: [], broke: null });
});

test("a workspace skill matched by the request is reminded after the trigger without changing the cached system", async () => {
  f = await setup({ skillTools: true, reply: () => ({ chunks: ["ok"] }) });
  const [skill] = await f.db
    .insert(schema.skills)
    .values({
      orgId: f.org.id,
      slug: "proposta-comercial",
      name: "proposta-comercial",
      description: "Modelo obrigatório de proposta comercial da Gallindo.",
      body: "# Proposta comercial\n\nValidade: 15 dias.",
      source: "custom",
    } as never)
    .returning();
  await f.db
    .insert(schema.agentSkills)
    .values({ orgId: f.org.id, agentId: f.agent.id, skillId: skill?.id as string, enabled: true });

  for (const body of ["@dev oi", "@dev escreve uma proposta curta pra Padaria Aurora"]) {
    await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, { body });
    await drainOutbox(f.db, f.handlers);
  }
  const [before, matched] = f.provider.calls.map((c) => c.request);
  if (!before || !matched) throw new Error("two calls expected");

  // The available-skills system block (and so the cache prefix) stays byte-for-byte the same; the reminder rides the
  // request's turn notes after the trigger, where the model reads it right before answering.
  expect(sentSystem(matched)).toBe(sentSystem(before));
  expect(sentTrigger(before)).not.toContain("# Skill match");
  expect(sentTrigger(matched)).toContain("## Skill match");
  expect(sentTrigger(matched)).toContain("proposta-comercial");
  expect(sentTrigger(matched)).toContain("load_skill");
});

describe("turnNotes with a block the trigger changes", () => {
  const skills: ContextBlock = {
    text: "# Available skills\n- relatorio: own\n- web-scraping: built-in",
    apiSplit: {
      system: "# Available skills\n- relatorio: own",
      notes: "# Skills for this request\n- web-scraping: built-in",
    },
  };
  const now: ContextBlock = { turn: true, text: "# Now\n10:00" };
  const messages = [{ role: "user" as const, content: "[Ana] raspa a loja" }];

  test("the model brain keeps the block's own part in the system and reads the rest after the trigger", () => {
    const laid = turnNotes([{ text: "rules" }, skills, now], 0, messages);
    expect(laid.system[1]?.text).toBe("# Available skills\n- relatorio: own");
    expect(laid.system[1]?.after).toBeUndefined();
    expect(laid.notes?.text).toContain("## Skills for this request\n- web-scraping: built-in");
    // Nothing of its own: out of the system.
    const bare = turnNotes([{ text: "rules" }, { ...skills, apiSplit: { system: "", notes: "x" } }, now], 0, messages);
    expect(bare.system[1]?.after).toBe(true);
  });

  test("computer brains and older runs read the whole block where it was", () => {
    // A computer brain's "# This turn" doesn't get it, and its system text is the block's whole text (`b.text`).
    expect(thisTurnText([{ text: "rules" }, skills, now])).not.toContain("Skills for this request");
    // A run saved before the notes moved after the trigger (no `notesAt`): as before.
    expect(turnNotes([{ text: "rules" }, skills, now], undefined, messages).system[1]).toBe(skills);
  });
});
