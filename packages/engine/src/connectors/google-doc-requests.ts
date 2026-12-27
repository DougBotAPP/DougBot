import type { PubSub } from "@dougbot/adapters";
import { and, desc, eq, gte, inArray, isNotNull, isNull, lte, ne, or, schema, sql } from "@dougbot/db";
import { approvalsSeen } from "../approvals";
import { canTalkTo, speakerOf } from "../audience";
import { requireChannelAccess } from "../channels";
import { ConflictError, ForbiddenError, NotFoundError } from "../errors";
import { postPersonMessage } from "../messages";
import { can } from "../organizations";
import { type GoogleDocRef, messageTimeWindow } from "./google-doc-ref";
import { asApi, EDIT_ID, reachFor, type ViewDeps, verbOf } from "./google-doc-shared";
import { openShared } from "./native/google/doc-readings";
import { actionPlaces, docsOps } from "./native/google/docs";
import { actionsOf, type DocModel, goingTogether, readDocument } from "./native/google/docs-plan";

/**
 * "Alterações": what was asked on a Google Doc in one conversation and what the agents did, action by action
 * (docs/adr/doug-0233-google-docs-edits.md, decision 13). Every edit kept of that document there, however old, with
 * the ones that wait and the ones that wrote nothing. Only of the conversation it stands beside, and only what the
 * person sees among its approvals: an edit asked in a private conversation never shows in a group. An action goes back
 * alone ("Retirar"), the others and everybody's words staying, by who could approve its edit.
 */

export type GoogleDocActionState =
  /** Its card waits for a decision, or it is being written. */
  | "waiting"
  | "done"
  | "redone"
  /** Put back: this action alone, or with its whole edit. */
  | "withdrawn"
  /** Someone changed what it wrote since: it can't be put back without taking their words. */
  | "changed"
  /** Refused, expired, or nothing was written. */
  | "not_applied";

export interface GoogleDocAction {
  /** Its edit and its place in it, or its approval's while there is no edit. */
  id: string;
  approvalId: string | null;
  editId: string | null;
  index: number;
  /** Its text before and after, with a little of what stands around it. */
  change: schema.ApprovalPreviewChange;
  state: GoogleDocActionState;
  /** When it was put back. */
  settledAt: string | null;
  /** The person may put it back now. */
  canWithdraw: boolean;
  canRedo: boolean;
  /** It was done and Google has no way to bring back what was there (a slide taken out, its looks). */
  noWayBack?: boolean;
  redoneBy?: string;
  /** The other actions of the same edit that touch it, which go back with it (`index`). */
  together: number[];
}

/** One request: what the person asked and everything its run did or will do to the document. */
export interface GoogleDocRequest {
  id: string;
  /** The message that started it, when it is in this conversation and a person's. */
  asked: { messageId: string; text: string; by: string | null } | null;
  /** The agent's own reason, on its card. */
  why: string | null;
  agent: { id: string; name: string } | null;
  at: string;
  actions: GoogleDocAction[];
}

export interface GoogleDocRequests {
  documentId: string;
  requests: GoogleDocRequest[];
  /** The document couldn't be read now: what was asked and done shows, and nothing can be put back. */
  unread: boolean;
}

export interface DocWho {
  actorId: string;
  orgId: string;
}
type Who = DocWho;
export interface DocPlace {
  documentId: string;
  channelId: string;
}
type Place = DocPlace;
type Edit = typeof schema.googleDocEdits.$inferSelect;
type Seen = Awaited<ReturnType<typeof approvalsSeen>>[number];

/** The most edits and approvals of a document the list goes back to. */
const MAX_KEPT = 200;
const ASKED_CHARS = 280;
/** An approved edit with no answer yet is being written; after this long, it never was. */
const WRITING_MS = 10 * 60_000;

type EditRef = Pick<Edit, "id" | "agentId" | "runId">;

