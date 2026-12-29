import { index, integer, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { users } from "./auth";
import { artifacts } from "./storage";
import { organizations } from "./tenancy";

/**
 * A scroll test (docs/adr/doug-0191-scroll-test.md): one picture or video of the conversation put in a feed of plain
 * posts behind a link its maker made and shares by hand (`/f/<token>`), to learn whether people remember the piece
 * and what they read it as offering. The link is the whole of a respondent's access: it shows the piece and the
 * caption the maker typed, never the conversation, and never `offer` (what the maker means the piece to say, read
 * only by the maker's results). Only `token_hash` is kept: the token is derived again from the id to show the link.
 * `revoked_at`: the link opens nothing anymore, and the answers stay. Created by `EXTRA_COLUMNS`
 * (`packages/db/src/client.ts`), not by a numbered migration.
 */
export const scrollTests = pgTable(
  "scroll_tests",
  {
    id: uuid().primaryKey(),
    orgId: uuid()
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    /** The maker: who made the link, the only one who reads its answers, revokes it, and whose access serves it. */
    createdBy: text()
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** The piece, at the version it had when the link was made. */
    artifactId: uuid()
      .notNull()
      .references(() => artifacts.id, { onDelete: "cascade" }),
    artifactVersion: integer().notNull(),
    /** `image` or `video`: what the feed draws. */
    media: text().notNull(),
    /** Shown under the piece, as a post's text: the maker's own words, empty for none. */
    caption: text().notNull().default(""),
    /** What the piece should be understood as offering: never sent to a respondent. */
    offer: text().notNull(),
    tokenHash: text().notNull(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    revokedAt: timestamp({ withTimezone: true }),
  },
  (t) => [
    uniqueIndex("scroll_tests_token").on(t.tokenHash),
    index().on(t.orgId, t.artifactId, t.createdBy),
    index("scroll_tests_artifact_id_idx").on(t.artifactId),
    index("scroll_tests_created_by_idx").on(t.createdBy),
  ],
);

/**
 * One person's answers to a scroll test, as they gave them: nothing here is estimated. `recall`: what they remembered
 * of the feed before seeing the piece again (null: "I don't remember any"); `seen`: whether they say they saw it
 * (`yes`, `no`, `unsure`); `understood`: what they read it as offering (null: "I didn't get it"); `dwell_ms`: how long
 * the piece stood at least half on their screen as they scrolled, measured by their browser (null when it couldn't).
 * `respondent` is a random id the page keeps, so one browser answers once.
 */
export const scrollTestAnswers = pgTable(
  "scroll_test_answers",
  {
    id: uuid().primaryKey(),
    orgId: uuid()
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    testId: uuid()
      .notNull()
      .references(() => scrollTests.id, { onDelete: "cascade" }),
    respondent: text().notNull(),
    recall: text(),
    seen: text().notNull(),
    understood: text(),
    dwellMs: integer(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("scroll_test_answers_respondent").on(t.testId, t.respondent),
    index().on(t.testId, t.createdAt),
    index("scroll_test_answers_org_id_idx").on(t.orgId),
  ],
);
