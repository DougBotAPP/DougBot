import { and, desc, eq, schema, sql } from "@dougbot/db";
import { approvalsSeen } from "../approvals";
import { requireChannelAccess } from "../channels";
import { ConflictError, ForbiddenError, NotFoundError } from "../errors";
import { type GoogleSlidesRef, isComposioSlides, putSlidesBack, slidesAccount } from "./composio-slides";
import { activeConnections } from "./connections";
import {
  askedBy,
  type DocAskDeps,
  type DocPlace,
  type DocWho,
  type GoogleDocAction,
  type GoogleDocRequests,
  postNote,
  type RequestStep,
  requestsFrom,
  stepAsked,
} from "./google-doc-requests";
import { asApi, EDIT_ID, type ViewDeps } from "./google-doc-shared";
import {
  goesBack,
  imageWithdrawAlong,
  type RawPresentation,
  readPresentation,
  type SlidesModel,
  slidePreview,
  stillThere,
} from "./native/google/slides-plan";
import { NativeError } from "./native/types";

/**
 * "Alterações" of a Google Slides presentation (docs/adr/doug-0234-google-slides-edits.md): the list a Google Doc has
 * (`google-doc-requests.ts`), of what was asked on it in one conversation and only of what the person sees among its
 * approvals. Every edit of slides has a card, so an edit is of the conversation its card is in.
 */

type Edit = typeof schema.googleSlideEdits.$inferSelect;
const MAX_KEPT = 200;
/** Panels beside the same conversation share a reading for this long. */
const SHARED_MS = 2000;
const shared = new Map<string, { at: number; raw: Promise<RawPresentation> }>();

async function keptIn(deps: ViewDeps, who: DocWho, { documentId, channelId }: DocPlace) {
  const { db } = deps;
  const { approvals, googleSlideEdits } = schema;
  await requireChannelAccess(db, who.actorId, who.orgId, channelId);
  const [edits, asked] = await Promise.all([
    db
      .select()
      .from(googleSlideEdits)
      .where(and(eq(googleSlideEdits.orgId, who.orgId), eq(googleSlideEdits.presentationId, documentId)))
      .orderBy(desc(googleSlideEdits.createdAt))
      .limit(MAX_KEPT),
    db
      .select({ id: approvals.id })
      .from(approvals)
      .where(
        and(
          eq(approvals.orgId, who.orgId),
          eq(approvals.channelId, channelId),
          sql`${approvals.tool} like '%slides_edit'`,
          sql`position(${documentId} in coalesce(${approvals.params}->>'presentation', '')) > 0`,
        ),
      )
      .orderBy(desc(approvals.createdAt))
      .limit(MAX_KEPT),
  ]);
  const seen = await approvalsSeen(
    db,
    who.actorId,
    who.orgId,
    asked.map((a) => a.id),
  );
  const byEdit = new Map<string, (typeof seen)[number]>();
  for (const s of seen) {
    if (s.row.status !== "approved") continue;
    const named = EDIT_ID.exec(String((s.row.result as { content?: unknown } | null)?.content ?? ""))?.[1];
    if (named) byEdit.set(named.toLowerCase(), s);
  }
  return { edits: edits.filter((e) => byEdit.has(e.id)), seen, byEdit };
}

async function accountOf(deps: ViewDeps, orgId: string, connectionId: string) {
  const c = (await activeConnections(deps.db, orgId)).find((one) => one.id === connectionId && isComposioSlides(one));
  if (!c || !deps.composio) {
    throw new NativeError("connector.refused", "This presentation's Google Slides connection isn't here any more.");
  }
  return slidesAccount(deps.composio.client, c, deps.db);
}

function readShared(deps: ViewDeps, orgId: string, connectionId: string, id: string): Promise<RawPresentation> {
  const now = Date.now();
  for (const [k, r] of shared) if (now - r.at > SHARED_MS) shared.delete(k);
  const key = `${orgId}:${connectionId}:${id}`;
  const kept = shared.get(key);
  if (kept) return kept.raw;
  const raw = accountOf(deps, orgId, connectionId).then((a) => a.get(id));
  shared.set(key, { at: now, raw });
  raw.catch(() => shared.delete(key));
  return raw;
}

type Reading = { raw: RawPresentation; model: SlidesModel } | null;

