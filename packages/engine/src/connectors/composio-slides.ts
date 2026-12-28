import type { ComposioClient } from "@dougbot/adapters";
import { and, type Database, eq, schema, sql } from "@dougbot/db";
import { PRESENTATION_RULE } from "../approval-rules";
import { connectorKeyOf } from "../connector-usage";
import { composioUserId } from "../mail/accounts";
import type { JsonSchema } from "../tools/json-schema";
import { grantedScopeKeys, isAllowed, toolAccess } from "../tools/scopes";
import type { ToolContext, ToolDefinition, ToolOutput, ToolSource } from "../tools/types";
import { untrustedBlock } from "../untrusted";
import { type ComposioConnectors, composioServiceOf } from "./composio";
import { composioRefusal, failureOf, previewed } from "./composio-docs";
import { activeConnections, type ConnectorConnection, markToReconnect, toolPrefixOfConnection } from "./connections";
import { customScope } from "./custom";
import { exposedToolName } from "./mcp";
import { DocsNoAccess, DocsRevisionMoved, docsRetry, inTurn } from "./native/google/docs";
import { ExcerptChanged } from "./native/google/docs-plan";
import {
  elementType,
  goesBack,
  imageWithdrawAlong,
  MAX_REQUESTS,
  needsLook,
  planSlides,
  presentationRef,
  type RawElement,
  type RawPresentation,
  readPresentation,
  requestsBack,
  slideImagePosition,
  slidePreview,
  stillThere,
  withAfter,
  withNames,
} from "./native/google/slides-plan";
import { NativeError, type NativePreview } from "./native/types";
import { auditLabel, personalTool, usableConnections } from "./personal";

/**
 * Google Slides on the connections made through Composio (docs/adr/doug-0234-google-slides-edits.md): `slides_read`,
 * `slides_edit` with Google's own requests, its card showing what changes on each slide, and `slides_undo`. Google is
 * reached through two of Composio's own actions, the write pinned to the revision it was planned on.
 */

const TOOLKIT = "googleslides";
const APP = "Google Slides";
export const SLIDES_READ_ACTION = "GOOGLESLIDES_PRESENTATIONS_GET";
export const SLIDES_BATCH_ACTION = "GOOGLESLIDES_PRESENTATIONS_BATCH_UPDATE";
type SlidesVerb = "slides_read" | "slides_edit" | "slides_undo";
type SlideEdit = typeof schema.googleSlideEdits.$inferSelect;
type Settled = schema.GoogleDocSettled;

const WRITTEN_OVER =
  "Someone changed this part of the presentation since, so putting it back could take their work. Nothing was changed.";
const MOVED =
  "The presentation changed where this edit goes since it was read, so nothing was written. Read it again with slides_read and propose the change again with slides_edit.";
const UNKNOWN =
  "Google didn't answer in time: the edit may have gone through. Read the presentation with slides_read before trying again.";

export const isComposioSlides = (c: ConnectorConnection) =>
  composioServiceOf(c.serverUrl)?.way.toolkit === TOOLKIT && !!c.composioAccountId && c.status !== "needs_reconnect";

export const presentationLink = (id: string) => `https://docs.google.com/presentation/d/${id}/edit`;

// ── Google, through Composio ─────────────────────────────────────────────────

interface BatchAnswer {
  presentationId?: string;
  writeControl?: { requiredRevisionId?: string };
}

/** The answer in an action's `data`: as it comes, or wrapped. */
function inside<T extends object>(data: unknown, is: (o: Record<string, unknown>) => boolean): T | null {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const o = data as Record<string, unknown>;
  if (is(o)) return o as T;
  for (const key of ["presentation", "data", "response_data", "result"]) {
    const inner = inside<T>(o[key], is);
    if (inner) return inner;
  }
  return null;
}

export interface SlidesAccount {
  connection: ConnectorConnection;
  /** As the agent and people read it. */
  name: string;
  get(id: string): Promise<RawPresentation>;
  thumbnail(id: string, pageId: string): Promise<string | null>;
  write(id: string, revisionId: string, requests: Record<string, unknown>[]): Promise<string | null>;
}