/** Filters candidate edits and approvals of a document to those visible to `who` in `channelId`. */
async function keptVisible<T extends EditRef>(
  deps: ViewDeps,
  who: Who,
  { documentId, channelId }: Place,
  edits: T[],
  approveActions: boolean,
) {
  const { db } = deps;
  const { approvals, agentRuns } = schema;
  const ids = edits.map((e) => e.id);
  const naming = and(
    eq(approvals.orgId, who.orgId),
    or(
      and(
        sql`${approvals.tool} like '%docs_edit'`,
        sql`position(${documentId} in coalesce(${approvals.params}->>'document', '')) > 0`,
      ),
      ids.length > 0
        ? and(sql`${approvals.tool} like '%docs_undo'`, inArray(sql`${approvals.params}->>'edit_id'`, ids))
        : undefined,
    ),
  );
  const asked = await db
    .select({ id: approvals.id })
    .from(approvals)
    .where(and(naming, eq(approvals.channelId, channelId)))
    .orderBy(desc(approvals.createdAt))
    .limit(MAX_KEPT);
  const seen = await approvalsSeen(
    db,
    who.actorId,
    who.orgId,
    asked.map((a) => a.id),
  );
  const byEdit = new Map<string, Seen>();
  for (const s of seen) {
    if (verbOf(s.row.tool) !== "edit" || s.row.status !== "approved") continue;
    const named = EDIT_ID.exec(String((s.row.result as { content?: unknown } | null)?.content ?? ""))?.[1];
    if (named) byEdit.set(named.toLowerCase(), s);
  }
  // An edit with no card of its own (an agent that never asks) is of the conversation its run answers in, unless a
  // card elsewhere asked it.
  const loose = edits.filter((e) => e.runId && !byEdit.has(e.id));
  const runIds = [...new Set(loose.map((e) => e.runId as string))];
  const here = new Set<string>();
  if (runIds.length > 0) {
    const [runs, cards] = await Promise.all([
      db
        .select({ id: agentRuns.id })
        .from(agentRuns)
        .where(and(eq(agentRuns.orgId, who.orgId), inArray(agentRuns.id, runIds), eq(agentRuns.channelId, channelId))),
      db
        .select({ runId: approvals.runId })
        .from(approvals)
        .where(and(naming, inArray(approvals.runId, runIds), ne(approvals.status, "pending"))),
    ]);
    const carded = new Set(cards.map((c) => c.runId));
    for (const r of runs) if (!carded.has(r.id)) here.add(r.id);
  }
  return {
    edits: edits.filter((e) => byEdit.has(e.id) || (e.runId && here.has(e.runId))),
    seen,
    byEdit,
    /** Who could approve the edit may put it back; with no card, who approves the workspace's actions. */
    mayUndo: (e: EditRef) => byEdit.get(e.id)?.couldDecide ?? approveActions,
  };
}

/** The edits and approvals of a document in one conversation, as far as this person sees them. */
async function keptIn(deps: ViewDeps, who: Who, place: Place) {
  const { db } = deps;
  const { googleDocEdits } = schema;
  const { workspace } = await requireChannelAccess(db, who.actorId, who.orgId, place.channelId);
  if (!can(workspace, "read")) throw new ForbiddenError();
  const edits = await db
    .select()
    .from(googleDocEdits)
    .where(and(eq(googleDocEdits.orgId, who.orgId), eq(googleDocEdits.documentId, place.documentId)))
    .orderBy(desc(googleDocEdits.createdAt))
    .limit(MAX_KEPT);
  return keptVisible(deps, who, place, edits, can(workspace, "approve_actions"));
}

/** The documents the edits stand in as read now, by connection and tab; one that can't be read is left out. */
async function readingsOf(deps: ViewDeps, orgId: string, documentId: string, edits: Edit[]) {
  const connections = [...new Set(edits.filter((e) => !e.undoneAt).map((e) => e.connectionId))];
  const raws = new Map(
    await Promise.all(
      connections.map(async (id) => {
        const raw = await reachFor(deps, orgId, id)
          .then((reach) => openShared(`${orgId}:${id}`, documentId, reach))
          .then((o) => o.raw)
          .catch(() => null);
        return [id, raw] as const;
      }),
    ),
  );
  const models = new Map<string, DocModel | null>();
  return (e: Edit): DocModel | null => {
    const key = `${e.connectionId}:${e.tabId ?? ""}`;
    const kept = models.get(key);
    if (kept !== undefined) return kept;
    const raw = raws.get(e.connectionId);
    let model: DocModel | null = null;
    try {
      model = raw ? readDocument(raw, e.tabId) : null;
    } catch {
      // Its tab is gone.
    }
    models.set(key, model);
    return model;
  };
}

