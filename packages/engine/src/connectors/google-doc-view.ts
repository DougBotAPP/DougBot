import { and, type Database, desc, eq, gt, inArray, ne, schema, sql } from "@dougbot/db";
import { approvalsSeen, couldDecideApproval, getApproval } from "../approvals";
import { type ArtifactDeps, pictureById } from "../artifacts";
import { requireChannelAccess } from "../channels";
import { ForbiddenError, NotFoundError, ValidationError } from "../errors";
import { personDocsConnections } from "./composio-docs";
import { selectedChange, selectionFor } from "./google-doc-ref";
import {
  asApi,
  documentIdOf,
  EDIT_ID,
  NOT_WRITTEN,
  reachFor,
  readByLink,
  type Verb,
  type ViewDeps,
  verbOf,
} from "./google-doc-shared";
import { openShared } from "./native/google/doc-readings";
import { actionPlaces, docsOps, editsSince, oursIn, standingActions } from "./native/google/docs";
import {
  type DocModel,
  type DocOperation,
  documentRef,
  readDocument,
  resolveMoved,
  resolveOperations,
  withShownPictures,
} from "./native/google/docs-plan";
import type { NativePreview } from "./native/types";

type GoogleDocChange = schema.GoogleDocChange;

/**
 * A Google Doc as the person sees it beside the conversation (docs/adr/doug-0233-google-docs-edits.md, step 2): the
 * document an approval of `docs_edit` or `docs_undo` acts on, read now through the same account, its paragraphs as
 * text runs, and the excerpts the edit changes (waiting) or changed (done) marked. Asked again every few seconds by
 * the panel, so what the agent and anyone else write shows as it lands, and the marks follow their excerpts wherever
 * the text around them pushes them. A Docs link opens it too, before any edit (`googleDocByLink`), and from then on it
 * follows the edits asked on that document. Read-only, except the person's own "Desfazer" (`undoGoogleDocEdit`), which
 * writes only what the edit's card showed, back, while what the edit wrote stays as it left it.
 */

export type GoogleDocMark = "pending" | "changed" | "removed";

export interface GoogleDocSegment {
  text: string;
  bold?: true;
  italic?: true;
  /** `pending`: what the waiting edit changes; `changed`: what the edit wrote; `removed`: text the edit took out. */
  mark?: GoogleDocMark;
  /** Whose edit marks it, by the agent's name: a round has several (decision 17). */
  by?: string;
  /** The Drive picture that stands or will stand here, shown through the approval that puts it in (decision 16). */
  image?: GoogleDocSegmentImage;
}

export interface GoogleDocSegmentImage {
  approvalId: string;
  artifactId: string;
  name: string;
  /** On the page, in points. */
  width: number;
  height: number;
}

export interface GoogleDocViewParagraph {
  /** `HEADING_1`…`HEADING_3`, `TITLE`, `SUBTITLE`, `NORMAL_TEXT`. */
  heading: string | null;
  bullet: boolean;
  segments: GoogleDocSegment[];
}

export type GoogleDocViewState =
  /** Opened by its link: no edit waits on it nor went through lately. */
  | "open"
  /** The edit waits for a decision: its excerpts are marked where they stand now. */
  | "pending"
  /** The edit went through and what it wrote stands as it left it, wherever it is now: marked. */
  | "applied"
  /** Done, then someone changed what it wrote: the pieces still as they were are marked. */
  | "changed_since"
  /** The edit was undone. */
  | "undone"
  /** The waiting edit's own excerpt was changed by someone: approving it writes nothing. */
  | "stale"
  /** Approved, and nothing was written: its excerpt had changed, or the document never stopped moving. */
  | "not_written"
  /** Refused, expired or canceled: the document as it is. */
  | "closed";