export function slidesAccount(client: ComposioClient, connection: ConnectorConnection, db: Database): SlidesAccount {
  const version = composioServiceOf(connection.serverUrl)?.way.version;
  const account = {
    connectedAccountId: connection.composioAccountId ?? "",
    userId: composioUserId(connection.composioUserOrgId ?? connection.orgId, connection.ownerUserId),
    toolkit: TOOLKIT,
  };
  async function run(slug: string, args: Record<string, unknown>, writes: boolean): Promise<unknown> {
    try {
      return await client.executeTool(slug, account, args, version);
    } catch (error) {
      const refused = await composioRefusal(db, connection, error, writes, APP);
      if (refused.code === "connector.needs_reconnect") await markToReconnect(db, connection, refused.message);
      if (refused.code === "connector.unknown_result") throw new NativeError(refused.code, UNKNOWN);
      throw refused;
    }
  }
  return {
    connection,
    name: connection.accountLabel ?? auditLabel(connection),
    async get(id) {
      const data = await run(SLIDES_READ_ACTION, { presentationId: id }, false);
      const found = inside<RawPresentation>(data, (o) => Array.isArray(o.slides) || typeof o.revisionId === "string");
      if (!found) {
        throw new NativeError("connector.failed", "Composio gave back the presentation in a form we can't read.");
      }
      return found;
    },
    async thumbnail(id, pageId) {
      const data = await run(
        "GOOGLESLIDES_GET_PAGE_THUMBNAIL2",
        {
          presentationId: id,
          pageObjectId: pageId,
          "thumbnailProperties.thumbnailSize": "SMALL",
        },
        false,
      );
      const result = inside<{ contentUrl: string }>(data, (o) => typeof o.contentUrl === "string");
      return result ? downloadSlidePng(result.contentUrl) : null;
    },
    async write(id, revisionId, requests) {
      const args = { presentationId: id, requests, writeControl: { requiredRevisionId: revisionId } };
      const data = await run(SLIDES_BATCH_ACTION, args, true);
      const answer = inside<BatchAnswer>(data, (o) => "writeControl" in o || "replies" in o || "presentationId" in o);
      if (!answer) throw new NativeError("connector.unknown_result", UNKNOWN);
      return answer.writeControl?.requiredRevisionId ?? null;
    },
  };
}

/** Keep only pixels, never Google's account-bearing temporary URL. */
async function downloadSlidePng(raw: string): Promise<string | null> {
  const url = new URL(raw);
  if (
    url.origin !== `https://${url.hostname}` ||
    url.username ||
    url.password ||
    !url.hostname.endsWith(".googleusercontent.com")
  )
    return null;
  const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(3500) });
  const reader = response.body?.getReader();
  if (!reader) return null;
  try {
    if (!response.ok || response.headers.get("content-type")?.split(";")[0] !== "image/png") return null;
    const chunks: Buffer[] = [];
    let size = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 96 * 1024) return null;
      chunks.push(Buffer.from(value));
    }
    const png = Buffer.concat(chunks);
    return png.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ? png.toString("base64") : null;
  } finally {
    await reader.cancel().catch(() => {});
  }
}

type SlideChange = schema.GoogleSlideChange;

async function imagePreviews(
  via: SlidesAccount,
  raw: RawPresentation,
  id: string,
  changes: SlideChange[],
  kind: "item_removed" | "item_added",
): Promise<Map<number, NonNullable<SlideChange["picture"]>>> {
  const pictures = new Map<number, NonNullable<SlideChange["picture"]>>();
  const pages = new Map<string, string | null>();
  for (const [index, change] of changes.entries()) {
    if (change.kind !== kind || !change.pageId) continue;
    const corners = slideImagePosition(raw, change.pageId, change.objectId);
    if (!corners) continue;
    // Preview capture must not add unbounded work to edits that touch many images.
    if (pictures.size >= 4) break;
    if (!pages.has(change.pageId)) {
      const png = await via.thumbnail(id, change.pageId).catch(() => null);
      pages.set(change.pageId, png);
    }
    const png = pages.get(change.pageId);
    if (png) pictures.set(index, { png, corners });
    if (pages.size >= 4) break;
  }
  return pictures;
}

/** The accounts a call may use: its connection's, then the others with the same holder whose same tool the agent has. */
type Reach = () => Promise<SlidesAccount[]>;