function actionsMade(e: Edit, approvalId: string | null, model: DocModel | null, mayUndo: boolean): GoogleDocAction[] {
  const places = model ? actionPlaces(model, e) : null;
  let settledByIndex: Map<number, schema.GoogleDocSettled> | null = null;
  if (e.settled.length > 0) {
    settledByIndex = new Map();
    for (const s of e.settled) {
      if (!settledByIndex.has(s.index)) settledByIndex.set(s.index, s);
    }
  }
  return actionsOf(e.changes, e.inverse).map((change, index) => {
    const gone = settledByIndex?.get(index);
    const withdrawn = Boolean(gone) || e.undoneAt !== null;
    const stands = places?.[index] != null;
    const state =
      gone?.state === "redone" ? "redone" : withdrawn ? "withdrawn" : places && !stands ? "changed" : "done";
    return {
      id: `${e.id}:${index}`,
      approvalId,
      editId: e.id,
      index,
      change,
      state,
      settledAt: gone?.at ?? e.undoneAt?.toISOString() ?? null,
      // A picture has no words to say again: taken out, another one is asked for in the conversation.
      canRedo: mayUndo && !withdrawn && Boolean(model) && Boolean(e.agentId) && !change.image,
      canWithdraw: mayUndo && state === "done" && stands,
      together: places && stands ? goingTogether(places, [index]).filter((i) => i !== index) : [],
    };
  });
}

/** What a card would change or put back, while it waits or when it never did. */
export function actionsAsked({ row }: Seen): GoogleDocAction[] {
  const writing =
    row.status === "approved" && row.result === null && Date.now() - (row.decidedAt?.getTime() ?? 0) < WRITING_MS;
  return (row.preview?.changes ?? []).map((change, index) => ({
    id: `${row.id}:${index}`,
    approvalId: row.id,
    editId: null,
    index,
    change,
    state: row.status === "pending" || writing ? "waiting" : "not_applied",
    settledAt: null,
    canWithdraw: false,
    canRedo: false,
    together: [],
  }));
}

/** The request behind each run: its first message, when a person wrote it in this conversation. */
export async function askedBy(deps: ViewDeps, orgId: string, channelId: string, runIds: string[], full = false) {
  const found = new Map<string, NonNullable<GoogleDocRequest["asked"]>>();
  if (runIds.length === 0) return found;
  const { agentRuns, messages, users } = schema;
  const runs = await deps.db
    .select({ id: agentRuns.id, triggerMessageId: agentRuns.triggerMessageId })
    .from(agentRuns)
    .where(and(eq(agentRuns.orgId, orgId), inArray(agentRuns.id, runIds), isNotNull(agentRuns.triggerMessageId)));
  if (runs.length === 0) return found;
  const runsByMessage = new Map<string, string[]>();
  for (const r of runs) {
    const list = runsByMessage.get(r.triggerMessageId);
    if (list) list.push(r.id);
    else runsByMessage.set(r.triggerMessageId, [r.id]);
  }
  const messageIds = [...runsByMessage.keys()];
  const bounds = messageTimeWindow(messageIds);
  const rows = await deps.db
    .select({ messageId: messages.id, body: messages.body, by: users.name })
    .from(messages)
    .leftJoin(users, eq(users.id, messages.authorUserId))
    .where(
      and(
        eq(messages.orgId, orgId),
        eq(messages.channelId, channelId),
        inArray(messages.id, messageIds),
        bounds ? gte(messages.createdAt, bounds.lo) : undefined,
        bounds ? lte(messages.createdAt, bounds.hi) : undefined,
        eq(messages.authorType, "person"),
        isNull(messages.deletedAt),
      ),
    );
  for (const r of rows) {
    const text = r.body
      .replace(/^(?:@[\w.-]+[\s,:]*)+/, "")
      .replace(/\s+/g, " ")
      .trim();
    if (!text) continue;
    const said = text.length > ASKED_CHARS ? `${text.slice(0, ASKED_CHARS).replace(/\s\S*$/, "")}…` : text;
    const entry = { messageId: r.messageId, text: full ? r.body : said, by: r.by };
    for (const runId of runsByMessage.get(r.messageId) ?? []) found.set(runId, entry);
  }
  return found;
}