function actionsMade(e: Edit, approvalId: string, now: Reading, mayUndo: boolean): GoogleDocAction[] {
  const settledByIndex = new Map<number, Edit["settled"][number]>();
  for (const s of e.settled) {
    if (!settledByIndex.has(s.index)) settledByIndex.set(s.index, s);
  }
  const open = e.changes.flatMap((_, i) => (settledByIndex.has(i) ? [] : [i]));
  return e.changes.map((c, index) => {
    const gone = settledByIndex.get(index);
    const back = goesBack(c);
    const stands = now !== null && back && stillThere(now.raw, now.model, c, e.changes);
    return {
      id: `${e.id}:${index}`,
      approvalId,
      editId: e.id,
      index,
      change: slidePreview(c),
      state: gone ? gone.state : now && back && !stands ? "changed" : "done",
      settledAt: gone?.at ?? null,
      canWithdraw: mayUndo && !gone && stands,
      canRedo: mayUndo && !gone && now !== null && e.agentId !== null,
      ...(!gone && !back ? { noWayBack: true } : {}),
      together: imageWithdrawAlong(e.changes, index, open),
    };
  });
}

export async function googleSlideRequests(deps: ViewDeps, who: DocWho, place: DocPlace): Promise<GoogleDocRequests> {
  const { edits, seen, byEdit } = await keptIn(deps, who, place);
  const connectionIds = [...new Set(edits.map((e) => e.connectionId))];
  const readings = new Map<string, Reading>(
    await Promise.all(
      connectionIds.map(async (id): Promise<[string, Reading]> => {
        const raw = await readShared(deps, who.orgId, id, place.documentId).catch(() => null);
        return [id, raw && { raw, model: readPresentation(raw) }];
      }),
    ),
  );
  const made = new Set([...byEdit.values()].map((s) => s.row.id));
  const steps = [
    ...edits.flatMap((e): RequestStep[] => {
      const card = byEdit.get(e.id);
      if (!card) return [];
      const { id, runId, agentId, createdAt: at, why } = card.row;
      const actions = actionsMade(e, id, readings.get(e.connectionId) ?? null, card.couldDecide);
      return [
        { id, runId, agentId, at, why, actions, ...(e.redoOf ? { redo: { of: e.redoOf, by: `${e.id}:0` } } : {}) },
      ];
    }),
    ...seen.filter((s) => !made.has(s.row.id)).map(stepAsked),
  ];
  return {
    documentId: place.documentId,
    requests: await requestsFrom(deps, who.orgId, place.channelId, steps),
    unread: [...readings.values()].includes(null),
  };
}

/** The edit, when this person sees it here and could approve it. */
async function theirs(deps: ViewDeps, who: DocWho, place: DocPlace, editId: string) {
  const { edits, byEdit } = await keptIn(deps, who, place);
  const edit = edits.find((e) => e.id === editId);
  const card = byEdit.get(editId);
  if (!edit || !card) throw new NotFoundError("Edit not found");
  if (!card.couldDecide) {
    throw new ForbiddenError("Only who could approve this edit can undo it", "google_doc.not_yours");
  }
  return { edit, card: card.row };
}

/** "Retirar": these actions of an edit go back, while they stand as it left them. */
export function withdrawGoogleSlideActions(
  deps: ViewDeps,
  who: DocWho,
  place: DocPlace,
  { editId, actions }: { editId: string; actions: number[] },
): Promise<GoogleDocRequests> {
  return asApi(async () => {
    const { edit } = await theirs(deps, who, place, editId);
    const via = await accountOf(deps, who.orgId, edit.connectionId);
    try {
      await putSlidesBack(deps.db, edit, via, { byUserId: who.actorId }, actions);
    } finally {
      shared.delete(`${who.orgId}:${edit.connectionId}:${place.documentId}`);
    }
    return googleSlideRequests(deps, who, place);
  });
}

/** "Refazer": the person's note goes to the agent that made the change, with what the change was. */
export function redoGoogleSlideAction(
  deps: DocAskDeps,
  who: DocWho,
  place: DocPlace,
  { editId, actionIndex, note }: { editId: string; actionIndex: number; note: string },
) {
  return asApi(async () => {
    const { edit, card } = await theirs(deps, who, place, editId);
    const change = edit.changes[actionIndex];
    if (!change) throw new NotFoundError("Edit not found");
    const agentId = card.agentId ?? edit.agentId;
    if (!agentId || edit.settled.some((s) => s.index === actionIndex)) {
      throw new ConflictError("Action unavailable", "connector.excerpt_changed");
    }
    const original = card.runId
      ? (await askedBy(deps, who.orgId, place.channelId, [card.runId], true)).get(card.runId)
      : null;
    const ref: GoogleSlidesRef = {
      presentationId: place.documentId,
      agentId,
      slide: change.slide,
      objectId: change.objectId,
      before: change.old,
      now: change.text,
      originalRequest: original?.text ?? card.why ?? null,
      note,
      redoOf: { editId, actionIndex },
    };
    return postNote(deps, who, place, ref, { googleSlides: ref });
  });
}

/** Tests: forget the shared readings. */
export const forgetSharedSlides = () => shared.clear();