export interface GoogleDocView {
  /** The edit it shows; null: the document alone, opened by its link. */
  approvalId: string | null;
  documentId: string;
  tabId: string | null;
  title: string;
  url: string;
  account: string | null;
  revisionId: string;
  state: GoogleDocViewState;
  editId: string | null;
  /** The person may put the edit back from the panel ("Desfazer"). */
  canUndo: boolean;
  paragraphs: GoogleDocViewParagraph[];
  /** How many excerpts are marked. */
  marks: number;
  /** The document was longer than the panel shows. */
  truncated: boolean;
  readAt: string;
}

const MAX_PARAGRAPHS = 3000;
const MAX_CHARS = 300_000;
interface ViewWho {
  actorId: string;
  orgId: string;
  approvalId: string;
}

/** The approval, seen by this person, and what the panel needs of it. */
async function approvalOf(deps: ViewDeps, who: ViewWho) {
  // Throws NotFound when this person can't see it, as the approval's own page.
  const visible = await getApproval(deps.db, who.actorId, who.orgId, who.approvalId);
  const [row] = await deps.db
    .select()
    .from(schema.approvals)
    .where(and(eq(schema.approvals.id, who.approvalId), eq(schema.approvals.orgId, who.orgId)));
  if (!row) throw new NotFoundError("Approval not found");
  const verb = verbOf(row.tool);
  if (!verb) throw new ValidationError("This approval is not a Google Doc edit", "google_doc.not_a_doc");
  // Who could approve it (the card's own `canDecide` is only while it waits).
  const canDecide = visible.canDecide === true || (await couldDecideApproval(deps.db, who.actorId, who.orgId, row.id));
  return { row, verb, canDecide };
}

/** The kept edit an approval made (`docs_edit`, from its result) or acts on (`docs_undo`, its `edit_id`). */
async function editOf(db: Database, orgId: string, row: typeof schema.approvals.$inferSelect, verb: Verb) {
  const byId = async (id: string) =>
    (
      await db
        .select()
        .from(schema.googleDocEdits)
        .where(and(eq(schema.googleDocEdits.id, id), eq(schema.googleDocEdits.orgId, orgId)))
    )[0] ?? null;
  if (verb === "undo") {
    const id = String(row.params.edit_id ?? "");
    return /^[0-9a-f-]{36}$/i.test(id) ? byId(id) : null;
  }
  if (row.status !== "approved") return null;
  const content = String((row.result as { content?: unknown } | null)?.content ?? "");
  const named = EDIT_ID.exec(content)?.[1];
  if (named) return byId(named);
  // A result cut short: the run's last edit of that document.
  const documentId = documentIdOf(row.params);
  if (!row.runId || !documentId) return null;
  const [last] = await db
    .select()
    .from(schema.googleDocEdits)
    .where(
      and(
        eq(schema.googleDocEdits.orgId, orgId),
        eq(schema.googleDocEdits.runId, row.runId),
        eq(schema.googleDocEdits.documentId, documentId),
      ),
    )
    .orderBy(desc(schema.googleDocEdits.createdAt))
    .limit(1);
  return last ?? null;
}

/** A picture's place in the text. */
const PICTURE = "▢";

/** Where each marked excerpt is, in the document's indexes as read now. */
interface Mark {
  start: number;
  end: number;
  mark: GoogleDocMark;
  /** `removed`: the text that stood there. */
  text?: string;
  by?: string;
  image?: GoogleDocSegmentImage;
}

/** An edit's marks, with whose they are and the way to its pictures. */
async function signed(
  db: Database,
  row: typeof schema.approvals.$inferSelect,
  marks: (Omit<Mark, "image"> & { image?: schema.GoogleDocImage })[],
): Promise<Mark[]> {
  if (marks.length === 0) return [];
  const [agent] = await db
    .select({ name: schema.agents.name })
    .from(schema.agents)
    .where(and(eq(schema.agents.id, row.agentId), eq(schema.agents.orgId, row.orgId)));
  return marks.map(({ image, ...mark }) => ({
    ...mark,
    ...(agent ? { by: agent.name } : {}),
    ...(image
      ? {
          image: {
            approvalId: row.id,
            artifactId: image.artifactId,
            name: image.name,
            width: image.width,
            height: image.height,
          },
        }
      : {}),
  }));
}