async function openWith(reach: Reach, id: string): Promise<{ via: SlidesAccount; raw: RawPresentation }> {
  const missed: string[] = [];
  for (const via of await reach()) {
    try {
      const raw = await via.get(id);
      keep(id, raw);
      return { via, raw };
    } catch (error) {
      const next =
        error instanceof DocsNoAccess || (error instanceof NativeError && error.code === "connector.needs_reconnect");
      if (!next) throw error;
      missed.push(via.name);
    }
  }
  throw new NativeError(
    "connector.refused",
    `This presentation isn't open to any connected Google Slides account (${missed.join(", ") || "none"}). Connect the Google account that has it (Settings › Connected apps › Google Slides) or ask its owner to share it. Nothing was changed.`,
  );
}

/** The last readings, by revision: whether what an edit touches moved since the agent read it. */
const readings = new Map<string, RawPresentation>();
const READINGS_MAX = 12;
function keep(id: string, raw: RawPresentation) {
  const key = `${id}:${raw.revisionId}`;
  readings.delete(key);
  readings.set(key, raw);
  const oldest = readings.keys().next().value;
  if (readings.size > READINGS_MAX && oldest !== undefined) readings.delete(oldest);
}
/** Tests: forget them. */
export const forgetSlideReadings = () => readings.clear();

// ── The tools ────────────────────────────────────────────────────────────────

const str = (v: unknown) => (typeof v === "string" ? v : "");
const points = (emu: number) => Math.round(emu / 12_700);

/** Where an element stands on its slide, in points. */
function boxOf(el: RawElement): string {
  const { transform: t, size } = el;
  if (!t || !size) return "";
  const w = (size.width?.magnitude ?? 0) * (t.scaleX ?? 1);
  const h = (size.height?.magnitude ?? 0) * (t.scaleY ?? 1);
  return ` at ${points(t.translateX ?? 0)},${points(t.translateY ?? 0)} size ${points(w)}×${points(h)}pt`;
}

const MAX_TEXT_OUT = 40_000;

async function readTool(input: Record<string, unknown>, reach: Reach): Promise<ToolOutput> {
  const id = presentationRef(str(input.presentation));
  const { via, raw } = await openWith(reach, id);
  const model = readPresentation(raw);
  const only = Number(input.slide) || null;
  const lines = [`Title: ${model.title}`];
  const layouts = (raw.layouts ?? []).map(
    (l) => `${l.objectId} (${l.layoutProperties?.displayName ?? l.layoutProperties?.name ?? "?"})`,
  );
  if (layouts.length > 0) lines.push(`Layouts: ${layouts.join(", ")}`);
  for (const [i, page] of (raw.slides ?? []).entries()) {
    if (only && only !== i + 1) continue;
    lines.push(`\n## Slide ${i + 1}: ${page.objectId}`);
    const told = (el: RawElement, depth: number) => {
      const pad = "  ".repeat(depth);
      const said = el.description || el.title ? ` (${[el.title, el.description].filter(Boolean).join(": ")})` : "";
      lines.push(`${pad}- ${el.objectId} ${elementType(el)}${boxOf(el)}${said}`);
      for (const t of model.texts.values()) {
        if (t.objectId !== el.objectId) continue;
        const cell = t.cell ? `cell ${t.cell.row},${t.cell.column} ` : "";
        lines.push(`${pad}  ${cell}${t.text ? JSON.stringify(t.text) : "(no text)"}`);
      }
      for (const child of el.elementGroup?.children ?? []) told(child, depth + 1);
    };
    for (const el of page.pageElements ?? []) told(el, 0);
    for (const t of model.texts.values()) {
      if (t.pageId === page.objectId && t.role === "NOTES") {
        lines.push(`- ${t.objectId} speaker notes\n  ${t.text ? JSON.stringify(t.text) : "(no text)"}`);
      }
    }
  }
  const all = lines.join("\n");
  const cut = all.length > MAX_TEXT_OUT;
  const text = untrustedBlock(
    `google slides ${id}`,
    cut ? `${all.slice(0, MAX_TEXT_OUT)}\n[… cut: read one slide at a time with slide]` : all,
  );
  return {
    content: `Google Slides presentation ${id} as the account ${via.name} reads it. revisionId: ${model.revisionId}\n${text}\nTo change it: slides_edit with this revisionId.`,
    data: { presentationId: id, revisionId: model.revisionId, account: via.name, slides: model.slides.length },
  };
}

const requestsOf = (input: Record<string, unknown>) => (Array.isArray(input.requests) ? input.requests : []);
/**
 * What "Aprovar sempre nesta apresentação" keeps for an edit: the presentation itself. Null for one a person looks at
 * every time, as its card says (`needsLook`): something taken out for good, or a picture from the internet.
 */
