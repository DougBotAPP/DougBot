import { index, integer, jsonb, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { organizations } from "./tenancy";

/** One question's answer as kept: numbers and a listed option, never text (docs/adr/doug-0135-jev-outcomes.md). */
export interface JudgmentAnswerRow {
  /** The question's type: `noul`, `choice`, `score` or `box`. */
  t: string;
  /** `noul`: the probability; `choice` and `score`: the top option's probability. */
  p?: number;
  /** `choice`: the option picked (an id of the caller's fixed set). */
  c?: string;
  /** `score`: the expected level. */
  s?: number;
}

/**
 * Every judgment the judge was asked (docs/adr/doug-0135-jev-outcomes.md): which kind, which judge answered or why it
 * failed, how long it took and the answers as numbers. No message text, no question text: what decides is kept, not
 * what was read. Kept 30 days (`purgeJudgments`). Created by `EXTRA_COLUMNS` (`packages/db/src/client.ts`).
 */
export const jevJudgments = pgTable(
  "jev_judgments",
  {
    id: uuid().primaryKey().defaultRandom(),
    orgId: uuid()
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    /** The judgment's stable name (`JudgeRequest.kind`). */
    kind: text().notNull(),
    /** Who was asked: `jev` or `llm`. */
    judge: text().notNull(),
    /** Null when it answered; else a word of `JUDGMENT_ERRORS`. */
    error: text(),
    ms: integer().notNull(),
    answers: jsonb().$type<Record<string, JudgmentAnswerRow>>().notNull().default({}),
    agentId: uuid(),
    runId: uuid(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index().on(t.createdAt), index().on(t.orgId, t.kind, t.createdAt)],
);