type Unsigned = Parameters<typeof signed>[2];

/** What an edit wrote, where it stands (its inverse, placed in the document as read now). */
function writtenMarks(inverse: GoogleDocChange[]): Unsigned {
  return inverse.map((c: GoogleDocChange) => {
    if (c.kind === "insert") return { start: c.start, end: c.start, mark: "removed", text: c.text };
    return { start: c.start, end: c.end, mark: "changed", image: c.image };
  });
}

/** What a waiting change will touch, at the revision read now. */
function pendingMarks(changes: GoogleDocChange[]): Unsigned {
  return changes.map((c) => ({
    start: c.start,
    end: c.end,
    mark: "pending",
    image: c.image,
    ...(c.start === c.end ? { text: c.image ? PICTURE : "" } : {}),
  }));
}

/** The paragraphs as runs of text, split where the style or a mark changes. */
function paragraphsOf(model: DocModel, marks: Mark[]): { paragraphs: GoogleDocViewParagraph[]; truncated: boolean } {
  const paragraphs: GoogleDocViewParagraph[] = [];
  let chars = 0;
  let truncated = false;
  const styleAt = (index: number) => model.runs.find((r) => r.start <= index && index < r.end);
  const markAt = (index: number) => marks.find((m) => m.start < m.end && m.start <= index && index < m.end);
  for (const p of model.paragraphs) {
    if (paragraphs.length >= MAX_PARAGRAPHS || chars >= MAX_CHARS) {
      truncated = true;
      break;
    }
    const segments: GoogleDocSegment[] = [];
    const push = (text: string, style: ReturnType<typeof styleAt>, of?: Mark, mark = of?.mark) => {
      const prev = segments.at(-1);
      const bold = style?.bold === true || undefined;
      const italic = style?.italic === true || undefined;
      const same = prev && prev.bold === bold && prev.italic === italic && prev.mark === mark && prev.by === of?.by;
      if (same && !prev.image && !of?.image && mark !== "removed") {
        prev.text += text;
        return;
      }
      segments.push({
        text,
        ...(bold ? { bold } : {}),
        ...(italic ? { italic } : {}),
        ...(mark ? { mark } : {}),
        ...(of?.by ? { by: of.by } : {}),
        ...(of?.image ? { image: of.image } : {}),
      });
    };
    const point = (m: Mark) => push(m.text ?? "", undefined, m, m.mark === "pending" ? "pending" : "removed");
    for (let i = 0; i < p.text.length; i++) {
      const index = p.start + i;
      for (const m of marks) {
        if (m.start === m.end && m.start === index) point(m);
      }
      const ch = p.text[i] === "\uFFFC" ? PICTURE : (p.text[i] as string);
      push(ch, styleAt(index), markAt(index));
    }
    // Something taken out right at the paragraph's end.
    for (const m of marks) {
      if (m.start === m.end && m.start === p.start + p.text.length) point(m);
    }
    chars += p.text.length;
    paragraphs.push({ heading: p.heading, bullet: p.bullet, segments });
  }
  return { paragraphs, truncated };
}

const linkOf = (documentId: string, tabId: string | null) =>
  `https://docs.google.com/document/d/${documentId}/edit${tabId ? `?tab=${encodeURIComponent(tabId)}` : ""}`;

/** The panel's view of the document an approval's Google Doc edit acts on, read now. */
export function googleDocView(deps: ViewDeps, who: ViewWho): Promise<GoogleDocView> {
  return asApi(() => viewOf(deps, who));
}