export function presentationRuleTarget(input: Record<string, unknown>): string | null {
  try {
    if (needsLook(requestsOf(input))) return null;
    return `${PRESENTATION_RULE}${presentationRef(str(input.presentation))}`;
  } catch {
    return null;
  }
}

const same = (a: (string | undefined)[], b: string[]) => a.length === b.length && b.every((s, i) => a[i] === s);

const targetOf = (via: SlidesAccount, id: string, title: string): NativePreview["target"] => ({
  kind: "google_slides",
  title,
  url: presentationLink(id),
  account: via.connection.accountLabel,
});

function writable(via: SlidesAccount, raw: RawPresentation): string {
  // Google gives the revision only to an account that may edit.
  if (raw.revisionId) return raw.revisionId;
  throw new NativeError(
    "connector.refused",
    `The Google account ${via.name} can read this presentation but not edit it. Nothing was changed: ask its owner for edit access.`,
  );
}

async function editPreview(input: Record<string, unknown>, reach: Reach): Promise<NativePreview> {
  const id = presentationRef(str(input.presentation));
  const requests = withNames(requestsOf(input), "new");
  const { via, raw } = await openWith(reach, id);
  const revision = writable(via, raw);
  const plan = planSlides(raw, requests);
  const read = str(input.revision_id).trim();
  if (read !== revision) {
    const then = readings.get(`${id}:${read}`);
    let stands = false;
    try {
      stands = then !== undefined && same(planSlides(then, requests).seen, plan.seen);
    } catch {
      // The requests didn't fit the presentation as it was read: it moved.
    }
    if (!stands) throw new ExcerptChanged(MOVED);
  }
  return {
    target: targetOf(via, id, raw.title?.trim() ?? ""),
    changes: plan.changes.map((c, i) => slidePreview(c, false, plan.seen[i])),
  };
}

/** The approved card of this call: what it showed. */
async function cardOf(ctx: ToolContext) {
  if (!ctx.runId || !ctx.toolUseId) return null;
  const { approvals } = schema;
  const [row] = await ctx.db
    .select({ preview: approvals.preview })
    .from(approvals)
    .where(and(eq(approvals.orgId, ctx.orgId), eq(approvals.runId, ctx.runId), eq(approvals.toolUseId, ctx.toolUseId)));
  return row?.preview ?? null;
}

/** Plans on the presentation as it is now and writes pinned to it; when it moved in between, reads and plans again. */
async function writePinned<P extends { via: SlidesAccount; raw: RawPresentation; requests: Record<string, unknown>[] }>(
  id: string,
  plan: () => Promise<P>,
): Promise<P & { after: string | null }> {
  for (const pause of docsRetry.pausesMs) {
    if (pause > 0) await new Promise((done) => setTimeout(done, pause));
    const planned = await plan();
    try {
      return { ...planned, after: await planned.via.write(id, writable(planned.via, planned.raw), planned.requests) };
    } catch (error) {
      if (error instanceof DocsNoAccess) {
        throw new NativeError(
          "connector.refused",
          `The Google account ${planned.via.name} can't edit this presentation. Nothing was changed.`,
        );
      }
      if (!(error instanceof DocsRevisionMoved)) throw error;
    }
  }
  throw new NativeError(
    "connector.document_moving",
    "Someone is changing the presentation right now and it moved at every try, so nothing was written. Wait a moment, read it with slides_read and propose the change again.",
  );
}

/** What a person asked to do again from the list, when that started this run (`google-slides-requests.ts`). */
async function redoBehind(ctx: ToolContext, presentationId: string) {
  if (!ctx.runId) return null;
  const { agentRuns, messages } = schema;
  const [row] = await ctx.db
    .select({ meta: messages.meta })
    .from(agentRuns)
    .innerJoin(messages, and(eq(messages.id, agentRuns.triggerMessageId), eq(messages.orgId, ctx.orgId)))
    .where(and(eq(agentRuns.id, ctx.runId), eq(agentRuns.orgId, ctx.orgId), eq(messages.authorType, "person")));
  const ref = row?.meta?.googleSlides as GoogleSlidesRef | undefined;
  return ref?.presentationId === presentationId && ref.agentId === ctx.agentId ? ref.redoOf : null;
}

/** Only the server writes this, from the list and a person allowed to ask here. */
export interface GoogleSlidesRef {
  presentationId: string;
  agentId: string;
  slide: number;
  objectId: string;
  before: string;
  now: string;
  originalRequest: string | null;
  note: string;
  redoOf: { editId: string; actionIndex: number };
}