/** A run's step on a file: an edit it made, or a card of its that wrote nothing (yet). */
export interface RequestStep {
  id: string;
  runId: string | null;
  agentId: string | null;
  at: Date;
  why: string | null;
  actions: GoogleDocAction[];
  /** The action of an earlier edit this one did again, and what did it. */
  redo?: { of: { editId: string; actionIndex: number }; by: string };
}

/** The steps as requests, one per run, the newest first. */
export async function requestsFrom(
  deps: ViewDeps,
  orgId: string,
  channelId: string,
  given: RequestStep[],
): Promise<GoogleDocRequest[]> {
  const groups = new Map<string, Omit<RequestStep, "id" | "redo">>();
  const steps = [...given].sort((a, b) => a.at.getTime() - b.at.getTime());
  for (const { id, runId, agentId, at, why, actions } of steps) {
    const key = runId ?? id;
    const group = groups.get(key);
    if (group) {
      group.why ??= why;
      group.actions.push(...actions);
    } else groups.set(key, { runId, agentId, at, why, actions: [...actions] });
  }
  // Both ends must already be visible to this person here. A pending or refused card has no edit.
  const actions = new Map([...groups.values()].flatMap((g) => g.actions.map((a) => [a.id, a] as const)));
  // The newest that did it again is the one followed.
  for (const { redo } of [...steps].reverse()) {
    const prior = redo && actions.get(`${redo.of.editId}:${redo.of.actionIndex}`);
    if (prior && !prior.redoneBy) {
      prior.redoneBy = redo.by;
      prior.state = "redone";
      prior.canWithdraw = prior.canRedo = false;
    }
  }
  const listed = [...groups].filter(([, g]) => g.actions.length > 0);
  const runIds = listed.map(([, g]) => g.runId).filter((id) => id !== null);
  const agentIds = [...new Set(listed.map(([, g]) => g.agentId).filter((id) => id !== null))];
  const { agents } = schema;
  const [asked, named] = await Promise.all([
    askedBy(deps, orgId, channelId, runIds),
    agentIds.length > 0
      ? deps.db
          .select({ id: agents.id, name: agents.name })
          .from(agents)
          .where(and(eq(agents.orgId, orgId), inArray(agents.id, agentIds)))
      : [],
  ]);
  const agentById = new Map(named.map((a) => [a.id, a]));
  return listed
    .map(
      ([id, g]): GoogleDocRequest => ({
        id,
        asked: (g.runId && asked.get(g.runId)) || null,
        why: g.why,
        agent: g.agentId ? (agentById.get(g.agentId) ?? null) : null,
        at: g.at.toISOString(),
        actions: g.actions,
      }),
    )
    .sort((a, b) => b.at.localeCompare(a.at));
}

/** The requests on a document in a conversation, the newest first. */
export async function googleDocRequests(deps: ViewDeps, who: Who, place: Place): Promise<GoogleDocRequests> {
  const { edits, seen, byEdit, mayUndo } = await keptIn(deps, who, place);
  const modelOf = await readingsOf(deps, who.orgId, place.documentId, edits);
  const made = new Set([...byEdit.values()].map((s) => s.row.id));
  let unread = false;
  const steps = [
    ...edits.map((edit): RequestStep => {
      const card = byEdit.get(edit.id)?.row;
      const model = modelOf(edit);
      if (!model && !edit.undoneAt) unread = true;
      const redo = edit.changes[0]?.redoOf;
      return {
        id: card?.id ?? edit.id,
        runId: card?.runId ?? edit.runId,
        agentId: card?.agentId ?? edit.agentId,
        at: card?.createdAt ?? edit.createdAt,
        why: card?.why ?? null,
        actions: actionsMade(edit, card?.id ?? null, model, mayUndo(edit)),
        ...(redo ? { redo: { of: redo, by: `${edit.id}:0` } } : {}),
      };
    }),
    ...seen
      // An undo that went through shows on the actions it put back.
      .filter((s) => !made.has(s.row.id) && (verbOf(s.row.tool) === "edit" || s.row.status === "pending"))
      .map(stepAsked),
  ];
  const requests = await requestsFrom(deps, who.orgId, place.channelId, steps);
  return { documentId: place.documentId, requests, unread };
}

