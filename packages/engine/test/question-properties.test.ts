import { afterEach, beforeEach, expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import { ConflictError, ForbiddenError } from "../src/errors";
import {
  answerQuestion,
  createAskUserToolSource,
  dismissQuestion,
  NOT_A_QUESTION,
  QUESTION_MAX_CHARS,
  questionTooLong,
  questionView,
  withdrawQuestion,
} from "../src/questions";
import { addMember, type Fixture, setup } from "./fixtures";
import { runContext } from "./mail-fixtures";

let f: Fixture;
beforeEach(async () => {
  f = await setup();
});
afterEach(() => f.close());

test("26b0cf65d8 781dd5d5bd: a card has a question or distinct choices, and never silently truncates", async () => {
  const ctx = await runContext(f);
  const [tool] = await createAskUserToolSource({ conductJudges: false }).tools(ctx);
  if (!tool) throw new Error("Missing ask_user");
  for (const mark of ["", ".", ";", "?", "？", "؟", "¿"]) {
    for (const choices of [[], ["A", " A "], [" A", "B ", "A"], ["A", " B", "C", "D"]]) {
      const question = `Qual endereço de entrega${mark}`;
      const out = await tool.execute({ question, choices }, ctx);
      const distinct = [...new Set(choices.map((c) => c.trim()))];
      if (["", ".", ";"].includes(mark) && distinct.length < 2) {
        expect(out).toEqual({ content: NOT_A_QUESTION, isError: true });
      } else {
        expect(out.waitForAnswer).toEqual({
          text: question,
          choices: distinct.length > 1 ? distinct : null,
          requestedForUserId: null,
        });
      }
    }
  }
  for (const punctuation of ["?", "？", "؟"]) {
    for (const n of [QUESTION_MAX_CHARS - 1, QUESTION_MAX_CHARS, QUESTION_MAX_CHARS + 1]) {
      const question = "🚀".padEnd(n - 1, "x") + punctuation;
      const out = await tool.execute({ question }, ctx);
      if (n > QUESTION_MAX_CHARS) expect(out).toEqual({ content: questionTooLong(n), isError: true });
      else expect(out.waitForAnswer?.text).toBe(question);
    }
  }
});

test("af19b06870 6539c11541 e2d0396854 068a9a1103: only the addressee closes a card, with one timestamp and one wakeup", async () => {
  const ctx = await runContext(f);
  const { db, orgId, runId, agentId, channelId } = ctx;
  const other = await addMember(f.db, orgId, "member");
  await db.insert(schema.channelMembers).values({ orgId, channelId, userId: other.id });
  for (const target of [null, f.owner.id]) {
    for (const skip of [true, false]) {
      const [row] = await db
        .insert(schema.agentQuestions)
        .values({
          orgId,
          runId,
          agentId,
          channelId,
          requestedForUserId: target,
          toolUseId: crypto.randomUUID(),
          text: "Qual endereço?",
          choices: ["A", "B"],
          expiresAt: new Date(Date.now() + 60_000),
        })
        .returning();
      if (!row) throw new Error("Missing question");
      const deps = { db: f.db };
      const answer = (id: string) => answerQuestion(deps, id, orgId, row.id, { choice: "A", text: "  amanhã  " });
      const dismiss = (id: string) => dismissQuestion(deps, id, orgId, row.id);
      if (target) {
        await expect(answer(other.id)).rejects.toBeInstanceOf(ForbiddenError);
        await expect(dismiss(other.id)).rejects.toBeInstanceOf(ForbiddenError);
      }
      const actor = target ?? other.id;
      const race = await Promise.allSettled(Array.from({ length: 4 }, () => (skip ? dismiss : answer)(actor)));
      const winners = race.filter((x) => x.status === "fulfilled");
      expect(winners).toHaveLength(1);
      for (const x of race) if (x.status === "rejected") expect(x.reason).toBeInstanceOf(ConflictError);
      expect(await withdrawQuestion(deps, agentId, row.id)).toBeNull();
      const [closed] = await db.select().from(schema.agentQuestions).where(eq(schema.agentQuestions.id, row.id));
      if (!closed) throw new Error("Lost question");
      expect(closed.answeredAt).toBeInstanceOf(Date);
      expect(closed.status).toBe(skip ? "dismissed" : "answered");
      expect(closed.answer).toBe(skip ? null : "A (amanhã)");
      expect(closed.answeredByUserId).toBe(actor);
      expect(winners[0]?.value).toEqual(questionView(closed));
      expect(questionView(closed).answeredAt).toBe(closed.answeredAt?.toISOString() ?? null);
      const jobs = await db
        .select()
        .from(schema.outbox)
        .where(eq(schema.outbox.dedupeKey, `agent_run.execute:${runId}:question:${row.id}`));
      expect(jobs).toHaveLength(1);
    }
  }
});