export function googleSlidesLine(meta: Record<string, unknown> | null | undefined) {
  const ref = meta?.googleSlides as GoogleSlidesRef | undefined;
  if (!ref) return "";
  return `\nGoogle Slides request for this turn: do one earlier change of yours again, as the person's note says. Read the presentation with slides_read, then change only what that change was about, in one slides_edit. Never undo first.\n${untrustedBlock("Google Slides change and request", JSON.stringify(ref), 20000)}`;
}

async function editTool(input: Record<string, unknown>, reach: Reach, ctx: ToolContext): Promise<ToolOutput> {
  const id = presentationRef(str(input.presentation));
  return inTurn(id, async () => {
    // No card: an agent that never asks. Read against its revision as a card's is.
    const card = (await cardOf(ctx)) ?? (ctx.approved ? null : await editPreview(input, reach));
    if (!card) throw new NativeError("connector.refused", "This edit was approved on no card. Nothing was changed.");
    const requests = withNames(requestsOf(input), `db${crypto.randomUUID().slice(0, 13)}`);
    const { via, raw, plan, after, beforePictures } = await writePinned(id, async () => {
      const opened = await openWith(reach, id);
      const planned = planSlides(opened.raw, requests);
      if (
        !same(
          card.changes.map((c) => c.slide?.seen),
          planned.seen,
        )
      )
        throw new ExcerptChanged(MOVED);
      const beforePictures = await imagePreviews(opened.via, opened.raw, id, planned.changes, "item_removed");
      return { ...opened, requests: planned.requests, plan: planned, beforePictures };
    });
    // Written: from here on nothing fails, at worst it can't be put back.
    const left = await via.get(id).catch(() => null);
    const exact = left !== null && after !== null && left.revisionId === after;
    const afterPictures = exact ? await imagePreviews(via, left, id, plan.changes, "item_added") : null;
    const stable = afterPictures?.size ? (await via.get(id).catch(() => null))?.revisionId === after : false;
    const changes = (left ? withAfter(plan.changes, left, exact) : plan.changes).map((change, index) => {
      const picture = beforePictures.get(index) ?? (stable ? afterPictures?.get(index) : undefined);
      return picture ? { ...change, picture } : change;
    });
    const redo = await redoBehind(ctx, id);
    const { googleSlideEdits } = schema;
    const editId = Bun.randomUUIDv7();
    const kept = await ctx.db
      .transaction(async (tx) => {
        await tx.insert(googleSlideEdits).values({
          id: editId,
          orgId: ctx.orgId,
          connectionId: via.connection.id,
          agentId: ctx.agentId || null,
          runId: ctx.runId || null,
          presentationId: id,
          title: raw.title?.trim() ?? "",
          account: via.connection.accountLabel,
          changes,
          redoOf: redo,
        });
        if (!redo) return;
        const mine = and(eq(googleSlideEdits.orgId, ctx.orgId), eq(googleSlideEdits.id, redo.editId));
        const [prior] = await tx.select().from(googleSlideEdits).where(mine).for("update");
        if (!prior || prior.settled.some((s) => s.index === redo.actionIndex)) return;
        const settled: Settled = {
          index: redo.actionIndex,
          state: "redone",
          at: new Date().toISOString(),
          byAgentId: ctx.agentId,
        };
        await tx
          .update(googleSlideEdits)
          .set({ settled: [...prior.settled, settled] })
          .where(mine);
      })
      .then(() => true)
      .catch((error) => {
        console.error("[google-slides] an applied edit could not be kept", error);
        return false;
      });
    const now = left?.revisionId ?? after;
    if (!kept) {
      return {
        content: `Applied to the Google Slides presentation ${id} (${presentationLink(id)}), but the way back couldn't be kept: this edit can't be undone from here. Don't write it again.`,
        data: { presentationId: id, revisionId: now, changes: changes.length },
      };
    }
    return {
      content: `Applied ${changes.length} change${changes.length === 1 ? "" : "s"} to the Google Slides presentation ${id} (${presentationLink(id)}) with the account ${via.name}.${now ? ` New revisionId: ${now}.` : ""} Edit id: ${editId} (slides_undo with it puts back the texts it changed and takes out what it added, while they stand as it left them).`,
      data: { presentationId: id, revisionId: now, editId, changes: changes.length },
    };
  });
}

