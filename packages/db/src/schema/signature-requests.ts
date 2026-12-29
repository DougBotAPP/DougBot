import { index, jsonb, pgTable, text, uuid } from "drizzle-orm/pg-core";
import { agents } from "./agents";
import { users } from "./auth";
import { cascadeUuid, timestampNow, timestamptz } from "./columns";
import { organizations } from "./tenancy";

/** Where a signature goes on a PDF's page: fractions of the page as seen, from its top-left corner. */
export interface SignatureSpot {
  page?: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * An agent's request that a person draw their signature on a file (`request_signature`,
 * docs/adr/doug-0171-draw-to-sign.md): the card in the conversation, the run that waits on it, the file and where the
 * signature goes. `state`: `waiting` until the person signs (`signed`, with the signed copy in `signed_file_id`) or
 * says no (`declined`), or until `expires_at` (`expired`). The drawing itself is never kept here: it lives only in the
 * signed copy. Created by `EXTRA_COLUMNS` (`packages/db/src/client.ts`), not by a numbered migration.
 */
export const signatureRequests = pgTable(
  "signature_requests",
  {
    id: uuid().primaryKey(),
    orgId: cascadeUuid(() => organizations.id),
    agentId: cascadeUuid(() => agents.id),
    runId: uuid().notNull(),
    channelId: uuid().notNull(),
    threadId: uuid(),
    /** The card's message. */
    messageId: uuid(),
    /** Who signs: the person behind the run. */
    requestedForUserId: text().references(() => users.id, { onDelete: "set null" }),
    /** The file to sign: an uploaded PDF (`pdf`) or a live document (`document`). */
    fileId: uuid().notNull(),
    fileKind: text().notNull(),
    fileTitle: text().notNull(),
    /** A PDF's page and box (`SignatureSpot`); a document's block the signature goes after (`at`, none: the end). */
    spot: jsonb().$type<SignatureSpot | null>(),
    at: text(),
    why: text().notNull(),
    /** What the agent does once it is signed, in its own words: what a new run reads when the old one ended. */
    nextStep: text().notNull(),
    state: text().notNull().default("waiting"),
    signedFileId: uuid(),
    createdAt: timestampNow(),
    expiresAt: timestamptz().notNull(),
    endedAt: timestamptz(),
  },
  (t) => [index().on(t.orgId, t.state), index().on(t.runId)],
);