async function viewOf(deps: ViewDeps, who: ViewWho): Promise<GoogleDocView> {
  const { row, verb, canDecide } = await approvalOf(deps, who);
  const edit = await editOf(deps.db, who.orgId, row, verb);
  const documentId = edit?.documentId ?? documentIdOf(row.params);
  if (!documentId) throw new ValidationError("This approval names no Google Doc", "google_doc.no_document");
  const tabId =
    edit?.tabId ??
    (typeof row.params.tab_id === "string" ? row.params.tab_id : null) ??
    (typeof row.params.document === "string" ? documentRef(row.params.document).tabId : null);
  const connectionId = edit?.connectionId ?? row.connectionId;
  const reach = await reachFor(deps, who.orgId, connectionId);
  const { via, raw } = await openShared(`${who.orgId}:${connectionId}`, documentId, reach);
  const model = readDocument(raw, tabId);

  let state: GoogleDocViewState = "closed";
  let own: Unsigned = [];
  // What the edit wrote, where it stands now: without the actions put back one by one, nor a piece someone changed.
  const kept = edit ? actionPlaces(model, edit).filter((c) => c !== null) : [];
  const intact = !edit || kept.length === standingActions(edit).length;
  if (row.status === "pending") {
    if (verb === "edit") {
      const changes = await pendingChanges(deps, model, row);
      state = changes ? "pending" : "stale";
      if (changes) own = pendingMarks(changes);
    } else if (edit) {
      // An undo waiting: what it will put back is what the edit wrote.
      state = intact ? "pending" : "stale";
      if (intact) own = writtenMarks(kept).map((m) => ({ ...m, mark: "pending" }));
    }
  } else if (row.status === "approved" && edit) {
    if (verb === "undo" || edit.undoneAt) state = "undone";
    else {
      state = intact ? "applied" : "changed_since";
      own = writtenMarks(kept);
    }
  } else if (row.status === "approved" && NOT_WRITTEN.has(String((row.result as { code?: unknown } | null)?.code))) {
    state = "not_written";
  }
  const marks = [...(await signed(deps.db, row, own)), ...(await roundMarks(deps, who, row, model, documentId))];
  return {
    ...pageOf(model, documentId, via, marks),
    approvalId: row.id,
    state,
    editId: edit?.id ?? null,
    canUndo: state === "applied" && verb === "edit" && canDecide && kept.length > 0,
  };
}

/**
 * What the other edits of the same round (one card, several agents: decision 17) change or wrote in this tab, where it
 * stands now. Only the ones this person sees, all asked in this one conversation.
 */
async function roundMarks(
  deps: ViewDeps,
  who: ViewWho,
  row: typeof schema.approvals.$inferSelect,
  model: DocModel,
  documentId: string,
): Promise<Mark[]> {
  const { approvals } = schema;
  if (!row.messageId || verbOf(row.tool) !== "edit") return [];
  const others = await deps.db
    .select({ id: approvals.id })
    .from(approvals)
    .where(
      and(
        eq(approvals.orgId, who.orgId),
        eq(approvals.messageId, row.messageId),
        ne(approvals.id, row.id),
        inArray(approvals.status, ["pending", "approved"]),
      ),
    );
  if (others.length === 0) return [];
  const seen = await approvalsSeen(
    deps.db,
    who.actorId,
    who.orgId,
    others.map((o) => o.id),
  );
  const marks: Mark[] = [];
  for (const { row: other } of seen) {
    if (verbOf(other.tool) !== "edit" || documentIdOf(other.params) !== documentId) continue;
    // Its card names the tab it read: `?tab=` in its link.
    if (documentRef(other.preview?.target.url ?? documentId).tabId !== model.tabId) continue;
    if (other.status === "pending") {
      const changes = (await pendingChanges(deps, model, other)) ?? [];
      marks.push(...(await signed(deps.db, other, pendingMarks(changes))));
      continue;
    }
    const edit = await editOf(deps.db, who.orgId, other, "edit");
    if (!edit || edit.undoneAt) continue;
    const places = actionPlaces(model, edit).filter((c) => c !== null);
    marks.push(...(await signed(deps.db, other, writtenMarks(places))));
  }
  return marks;
}