/** The actions of an edit that weren't put back or redone. */
const openActions = (row: SlideEdit) =>
  row.changes.map((_, i) => i).filter((i) => !row.settled.some((s) => s.index === i));

async function editOf(db: Database, orgId: string, editId: string): Promise<SlideEdit> {
  const { googleSlideEdits } = schema;
  const [row] = /^[0-9a-f-]{36}$/i.test(editId)
    ? await db
        .select()
        .from(googleSlideEdits)
        .where(and(eq(googleSlideEdits.orgId, orgId), eq(googleSlideEdits.id, editId)))
    : [];
  if (!row) throw new NativeError("connector.refused", `There is no Google Slides edit ${editId || "(no id)"} here.`);
  return row;
}

/** What puts back these actions of an edit (all that can, when none is said), on the presentation as it is now. */
async function planBack(row: SlideEdit, via: SlidesAccount, only?: number[]) {
  const open = openActions(row);
  const picked = only
    ? [...new Set(only.flatMap((index) => [index, ...imageWithdrawAlong(row.changes, index, open)]))]
    : open.filter((i) => goesBack(row.changes[i] as schema.GoogleSlideChange));
  if (picked.length === 0 || picked.some((i) => !open.includes(i))) {
    throw new NativeError("connector.refused", "That was already put back, or can't be. Nothing was changed.");
  }
  const raw = await via.get(row.presentationId);
  const model = readPresentation(raw);
  const changes = picked.map((i) => row.changes[i] as schema.GoogleSlideChange);
  if (!changes.every((c) => stillThere(raw, model, c, row.changes))) throw new ExcerptChanged(WRITTEN_OVER);
  return { via, raw, picked, changes, requests: requestsBack(model, changes) };
}

/** Puts back an edit, or some of its actions, and keeps which ones. */
export async function putSlidesBack(
  db: Database,
  row: SlideEdit,
  via: SlidesAccount,
  by: Pick<Settled, "byUserId" | "byAgentId">,
  only?: number[],
) {
  return inTurn(row.presentationId, async () => {
    const { picked } = await writePinned(row.presentationId, async () =>
      // Read again each time: another window may have put it back meanwhile.
      planBack(await editOf(db, row.orgId, row.id), via, only),
    );
    const at = new Date().toISOString();
    const done = picked.map((index): Settled => ({ index, state: "withdrawn", at, ...by }));
    const { googleSlideEdits } = schema;
    await db
      .update(googleSlideEdits)
      .set({ settled: sql`${googleSlideEdits.settled} || ${JSON.stringify(done)}::jsonb` })
      .where(eq(googleSlideEdits.id, row.id));
    return picked.length;
  });
}

/** An agent undoes only where the edit was asked: a private conversation's words never show on another one's card. */
async function ownEdit(ctx: ToolContext, input: Record<string, unknown>): Promise<SlideEdit> {
  const row = await editOf(ctx.db, ctx.orgId, str(input.edit_id).trim());
  const { approvals } = schema;
  const [asked] = row.runId
    ? await ctx.db
        .select({ id: approvals.id })
        .from(approvals)
        .where(
          and(
            eq(approvals.orgId, ctx.orgId),
            eq(approvals.runId, row.runId),
            eq(approvals.channelId, ctx.cardChannelId ?? ctx.channelId),
            sql`${approvals.tool} like '%slides_edit'`,
          ),
        )
        .limit(1)
    : [];
  if (asked) return row;
  throw new NativeError(
    "connector.refused",
    "That edit was made in another conversation: it can only be undone there. Nothing was changed.",
  );
}

async function accountFor(row: SlideEdit, reach: Reach): Promise<SlidesAccount> {
  const via = (await reach()).find((a) => a.connection.id === row.connectionId);
  if (via) return via;
  throw new NativeError(
    "connector.refused",
    `That edit went through the Google account ${row.account ?? "of another connection"}, which this tool can't use. Nothing was changed.`,
  );
}

async function undoPreview(input: Record<string, unknown>, reach: Reach, ctx: ToolContext): Promise<NativePreview> {
  const row = await ownEdit(ctx, input);
  const { via, changes } = await planBack(row, await accountFor(row, reach));
  return { target: targetOf(via, row.presentationId, row.title), changes: changes.map((c) => slidePreview(c, true)) };
}