/** A card that wrote nothing, or nothing yet, as a step. */
export const stepAsked = (s: Seen): RequestStep => ({
  id: s.row.id,
  runId: s.row.runId,
  agentId: s.row.agentId,
  at: s.row.createdAt,
  why: s.row.why,
  actions: actionsAsked(s),
});

/**
 * "Retirar": puts back only these actions of an edit, where they stand now, and answers with the list as it is after.
 * Refused when someone changed what one of them wrote, or when one touches another of the same edit left out.
 */
export function withdrawGoogleDocActions(
  deps: ViewDeps,
  who: Who,
  place: Place,
  { editId, actions }: { editId: string; actions: number[] },
): Promise<GoogleDocRequests> {
  return asApi(async () => {
    const { edits, byEdit, mayUndo } = await keptIn(deps, who, place);
    const edit = edits.find((e) => e.id === editId);
    if (!edit) throw new NotFoundError("Edit not found");
    if (!mayUndo(edit)) {
      throw new ForbiddenError("Only who could approve this edit can undo it", "google_doc.not_yours");
    }
    const reach = await reachFor(deps, who.orgId, edit.connectionId);
    const agentId = byEdit.get(editId)?.row.agentId ?? edit.agentId ?? "";
    const run = { db: deps.db, ctx: { orgId: who.orgId, agentId, runId: edit.runId ?? "" } };
    await docsOps.putBack({ edit_id: editId }, reach, run, { byUserId: who.actorId }, actions);
    return googleDocRequests(deps, who, place);
  });
}

/** Prefer the last visible editor in this conversation, never one remembered from another room. */
export async function lastDocEditor(deps: ViewDeps, who: Who, place: Place) {
  const { db } = deps;
  const { googleDocEdits } = schema;
  const { workspace } = await requireChannelAccess(db, who.actorId, who.orgId, place.channelId);
  if (!can(workspace, "read")) throw new ForbiddenError();
  const edits = await db
    .select({ id: googleDocEdits.id, agentId: googleDocEdits.agentId, runId: googleDocEdits.runId })
    .from(googleDocEdits)
    .where(and(eq(googleDocEdits.orgId, who.orgId), eq(googleDocEdits.documentId, place.documentId)))
    .orderBy(desc(googleDocEdits.createdAt))
    .limit(MAX_KEPT);
  if (edits.length === 0) return undefined;
  const visible = await keptVisible(deps, who, place, edits, can(workspace, "approve_actions"));
  return visible.edits[0]?.agentId;
}

export type DocAskDeps = ViewDeps & { pubsub: PubSub; wakeWorkers?: () => void };

export async function conversationAgents(deps: ViewDeps, who: Who, place: Place) {
  const { membership, channel } = await requireChannelAccess(deps.db, who.actorId, who.orgId, place.channelId);
  const { agents, channelMembers } = schema;
  const rows = await deps.db
    .select({ id: agents.id, name: agents.name, handle: agents.handle, ownerUserId: agents.ownerUserId })
    .from(agents)
    .innerJoin(channelMembers, eq(channelMembers.agentId, agents.id))
    .where(
      and(
        eq(agents.orgId, who.orgId),
        eq(channelMembers.channelId, place.channelId),
        isNull(agents.deletedAt),
        isNull(agents.archivedAt),
      ),
    );
  return { dm: channel.kind === "dm", agents: rows.filter((a) => canTalkTo(a, who.actorId, speakerOf(membership))) };
}