/** A waiting edit's changes where its excerpts stand now; null when someone changed one of them. */
async function pendingChanges(
  deps: ViewDeps,
  model: DocModel,
  row: typeof schema.approvals.$inferSelect,
): Promise<GoogleDocChange[] | null> {
  const shown = row.preview?.changes ?? [];
  const operations = withShownPictures((row.params.operations ?? []) as DocOperation[], shown);
  try {
    const selection =
      row.runId &&
      (await selectionFor({ db: deps.db, ctx: { orgId: row.orgId, agentId: row.agentId, runId: row.runId } }));
    if (selection)
      return selectedChange(selection, selection.documentId, model, operations, String(row.params.revision_id));
    return row.params.revision_id === model.revisionId
      ? resolveOperations(model, operations)
      : resolveMoved(model, operations, shown, await oursSince(deps, model, row));
  } catch {
    return null;
  }
}

/** What the edits made here since a card was asked changed around its excerpts, as its own write will read it. */
async function oursSince(deps: ViewDeps, model: DocModel, row: typeof schema.approvals.$inferSelect) {
  const documentId = documentIdOf(row.params);
  return documentId ? oursIn(model, await editsSince(deps.db, row.orgId, documentId, row.createdAt)) : [];
}

/** The document itself, as the panel draws it. */
function pageOf(
  model: DocModel,
  documentId: string,
  via: { label: string | null; name: string },
  marks: Mark[],
): Omit<GoogleDocView, "approvalId" | "state" | "editId" | "canUndo"> {
  const { paragraphs, truncated } = paragraphsOf(model, marks);
  return {
    documentId,
    tabId: model.tabId,
    title: model.title,
    url: linkOf(documentId, model.tabId),
    account: via.label ?? via.name,
    revisionId: model.revisionId,
    paragraphs,
    marks: marks.length,
    truncated,
    readAt: new Date().toISOString(),
  };
}

interface LinkWho {
  actorId: string;
  orgId: string;
}

/** How long after it went through an edit still shows when its document is opened by the link. */
const FOLLOWED_MS = 60 * 60_000;

/**
 * The edit a document opened by its link shows: the newest one waiting that this person may see, else the newest that
 * ran within the hour. So a panel opened before any edit marks each one as it is asked and as it lands. Only the ones
 * asked in the conversation it stands beside: one asked in a private conversation never shows in a group.
 */
async function followedApproval(
  deps: ViewDeps,
  who: LinkWho,
  documentId: string,
  channelId: string,
): Promise<string | null> {
  const { approvals } = schema;
  const rows = await deps.db
    .select({ id: approvals.id, status: approvals.status, tool: approvals.tool })
    .from(approvals)
    .where(
      and(
        eq(approvals.orgId, who.orgId),
        eq(approvals.channelId, channelId),
        inArray(approvals.status, ["pending", "approved"]),
        gt(approvals.createdAt, new Date(Date.now() - 24 * FOLLOWED_MS)),
        sql`position(${documentId} in coalesce(${approvals.params}->>'document', '')) > 0`,
      ),
    )
    .orderBy(desc(approvals.createdAt))
    .limit(10);
  const edits = rows.filter((r) => verbOf(r.tool) === "edit");
  if (edits.length === 0) return null;
  const ordered = [...edits.filter((e) => e.status === "pending"), ...edits.filter((e) => e.status !== "pending")];
  const seen = await approvalsSeen(
    deps.db,
    who.actorId,
    who.orgId,
    ordered.map((e) => e.id),
  ).catch((error) => {
    if (error instanceof NotFoundError || error instanceof ForbiddenError) return [];
    throw error;
  });
  const byId = new Map(seen.map(({ row }) => [row.id, row]));
  const now = Date.now();
  for (const r of ordered) {
    const row = byId.get(r.id);
    if (!row) continue;
    if (r.status === "pending") return r.id;
    if (row.executedAt && now - row.executedAt.getTime() < FOLLOWED_MS) return r.id;
  }
  return null;
}

/** Whether a Docs link opens beside the conversation for this person: they have a Google Docs account to read with. */
export async function googleDocsForPerson(deps: ViewDeps, who: LinkWho): Promise<boolean> {
  return (await personDocsConnections(deps.db, who.actorId, who.orgId, deps)).length > 0;
}