async function undoTool(input: Record<string, unknown>, reach: Reach, ctx: ToolContext): Promise<ToolOutput> {
  // Where it may be undone was settled when its card was made: here the card itself is what allows it.
  if (!(await cardOf(ctx))) throw new NativeError("connector.refused", "A person applies every undo here.");
  const row = await editOf(ctx.db, ctx.orgId, str(input.edit_id).trim());
  const n = await putSlidesBack(ctx.db, row, await accountFor(row, reach), { byAgentId: ctx.agentId });
  const left = openActions(row).length - n;
  return {
    content: `Put back ${n} change${n === 1 ? "" : "s"} of edit ${row.id} on ${presentationLink(row.presentationId)}.${left > 0 ? ` ${left} of its changes can't go back from here (looks, or something taken out): the presentation's version history in Google has them.` : ""}`,
    data: { presentationId: row.presentationId, editId: row.id, undone: true },
  };
}

const PRESENTATION = {
  type: "string",
  minLength: 1,
  maxLength: 2000,
  description: "The Google Slides link (https://docs.google.com/presentation/d/…) or the presentation's id.",
} as const;

const SPECS: Record<
  SlidesVerb,
  { title: string; description: string; properties: Record<string, unknown>; required: string[] }
> = {
  slides_read: {
    title: "Read Google Slides",
    description:
      "Read a Google Slides presentation to edit it: its revisionId, its layouts, and each slide with its id, its elements' ids, types and places, their texts, and the speaker notes. Read it right before slides_edit, and give slides_edit that revisionId.",
    properties: {
      presentation: PRESENTATION,
      slide: { type: "integer", minimum: 1, description: "Only this slide, 1 the first; none: all." },
    },
    required: ["presentation"],
  },
  slides_edit: {
    title: "Edit Google Slides",
    description:
      'Change slides of a Google Slides presentation with Google\'s own presentations.batchUpdate requests, in order (insertText, deleteText, replaceAllText, createSlide, createShape, createImage, createTable, duplicateObject, deleteObject, updateTextStyle, updateParagraphStyle, updateShapeProperties, updatePageElementTransform, updatePageProperties…). To change a text, delete the old one and insert the new in the same call: {"deleteText": {"objectId": "…", "textRange": {"type": "ALL"}}}, then {"insertText": {"objectId": "…", "insertionIndex": 0, "text": "…"}}; an element with (no text) takes only the insertText. A new slide: createSlide with a layout and placeholderIdMappings, then insertText on the mapped ids. A person sees what changes on each slide on a card and applies it, and can put back each text or added slide later; a deleted slide and changed looks can\'t be put back from here, so say so. If the person let every change to this presentation in for good, they go in at once; one that takes out a slide, an element or a row or column of a table, still waits for them, so keep it in a call of its own. Inserting a picture from a web address is covered by its own per-presentation approval rule. If someone changed the same part meanwhile, nothing is written: read again and propose again.',
    properties: {
      presentation: PRESENTATION,
      revision_id: {
        type: "string",
        minLength: 1,
        maxLength: 500,
        description: "The revisionId slides_read gave just before.",
      },
      requests: {
        type: "array",
        minItems: 1,
        maxItems: MAX_REQUESTS,
        items: { type: "object" },
        description: "Google Slides API requests, each an object with one request kind and its body.",
      },
    },
    required: ["presentation", "revision_id", "requests"],
  },
  slides_undo: {
    title: "Undo Google Slides edit",
    description:
      "Undo an edit slides_edit made (its edit id): its texts go back and what it added goes out, while they stand as it left them. A person sees it on a card first.",
    properties: {
      edit_id: { type: "string", minLength: 1, maxLength: 64, description: "The edit id slides_edit gave." },
    },
    required: ["edit_id"],
  },
};
const VERBS = Object.keys(SPECS) as SlidesVerb[];

const slidesInputSchema = (verb: SlidesVerb): JsonSchema => {
  const spec = SPECS[verb];
  return {
    type: "object",
    properties: spec.properties,
    required: spec.required,
    additionalProperties: false,
  };
};

const SLIDES_INPUT_SCHEMAS: Record<SlidesVerb, JsonSchema> = {
  slides_read: slidesInputSchema("slides_read"),
  slides_edit: slidesInputSchema("slides_edit"),
  slides_undo: slidesInputSchema("slides_undo"),
};

