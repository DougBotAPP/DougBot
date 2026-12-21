import { and, asc, type Executor, eq, gt, isNull, ne, schema, sql } from "@dougbot/db";
import { approverIds } from "../approvals";
import type { Approval } from "../tools/gateway";
import { documentIdOf, verbOf } from "./google-doc-shared";

/**
 * A round of edits on one Google Doc (docs/adr/doug-0219-google-docs-edits.md, decision 17): the changes several
 * agents ask for in one conversation wait on one card, each decided and applied on its own.
 */

const { approvals, messages } = schema;
type Change = schema.ApprovalPreviewChange;
type Shown = Pick<Approval, "tool" | "params" | "preview">;

/** Whether a request changes a Google Doc's excerpts and shows them (`docs_edit`), not one that puts an edit back. */
export const isDocEdit = (a: Shown) => verbOf(a.tool) === "edit" && a.preview?.target.kind === "google_doc";

/** The same people decide both: only then may the two wait on one card. */
async function samePeople(db: Executor, a: Approval, b: Approval) {
  const [one, other] = await Promise.all([approverIds(db, a), approverIds(db, b)]);
  return one.length === other.length && one.every((id) => other.includes(id));
}

/** What each edit's document is locked by while its card is posted: one order for everyone, whatever each asked first. */
export const docRoundLocks = (asked: (Shown & Pick<Approval, "orgId" | "ruleId">)[]): string[] => {
  const ids = asked.flatMap((a) => {
    const documentId = !a.ruleId && isDocEdit(a) ? documentIdOf(a.params) : null;
    return documentId ? [`google-doc-round:${a.orgId}:${documentId}`] : [];
  });
  return [...new Set(ids)].sort();
};

/**
 * Two agents asking at once share the first one's card: whoever posts an edit's card holds its document until it
 * commits. Taken before any other lock of that transaction (a run's row, a channel's), or two of them could wait on
 * each other.
 */
export async function lockDocRounds(tx: Executor, asked: Approval[]) {
  for (const key of docRoundLocks(asked)) {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
  }
}

/**
 * The card a new edit joins: the one in the same place of the same conversation where another edit of that document
 * still waits for the same people, whichever agent asked. Null: it opens the round's card. In the transaction that
 * links it, which holds the document (`lockDocRounds`).
 */
export async function openDocRound(
  tx: Executor,
  approval: Approval,
  at: { channelId: string; threadId: string | null },
  now = new Date(),
): Promise<string | null> {
  const documentId = documentIdOf(approval.params);
  if (!documentId) return null;
  const waiting = await tx
    .select({ row: approvals })
    .from(approvals)
    .innerJoin(messages, and(eq(messages.orgId, approvals.orgId), eq(messages.id, approvals.messageId)))
    .where(
      and(
        eq(approvals.orgId, approval.orgId),
        eq(approvals.status, "pending"),
        gt(approvals.expiresAt, now),
        ne(approvals.id, approval.id),
        eq(messages.channelId, at.channelId),
        at.threadId ? eq(messages.threadId, at.threadId) : isNull(messages.threadId),
        isNull(messages.deletedAt),
        sql`position(${documentId} in coalesce(${approvals.params}->>'document', '')) > 0`,
      ),
    )
    .orderBy(asc(approvals.createdAt));
  for (const { row } of waiting) {
    if (isDocEdit(row) && documentIdOf(row.params) === documentId && (await samePeople(tx, approval, row)))
      return row.messageId;
  }
  return null;
}

// ── Whether a newer edit takes an older one's place ──────────────────────────

/** With fewer letters than this, what stands beside an excerpt (a line break, a bullet) is beside many others too. */
const WORDY = 8;

/** An excerpt as its card shows it: the text it stands in, its place there, and which sides the card cut. */
function windowOf(c: Change) {
  const lead = c.before.lead.replace(/^…/, "");
  const tail = c.before.tail.replace(/…$/, "");
  return {
    lead,
    tail,
    text: lead + c.before.text + tail,
    from: lead.length,
    to: lead.length + c.before.text.length,
    starts: lead === c.before.lead,
    ends: tail === c.before.tail,
  };
}

/** Whether a side the card shows whole, up to the document's own edge, says too little to be known anywhere else. */
const bare = (side: string, whole: boolean) => whole && (side.match(/[\p{L}\p{N}]/gu) ?? []).length < WORDY;

/**
 * Whether the newer change's excerpt is the older one's, or holds all of it, with the same text on both sides of it.
 * The same words may stand twice in a document, and an insertion has none of its own: one side alone never tells.
 */
function covers(newer: Change, older: Change): boolean {
  const now = windowOf(newer);
  const then = windowOf(older);
  for (let i = now.text.indexOf(then.text); i !== -1; i = now.text.indexOf(then.text, i + 1)) {
    const [from, to] = [i + then.from, i + then.to];
    if (now.from > from || now.to < to) continue;
    if (bare(then.lead, then.starts) && !(i === 0 && now.starts)) continue;
    if (bare(then.tail, then.ends) && !(i + then.text.length === now.text.length && now.ends)) continue;
    return true;
  }
  return false;
}

const wordsOf = (text: string) => new Set(text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);

/** Whether an insertion says the older one again, reworded: another text at the same place is another request. */
function alike(newer: string, older: string) {
  const [now, then] = [wordsOf(newer), wordsOf(older)];
  if (then.size === 0) return newer === older;
  let kept = 0;
  for (const word of then) if (now.has(word)) kept++;
  return kept * 2 >= then.size;
}

/** Whether `newer` asks again for what `older` asked, on the same words of the document. */
function repeats(newer: Change, older: Change): boolean {
  const kind = (c: Change) => (c.kind === "replace" || c.kind === "delete" ? "text" : c.kind);
  if (kind(newer) !== kind(older)) return false;
  if (older.kind === "insert") {
    if (older.image || newer.image) {
      if (older.image?.artifactId !== newer.image?.artifactId) return false;
    } else if (!alike(newer.after.text, older.after.text)) return false;
  }
  if (older.kind === "format") {
    const sets = Object.keys(newer.format ?? {});
    if (!Object.keys(older.format ?? {}).every((k) => sets.includes(k))) return false;
  }
  return covers(newer, older);
}

/**
 * Whether an agent's new edit takes the place of an older one of its own still waiting: the same document and tab, and
 * every change of the older asked again on the same words. The revision never tells: it moves whenever anyone writes,
 * and stays while the agent asks for something else. In doubt both wait, so nothing asked is lost.
 */
export function replacesDocEdit(newer: Shown, older: Shown): boolean {
  if (!isDocEdit(newer) || !isDocEdit(older)) return false;
  if (newer.preview?.target.url !== older.preview?.target.url) return false;
  const [now, then] = [newer.preview?.changes ?? [], older.preview?.changes ?? []];
  return then.length > 0 && then.every((c) => now.some((n) => repeats(n, c)));
}