/**
 * A document opened by its link, before any edit: read through the Google Docs accounts this person may use
 * (`personDocsConnections`), then following the edits asked on it.
 */
export function googleDocByLink(
  deps: ViewDeps,
  who: LinkWho,
  link: { documentId: string; tabId: string | null; channelId: string },
): Promise<GoogleDocView> {
  return asApi(async () => {
    await requireChannelAccess(deps.db, who.actorId, who.orgId, link.channelId);
    const connections = await personDocsConnections(deps.db, who.actorId, who.orgId, deps);
    if (connections.length === 0) {
      throw new ForbiddenError("No Google Docs account here opens for you", "google_doc.no_account");
    }
    const approvalId = await followedApproval(deps, who, link.documentId, link.channelId);
    if (approvalId) return viewOf(deps, { ...who, approvalId });
    const { via, raw } = await readByLink(deps, who.orgId, link.documentId, connections, true);
    return {
      ...pageOf(readDocument(raw, link.tabId), link.documentId, via, []),
      approvalId: null,
      state: "open",
      editId: null,
      canUndo: false,
    };
  });
}

/** The edit a person's "Desfazer" puts back, and the way to it, refused plainly when it can't be. */
async function undoTarget(deps: ViewDeps, who: ViewWho) {
  const { row, verb, canDecide } = await approvalOf(deps, who);
  if (verb !== "edit" || row.status !== "approved") {
    throw new ValidationError("Only an edit that went through can be undone here", "google_doc.not_undoable");
  }
  if (!canDecide) throw new ForbiddenError("Only who could approve this edit can undo it", "google_doc.not_yours");
  const edit = await editOf(deps.db, who.orgId, row, verb);
  if (!edit) throw new ValidationError("This edit wasn't kept, so it can't be undone here", "google_doc.no_edit");
  if (edit.undoneAt) throw new ValidationError("This edit was already undone", "google_doc.undone");
  const reach = await reachFor(deps, who.orgId, edit.connectionId);
  return { row, edit, reach };
}

/** What "Desfazer" will change, as a card shows it: the text the edit wrote and the text it puts back. */
export function googleDocUndoPreview(deps: ViewDeps, who: ViewWho): Promise<NativePreview> {
  return asApi(async () => {
    const { row, edit, reach } = await undoTarget(deps, who);
    return docsOps.undoPreview({ edit_id: edit.id }, reach, {
      db: deps.db,
      ctx: { orgId: who.orgId, agentId: row.agentId, runId: row.runId ?? "" },
    });
  });
}

/**
 * A picture an approval puts in or takes out, for its card and the panel: a light copy of the very version the card is
 * about, to who may see that approval, as they see the words it changes.
 */
export async function googleDocPicture(deps: ViewDeps & { artifacts: ArtifactDeps }, who: ViewWho, artifactId: string) {
  const { row } = await approvalOf(deps, who);
  const image = row.preview?.changes.find((c) => c.image?.artifactId === artifactId)?.image;
  const shown =
    image && (await pictureById(deps.artifacts, who.orgId, artifactId, { version: image.version, size: "tile" }));
  if (!shown) throw new NotFoundError("Picture not found");
  return shown;
}

/**
 * The person's own "Desfazer": the edit put back where it stands now, the same request `docs_undo` sends (it refuses
 * when someone changed what the edit wrote). Pressing it, after seeing what changes, is the decision.
 */
export function undoGoogleDocEdit(deps: ViewDeps, who: ViewWho): Promise<GoogleDocView> {
  return asApi(async () => {
    const { row, edit, reach } = await undoTarget(deps, who);
    await docsOps.undo({ edit_id: edit.id }, reach, {
      db: deps.db,
      ctx: { orgId: who.orgId, agentId: row.agentId, runId: row.runId ?? "" },
    });
    return viewOf(deps, who);
  });
}