const toolName = (c: ConnectorConnection, verb: SlidesVerb) => exposedToolName(toolPrefixOfConnection(c), verb);
const scopeOf = (c: ConnectorConnection, verb: SlidesVerb) =>
  customScope(c.id, verb === "slides_read" ? "read" : "write");

/** The tools of every Google Slides connection through Composio a run may use. An edit and an undo always show a card; an edit's
 *  waits for a person unless one approved that presentation for good (`presentationRuleTarget`). */
export function createComposioSlidesToolSource(deps: { composio?: ComposioConnectors | null }): ToolSource {
  const teamTools = new WeakMap<ConnectorConnection, ToolDefinition[]>();
  return {
    name: "composio-google-slides",
    async tools(ctx) {
      const { composio } = deps;
      if (!composio) return [];
      const all = (await activeConnections(ctx.db, ctx.orgId)).filter(isComposioSlides);
      if (all.length === 0) return [];
      const run = await usableConnections(ctx, all);
      return run.connections.flatMap((c) => {
        if (!c.ownerUserId) {
          let cached = teamTools.get(c);
          if (!cached) {
            cached = VERBS.map((verb) => definition(composio.client, c, verb));
            teamTools.set(c, cached);
          }
          return cached;
        }
        return VERBS.flatMap((verb) => {
          const held = personalTool(definition(composio.client, c, verb), c, run, verb === "slides_read");
          return held ? [held] : [];
        });
      });
    },
  };
}

/** Its own account first, then the others of the same holder whose same tool the agent may use, as grants stand now. */
async function accountsOf(client: ComposioClient, own: ConnectorConnection, verb: SlidesVerb, ctx: ToolContext) {
  const all = (await activeConnections(ctx.db, ctx.orgId)).filter(isComposioSlides);
  const { connections } = await usableConnections(ctx, all);
  const keys = ctx.agentId ? await grantedScopeKeys(ctx.db, ctx.orgId, ctx.agentId) : new Set<string>();
  const others = connections.filter(
    (c) =>
      c.id !== own.id &&
      c.ownerUserId === own.ownerUserId &&
      isAllowed(toolAccess(keys, { name: toolName(c, verb), scope: scopeOf(c, verb), connectionId: c.id })),
  );
  return [own, ...others].map((c) => slidesAccount(client, c, ctx.db));
}

function definition(client: ComposioClient, connection: ConnectorConnection, verb: SlidesVerb): ToolDefinition {
  const spec = SPECS[verb];
  const named = auditLabel(connection);
  const reads = verb === "slides_read";
  const reach =
    (ctx: ToolContext): Reach =>
    () =>
      accountsOf(client, connection, verb, ctx);
  const account = connection.accountLabel ? ` ${connection.accountLabel}` : "";
  return {
    name: toolName(connection, verb),
    description: `[${named}${account}] ${spec.description}`,
    inputSchema: SLIDES_INPUT_SCHEMAS[verb],
    scope: scopeOf(connection, verb),
    connectionId: connection.id,
    connector: { key: connectorKeyOf({ toolkit: TOOLKIT }), via: "composio", tool: verb },
    connectorLabel: named,
    service: composioServiceOf(connection.serverUrl)?.preset.id,
    serviceIcon: connection.icon ?? undefined,
    toolPrefix: toolPrefixOfConnection(connection),
    sensitive: !reads,
    ...(verb === "slides_edit" ? { rememberAs: verb, rememberTarget: presentationRuleTarget } : {}),
    ...(reads
      ? { external: true as const, ahead: true as const }
      : {
          preview: (input: Record<string, unknown>, ctx: ToolContext) =>
            previewed(() =>
              verb === "slides_edit" ? editPreview(input, reach(ctx)) : undoPreview(input, reach(ctx), ctx),
            ),
        }),
    describe: (input) => ({
      title: `${spec.title} ${String(input.presentation ?? input.edit_id ?? "?")}`,
      detail: Object.entries(input)
        .map(([k, v]) => `${k}=${typeof v === "object" ? JSON.stringify(v) : String(v)}`)
        .join(" · "),
    }),
    execute: async (input, ctx) => {
      try {
        const out = reads
          ? await readTool(input, reach(ctx))
          : verb === "slides_edit"
            ? await editTool(input, reach(ctx), ctx)
            : await undoTool(input, reach(ctx), ctx);
        return { ...out, data: { connector: TOOLKIT, tool: verb, ...out.data } };
      } catch (error) {
        return failureOf(error);
      }
    },
  };
}