/** Posts a person's note as their message to the agent, with what it is about (`meta`), built by the server. */
export async function postNote(
  deps: DocAskDeps,
  who: Who,
  place: Place,
  ref: { agentId: string; note: string },
  meta: Record<string, unknown>,
) {
  const { agents, dm } = await conversationAgents(deps, who, place);
  const agent = agents.find((a) => a.id === ref.agentId);
  if (!agent) throw new ForbiddenError("Agent unavailable in this conversation");
  // A handle in the note is text, never another addressee. Keep the exact note in the reference.
  const body = (dm && agents.length === 1 ? "" : `@${agent.handle} `) + ref.note.replaceAll("@", "＠");
  const sent = await postPersonMessage(deps, who.actorId, who.orgId, place.channelId, {
    body,
    meta,
  });
  deps.wakeWorkers?.();
  return { messageId: sent.id };
}

export async function postDocRequest(deps: DocAskDeps, who: Who, place: Place, ref: GoogleDocRef) {
  if (!ref.revisionId || ref.excerpt.length > 10000)
    throw new ConflictError("Select a writable excerpt", "connector.excerpt_changed");
  return postNote(deps, who, place, ref, { googleDoc: ref });
}

/** If the original words are gone, require an unambiguous pair of surviving boundaries. Never reuse old indexes. */
function currentRange(model: DocModel, edit: Edit, index: number) {
  const standing = actionPlaces(model, edit)[index];
  if (standing) return { start: standing.start, end: standing.end, excerpt: standing.old };
  const back = edit.inverse[index];
  if (!back?.near) return null;
  const { before, after } = back.near;
  const { text, at } = model;
  const lines = back.old.split("\n").length;
  for (const [left, right] of [
    [before, after],
    [before.slice(before.lastIndexOf("\n") + 1), after.split("\n")[0] || "\n"],
  ] as const) {
    if ((!left && before) || !right) continue;
    const p = text.indexOf(left);
    if (p < 0 || (left && text.indexOf(left, p + 1) !== -1)) continue;
    const i = p + left.length;
    const j = text.indexOf(right, i);
    if (j < 0 || j - i > 10000 || text.slice(i, j).split("\n").length !== lines) continue;
    const another = text.indexOf(right, j + 1);
    if (another >= 0 && text.slice(i, another).split("\n").length <= lines) continue;
    const start = at[i];
    if (start !== undefined && at[j] === start + j - i) return { start, end: start + j - i, excerpt: text.slice(i, j) };
  }
  return null;
}

export function redoGoogleDocAction(
  deps: DocAskDeps,
  who: Who,
  place: Place,
  input: { editId: string; actionIndex: number; note: string },
) {
  return asApi(async () => {
    const { editId, actionIndex, note } = input;
    const { edits, byEdit, mayUndo } = await keptIn(deps, who, place);
    const edit = edits.find((e) => e.id === editId);
    const back = edit?.inverse[actionIndex];
    if (!edit || !back) throw new NotFoundError("Edit not found");
    if (!mayUndo(edit)) throw new ForbiddenError("Only an approver can redo this edit", "google_doc.not_yours");
    const card = byEdit.get(editId)?.row;
    const agentId = card?.agentId ?? edit.agentId;
    if (
      !agentId ||
      back.image ||
      edit.undoneAt ||
      edit.settled.some((s) => s.index === actionIndex) ||
      edits.some((e) => {
        const redo = e.changes[0]?.redoOf;
        return redo?.editId === editId && redo.actionIndex === actionIndex;
      })
    )
      throw new ConflictError("Action unavailable", "connector.excerpt_changed");
    const reach = await reachFor(deps, who.orgId, edit.connectionId);
    const via = await reach.account(edit.connectionId, edit.account);
    const raw = await via.transport.get(place.documentId);
    const model = readDocument(raw, edit.tabId);
    const range = currentRange(model, edit, actionIndex);
    if (!range) throw new ConflictError("Cannot locate the current excerpt", "connector.excerpt_changed");
    const runId = card?.runId ?? edit.runId;
    const original = runId ? (await askedBy(deps, who.orgId, place.channelId, [runId], true)).get(runId) : null;
    return postDocRequest(deps, who, place, {
      documentId: place.documentId,
      tabId: model.tabId,
      revisionId: model.revisionId,
      ...range,
      connectionId: edit.connectionId,
      before: back.text,
      after: back.old,
      originalRequest: original?.text ?? card?.why ?? null,
      note,
      agentId,
      redoOf: { editId, actionIndex },
    });
  });
}
