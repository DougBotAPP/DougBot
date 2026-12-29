import {
  type ComposioAccount,
  ComposioActionError,
  type ComposioClient,
  ComposioKeyError,
  ComposioLimitError,
  MailError,
} from "@dougbot/adapters";
import { and, type Database, desc, eq, inArray, isNull, schema } from "@dougbot/db";
import { type ArtifactDeps, createFileArtifact, fileBytesOf } from "../artifacts";
import { canTalkTo, speakerOf } from "../audience";
import { caches, cachesEnabled } from "../cache";
import { connectorKeyOf } from "../connector-usage";
import { composioUserId } from "../mail/accounts";
import type { ResolveHost } from "../net-guard";
import { can, requirePermission } from "../organizations";
import { isRightHand, RIGHT_HAND_GRANTS } from "../right-hand";
import { replyThreadOf } from "../runs";
import { ALL_TOOLS, grantedScopeKeys, grantKey, isAllowed, toolAccess } from "../tools/scopes";
import type { ToolContext, ToolDefinition, ToolOutput, ToolPreview, ToolSource } from "../tools/types";
import { connectorScope } from "./catalog";
import { type ComposioConnectors, composioFailure, composioServiceOf } from "./composio";
import { activeConnections, type ConnectorConnection, markToReconnect, toolPrefixOfConnection } from "./connections";
import { customScope } from "./custom";
import type { ViewDeps } from "./google-doc-shared";
import { composioImageLink, docsPictures } from "./google-docs-image";
import { composioAnswerFile, exposedToolName } from "./mcp";
import {
  DOCS_SPECS,
  type DocsAccount,
  type DocsBatchAnswer,
  DocsNoAccess,
  type DocsPictures,
  type DocsReach,
  DocsRevisionMoved,
  type DocsTransport,
  DocsUnclearRefusal,
  type DocsVerb,
  docsOps,
  documentRuleTarget,
  revisionMoved,
  UNKNOWN_WRITE,
} from "./native/google/docs";
import type { RawDocument } from "./native/google/docs-plan";
import { googleErrorOf, googleNoAccess, RATE_LIMIT_REASONS, SCOPE_REASONS } from "./native/google/oauth";
import type { MediaLinks } from "./native/media";
import { signInCoversTool } from "./native/oauth-scopes";
import { NativeError, type NativePreview } from "./native/types";
import { auditLabel, personalTool, usableConnections } from "./personal";

/**
 * Google Docs by excerpt on the connections made through Composio (docs/adr/doug-0233-google-docs-edits.md), the
 * one-click way: the same `docs_read`, `docs_view`, `docs_edit` and `docs_undo` as the native connection's, with Google
 * reached through three of Composio's own Docs actions as the connection's connected account (`composioDocsTransport`): the
 * read with indexes and revision, the `batchUpdate` pinned to that revision and the export as PDF. DougBot's connector relay already runs
 * any Google Docs action, so nothing here needs the relay changed.
 *
 * Which account opens a document: a workspace may connect Google Docs with several Google accounts. A call tries the
 * account that opened that document before, then its own connection's, then the others it may use with the same
 * holder (the team's, or one person's: the same approvers), and remembers the first that opens it.
 */

const TOOLKIT = "googledocs";
const VERBS: readonly DocsVerb[] = ["docs_read", "docs_view", "docs_edit", "docs_undo"];
const READS: ReadonlySet<DocsVerb> = new Set(["docs_read", "docs_view"]);
const TITLES: Record<DocsVerb, string> = {
  docs_read: "Read Google Doc",
  docs_view: "See Google Doc pages",
  docs_edit: "Edit Google Doc",
  docs_undo: "Undo Google Doc edit",
};
const ACCOUNT_NOTE =
  "With several Google Docs accounts connected, the account that opens the document is used (tried in turn).";

/** A live Google Docs connection through Composio. */
export const isComposioDocs = (c: ConnectorConnection) =>
  composioServiceOf(c.serverUrl)?.way.toolkit === TOOLKIT && !!c.composioAccountId && c.status !== "needs_reconnect";

/** The account as the agent and people read it. */
const nameOf = (c: ConnectorConnection) => c.accountLabel ?? auditLabel(c);

/** The connection's own tool prefix, as its Composio actions are named (`createConnectorToolSource`). */
const prefixOf = (c: ConnectorConnection) => toolPrefixOfConnection(c);

const scopeOf = (c: ConnectorConnection, verb: DocsVerb) => customScope(c.id, READS.has(verb) ? "read" : "write");

// ── Which account opened which document ──────────────────────────────────────

/**
 * The connection that last opened a document, per workspace, in this process: a wrong or lost entry costs one read
 * more, never a wrong write (each account is tried by reading). After a restart the account of the document's last
 * edit (`google_doc_edits`) is tried first.
 */
const opened = new Map<string, string>();
const OPENED_MAX = 5000;

function remember(orgId: string, documentId: string, connectionId: string) {
  const key = `${orgId}:${documentId}`;
  opened.delete(key);
  opened.set(key, connectionId);
  if (opened.size > OPENED_MAX) {
    const oldest = opened.keys().next().value;
    if (oldest !== undefined) opened.delete(oldest);
  }
}

/** Tests: forget the choices. */
export function forgetDocsAccounts() {
  opened.clear();
}

async function rememberedFor(db: Database, orgId: string, documentId: string): Promise<string | null> {
  const known = opened.get(`${orgId}:${documentId}`);
  if (known) return known;
  const [last] = await db
    .select({ connectionId: schema.googleDocEdits.connectionId })
    .from(schema.googleDocEdits)
    .where(and(eq(schema.googleDocEdits.orgId, orgId), eq(schema.googleDocEdits.documentId, documentId)))
    .orderBy(desc(schema.googleDocEdits.createdAt))
    .limit(1);
  return last?.connectionId ?? null;
}

// ── The Docs API through Composio's own Docs actions ──────────────────────────

/** The actions this uses: a read with the indexes and revision, a `batchUpdate` pinned to it, and the export as PDF. */
export const DOCS_READ_ACTION = "GOOGLEDOCS_GET_DOCUMENT_BY_ID";
export const DOCS_BATCH_ACTION = "GOOGLEDOCS_UPDATE_DOCUMENT_BATCH";
export const DOCS_PDF_ACTION = "GOOGLEDOCS_EXPORT_DOCUMENT_AS_PDF";

/** Google's HTTP status inside a Composio action's error text (`400 Client Error`, `"code": 404`, `HTTP 403`). */
function statusOf(text: string): number | null {
  const m =
    /"code"\s*:\s*(4\d\d|5\d\d)\b/.exec(text) ??
    /\b(4\d\d|5\d\d)\s+(?:Client|Server)\s+Error/i.exec(text) ??
    /\b(?:HTTP|status(?:\s+code)?)[\s:=]*(4\d\d|5\d\d)\b/i.exec(text) ??
    /\b(4\d\d|5\d\d)\b/.exec(text);
  return m ? Number(m[1]) : null;
}

/** Google's JSON error inside a Composio action's error text, when it carries one. */
function googleBodyOf(text: string): string {
  const at = text.indexOf("{");
  if (at < 0) return text;
  const tail = text.slice(at);
  for (let end = tail.lastIndexOf("}"); end > 0; end = tail.lastIndexOf("}", end - 1)) {
    try {
      JSON.parse(tail.slice(0, end + 1));
      return tail.slice(0, end + 1);
    } catch {
      // keep looking for the end of the object
    }
  }
  return text;
}

/** A refusal's words without the link that opens a picture for ten minutes: they go to the agent and stay kept. */
const withoutPictureLink = (text: string) =>
  text.replace(/https?:\/\/[^\s"'\\]*\/api\/connector-media\/[^\s"'\\]*/g, "the picture's link");

/** Google's refusal, read from what the action said, as the error the tools read; never an instruction to change Google Cloud. */
function docsRefusal(text: string, writes: boolean, account: string, app: string): NativeError {
  const status = statusOf(text) ?? (/not\s+found/i.test(text) ? 404 : /permission|forbidden/i.test(text) ? 403 : 400);
  const { reasons, said: parsed } = googleErrorOf(googleBodyOf(text), status);
  const said = withoutPictureLink(parsed || text);
  if (writes && (revisionMoved(status, said) || /required\s*revision|requiredRevisionId|revision/i.test(said))) {
    return new DocsRevisionMoved();
  }
  if (status === 401 || reasons.includes("UNAUTHENTICATED")) {
    return new NativeError(
      "connector.needs_reconnect",
      `Google refused the sign-in of the ${app} account ${account} (it expired or was revoked): someone who manages connectors reconnects it in Settings › Connected apps.`,
    );
  }
  if (status === 429 || (status === 403 && reasons.some((r) => RATE_LIMIT_REASONS.has(r)))) {
    const at = new Date(Date.now() + 60_000);
    return new NativeError(
      "connector.rate_limited",
      `Google is limiting requests right now. Try again in a minute. Nothing was ${writes ? "changed" : "read"}.`,
      at,
    );
  }
  if (status === 403 && reasons.some((r) => SCOPE_REASONS.has(r))) {
    return new NativeError(
      "connector.refused",
      `The ${app} account ${account} wasn't given the permission this needs: reconnect it in Settings › Connected apps and allow everything Google asks. Nothing was changed.`,
    );
  }
  if (googleNoAccess(status, reasons, said)) return new DocsNoAccess(status);
  if (status >= 500) return new NativeError("connector.failed", "Google is busy right now. Try again in a minute.");
  const refused = `Google refused it: "${said.slice(0, 300)}"`;
  // Composio may pass on a moved revision as a bare 400: the write reads the document again to tell.
  return writes && status === 400 ? new DocsUnclearRefusal(refused) : new NativeError("connector.refused", refused);
}

/** A Composio failure as the tools' error; an account that stopped working is marked. `app`: Google's app, as people say it. */
export async function composioRefusal(
  db: Database,
  connection: ConnectorConnection,
  error: unknown,
  writes: boolean,
  app = "Google Docs",
) {
  // The action ran and Google said no: read Google's answer from it.
  if (error instanceof ComposioActionError && !error.retryable) {
    return docsRefusal(error.message, writes, nameOf(connection), app);
  }
  if (writes && error instanceof MailError && error.retryable) {
    return new NativeError("connector.unknown_result", UNKNOWN_WRITE);
  }
  const failure = await composioFailure({ db }, connection, error);
  const failed = { ...failure, content: withoutPictureLink(failure.content) };
  const code = failed.data.code;
  if (code === "connector.needs_reconnect") return new NativeError("connector.needs_reconnect", failed.content);
  if (error instanceof ComposioLimitError) return new NativeError("connector.capped", failed.content);
  if (code === "composio.busy") return new NativeError("connector.failed", failed.content);
  return new NativeError(error instanceof ComposioKeyError ? "connector.failed" : "connector.refused", failed.content);
}

/** The document in an action's `data`: as it comes, or wrapped (`{ document }`, `{ data }`). */
function documentOf(data: unknown): RawDocument | null {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const o = data as Record<string, unknown>;
  if (typeof o.revisionId === "string" || Array.isArray(o.tabs) || (o.body && typeof o.body === "object")) {
    return o as RawDocument;
  }
  for (const key of ["document", "data", "response_data"]) {
    const inner = documentOf(o[key]);
    if (inner) return inner;
  }
  return null;
}

/** A `batchUpdate`'s answer in an action's `data`: as it comes, or wrapped. */
function batchAnswerOf(data: unknown): DocsBatchAnswer | null {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const o = data as Record<string, unknown>;
  if (o.writeControl || Array.isArray(o.replies) || typeof o.documentId === "string") {
    return o as DocsBatchAnswer;
  }
  for (const key of ["data", "response_data", "result"]) {
    const inner = batchAnswerOf(o[key]);
    if (inner) return inner;
  }
  return null;
}

/**
 * The Docs API as one connected account, through Composio's own Docs actions, which DougBot's connector relay
 * already runs for any installation: `GOOGLEDOCS_GET_DOCUMENT_BY_ID` (tabs, indexes and revision) and
 * `GOOGLEDOCS_UPDATE_DOCUMENT_BATCH` with `write_control.requiredRevisionId`, so a write never lands on a newer version.
 */
export function composioDocsTransport(
  client: ComposioClient,
  account: ComposioAccount,
  connection: ConnectorConnection,
  db: Database,
  resolveHost?: ResolveHost,
): DocsTransport {
  const version = composioServiceOf(connection.serverUrl)?.way.version;
  async function run(slug: string, args: Record<string, unknown>, writes: boolean): Promise<unknown> {
    try {
      return await client.executeTool(slug, account, args, version);
    } catch (error) {
      const refused = await composioRefusal(db, connection, error, writes);
      if (refused.code === "connector.needs_reconnect") await markToReconnect(db, connection, refused.message);
      throw refused;
    }
  }
  return {
    async get(documentId) {
      const data = await run(DOCS_READ_ACTION, { id: documentId, includeTabsContent: true }, false);
      const doc = documentOf(data);
      if (!doc) throw new NativeError("connector.failed", "Composio gave back the document in a form we can't read.");
      return doc;
    },
    async batchUpdate(documentId, body) {
      const data = await run(
        DOCS_BATCH_ACTION,
        { document_id: documentId, requests: body.requests, write_control: body.writeControl },
        true,
      );
      const answer = batchAnswerOf(data);
      if (!answer) throw new NativeError("connector.unknown_result", UNKNOWN_WRITE);
      return answer;
    },
    async pdf(documentId) {
      const data = await run(DOCS_PDF_ACTION, { file_id: documentId }, false);
      const files = { client, ...(resolveHost ? { resolveHost } : {}) };
      let why = "no file in the answer";
      const file = await composioAnswerFile(files, data).catch(() => {
        why = "download failed";
        return null;
      });
      if (file && isPdf(file)) return file;
      // An answer that names its PDF in another way: a link under a key of its own, or the bytes themselves.
      const alternate = await pdfOtherwise(files, data);
      if (alternate) return alternate;
      console.warn(`[google-docs] docs_view: no PDF for a document (${file ? "not a PDF" : why})`);
      throw new NativeError(
        "connector.failed",
        "The document's PDF couldn't be downloaded. Read it with docs_read instead.",
      );
    },
  };
}

const PDF_MAGIC = [0x25, 0x50, 0x44, 0x46]; // %PDF
const isPdf = (bytes: Uint8Array) => PDF_MAGIC.every((b, i) => bytes[i] === b);
const LINK_KEYS =
  /^(url|link|download_?url|downloadUrl|file_?url|fileUrl|signed_?url|signedUrl|s3_?url|s3Url|web_?content_?link|webContentLink)$/i;
const BYTES_KEYS = /^(data|content|bytes|pdf|file_?content|fileContent|base64)$/i;

/**
 * A PDF an answer gives in a way `composioAnswerFile` doesn't read: a public https link under a key that says so,
 * fetched through the same guard, or base64 bytes that are a PDF. Null when there is none.
 */
async function pdfOtherwise(
  files: Parameters<typeof composioAnswerFile>[0],
  data: unknown,
  depth = 0,
): Promise<Uint8Array | null> {
  if (depth > 6 || !data || typeof data !== "object") return null;
  for (const [key, value] of Object.entries(data as Record<string, unknown>)) {
    if (typeof value === "string" && LINK_KEYS.test(key) && /^https:\/\//i.test(value)) {
      const got = await composioAnswerFile(files, { s3url: value }).catch(() => null);
      if (got && isPdf(got)) return got;
    }
    if (typeof value === "string" && BYTES_KEYS.test(key) && value.length >= 8 && !/^https?:/i.test(value)) {
      const bytes = new Uint8Array(Buffer.from(value, "base64"));
      if (isPdf(bytes)) return bytes;
    }
    const inner = await pdfOtherwise(files, value, depth + 1);
    if (inner) return inner;
  }
  return null;
}

// ── The tools ────────────────────────────────────────────────────────────────

export interface ComposioDocsDeps {
  composio?: ComposioConnectors | null;
  /** Tests: how a download's host is looked up. */
  resolveHost?: ResolveHost;
  /** The Drive an edit's pictures come from; none: it puts in no picture. */
  artifacts?: ArtifactDeps;
  /** This server's own links for them (`connectorMediaLinks`). */
  media?: MediaLinks;
}

/**
 * The tools of every Google Docs connection through Composio a run may use: `<prefix>_docs_read`, `_docs_view`,
 * `_docs_edit` and `_docs_undo`, held as that connection's tools are (its scope, grants and personal holder). An edit and an undo always
 * show their text before and after on a card (`preview`), whatever the agent's approvals level; an edit in a document
 * someone let in for good ("Aprovar sempre neste documento") shows it already approved.
 */
export function createComposioDocsToolSource(deps: ComposioDocsDeps): ToolSource {
  return {
    name: "composio-google-docs",
    async tools(ctx) {
      const composio = deps.composio;
      if (!composio) return [];
      const all = (await activeConnections(ctx.db, ctx.orgId)).filter(isComposioDocs);
      if (all.length === 0) return [];
      const run = await usableConnections(ctx, all);
      return run.connections.flatMap((connection) =>
        VERBS.flatMap((verb) => {
          const held = personalTool(
            definition(composio.client, connection, verb, deps),
            connection,
            run,
            READS.has(verb),
          );
          return held ? [held] : [];
        }),
      );
    },
  };
}

function definition(
  client: ComposioClient,
  connection: ConnectorConnection,
  verb: DocsVerb,
  deps: ComposioDocsDeps,
): ToolDefinition {
  const { resolveHost } = deps;
  const spec = DOCS_SPECS[verb];
  const named = auditLabel(connection);
  const reads = READS.has(verb);
  const prefix = prefixOf(connection);
  const ways = (ctx: ToolContext) => reachOf(client, connection, verb, ctx, resolveHost);
  const runOf = (ctx: ToolContext) => ({ db: ctx.db, ctx, ...picturesOf(client, deps, ctx) });
  const account = connection.accountLabel ? ` ${connection.accountLabel}` : "";
  return {
    name: exposedToolName(prefix, verb),
    description: `[${named}${account}] ${spec.description} ${ACCOUNT_NOTE}`,
    inputSchema: {
      type: "object",
      properties: spec.input.properties,
      ...(spec.input.required ? { required: spec.input.required } : {}),
      additionalProperties: false,
    },
    scope: scopeOf(connection, verb),
    connectionId: connection.id,
    connector: { key: connectorKeyOf({ toolkit: TOOLKIT }), via: "composio", tool: verb },
    connectorLabel: named,
    service: composioServiceOf(connection.serverUrl)?.preset.id,
    serviceIcon: connection.icon ?? undefined,
    toolPrefix: prefix,
    sensitive: !reads,
    // "Aprovar sempre neste documento": this agent's edits of that one document. An undo always asks.
    ...(verb === "docs_edit" ? { rememberAs: verb, rememberTarget: documentRuleTarget } : {}),
    // A read is outside text and may be approved ahead; an edit or an undo shows what it changes, read when it runs.
    ...(reads
      ? { external: true as const, ahead: true as const }
      : {
          preview: (input: Record<string, unknown>, ctx: ToolContext): Promise<ToolPreview> =>
            previewed(async () =>
              verb === "docs_edit"
                ? docsOps.editPreview(input, await ways(ctx), runOf(ctx))
                : docsOps.undoPreview(input, await ways(ctx), runOf(ctx)),
            ),
        }),
    describe: (input) => ({
      title: `${TITLES[verb]} ${String(input.document ?? input.edit_id ?? "?")}`,
      detail: Object.entries(input)
        .map(([k, v]) => `${k}=${typeof v === "object" ? JSON.stringify(v) : String(v)}`)
        .join(" · "),
    }),
    execute: async (input, ctx) => {
      try {
        const reach = await ways(ctx);
        const out =
          verb === "docs_read"
            ? await docsOps.read(input, reach)
            : verb === "docs_view"
              ? await docsOps.view(input, reach)
              : verb === "docs_edit"
                ? await docsOps.edit(input, reach, runOf(ctx))
                : await docsOps.undo(input, reach, runOf(ctx));
        return { ...out, data: { connector: TOOLKIT, tool: verb, ...out.data } };
      } catch (error) {
        return failureOf(error);
      }
    },
  };
}

/**
 * The Drive pictures a call may put in: by this server's link, else, when the internet doesn't reach it, by the one
 * Composio makes as the account that writes, which leaves a document in its Google Drive (`composioImageLink`).
 */
function picturesOf(client: ComposioClient, deps: ComposioDocsDeps, ctx: ToolContext): { pictures?: DocsPictures } {
  const { artifacts, media } = deps;
  if (!artifacts) return {};
  const actor = {
    type: "agent" as const,
    agentId: ctx.agentId,
    channelId: ctx.channelId,
    threadId: replyThreadOf(ctx),
    runId: ctx.runId,
  };
  return {
    pictures: docsPictures({
      file: (id, version) => fileBytesOf({ ...artifacts, db: ctx.db }, actor, ctx.orgId, id, version),
      save: async ({ name, bytes, contentType, source }) =>
        (
          await createFileArtifact({ ...artifacts, db: ctx.db }, actor, ctx.orgId, {
            title: name,
            name,
            bytes,
            contentType,
            note: `Downloaded from ${source}`,
            byProduct: true,
          })
        ).id,
      own: async (id, options) => (media ? media(ctx.orgId, id, options) : null),
      async fallback(file, connectionId) {
        const c = (await activeConnections(ctx.db, ctx.orgId)).find((one) => one.id === connectionId);
        if (!c)
          throw new NativeError("connector.refused", "This account isn't connected any more. Nothing was changed.");
        // The document it leaves is named in the language of who connected the account: it is in their Drive.
        const [holder] = c.createdByUserId
          ? await ctx.db
              .select({ locale: schema.users.locale })
              .from(schema.users)
              .where(eq(schema.users.id, c.createdByUserId))
          : [];
        const version = composioServiceOf(c.serverUrl)?.way.version;
        try {
          return await composioImageLink(client, composioAccountOf(c), file, {
            ...(version ? { version } : {}),
            locale: holder?.locale ?? null,
          });
        } catch (error) {
          if (error instanceof NativeError) throw error;
          // It made at most a helper document, never a change to the person's: nothing here is unknown.
          throw await composioRefusal(ctx.db, c, error, false);
        }
      },
    }),
  };
}

/** A card's preview, or the refusal the call itself would get, before any card. */
export async function previewed(made: () => Promise<NativePreview>): Promise<ToolPreview> {
  try {
    return { ok: true, preview: await made() };
  } catch (error) {
    const failed = failureOf(error);
    return { ok: false, message: failed.content, data: failed.data ?? {} };
  }
}

export function failureOf(error: unknown): ToolOutput {
  if (!(error instanceof NativeError)) {
    return { content: `Failed: ${error instanceof Error ? error.message : String(error)}`, isError: true };
  }
  return {
    content: error.message,
    isError: true,
    data: { code: error.code, ...(error.retryAt ? { retryAt: error.retryAt.toISOString() } : {}) },
  };
}

const composioAccountOf = (c: ConnectorConnection): ComposioAccount => ({
  connectedAccountId: c.composioAccountId ?? "",
  userId: composioUserId(c.composioUserOrgId ?? c.orgId, c.ownerUserId),
  toolkit: TOOLKIT,
});

/** A connection's account and its way to the Docs API. */
function accountOf(
  client: ComposioClient,
  c: ConnectorConnection,
  db: Database,
  resolveHost?: ResolveHost,
): DocsAccount {
  return {
    connectionId: c.id,
    name: nameOf(c),
    label: c.accountLabel,
    transport: composioDocsTransport(client, composioAccountOf(c), c, db, resolveHost),
  };
}

/** Whether an agent holding these grants may use a connection's tool. */
export function mayUseDocTool(keys: Set<string>, c: ConnectorConnection, verb: DocsVerb) {
  if (c.ownerUserId && keys.has(grantKey(null, ALL_TOOLS))) {
    keys = new Set(keys);
    keys.delete(grantKey(null, ALL_TOOLS));
  }
  if (c.connector === "google-workspace") {
    const scope = connectorScope(c.connector, READS.has(verb) ? "drive.read" : "drive.write");
    return isAllowed(
      toolAccess(keys, { name: exposedToolName(prefixOf(c).replace(/-/g, "_"), verb), scope, connectionId: c.id }),
    );
  }
  return isAllowed(
    toolAccess(keys, { name: exposedToolName(prefixOf(c), verb), scope: scopeOf(c, verb), connectionId: c.id }),
  );
}

/**
 * The connections a call may reach a document with: its own, then the run's other Google Docs connections through
 * Composio with the same holder whose same tool the agent may use. Read when the call runs, so a grant taken off
 * since the tools were listed counts.
 */
async function candidatesOf(own: ConnectorConnection, verb: DocsVerb, ctx: ToolContext) {
  const all = (await activeConnections(ctx.db, ctx.orgId)).filter(isComposioDocs);
  const run = await usableConnections(ctx, all);
  const keys = ctx.agentId ? await grantedScopeKeys(ctx.db, ctx.orgId, ctx.agentId) : new Set<string>();
  const same = run.connections.filter(
    (c) => c.id !== own.id && c.ownerUserId === own.ownerUserId && mayUseDocTool(keys, c, verb),
  );
  const elsewhere = run.connections.filter((c) => c.ownerUserId !== own.ownerUserId);
  return { tried: [own, ...same], elsewhere };
}

/** Which account opens a document, for one call of one connection's tool. */
async function reachOf(
  client: ComposioClient,
  own: ConnectorConnection,
  verb: DocsVerb,
  ctx: ToolContext,
  resolveHost?: ResolveHost,
): Promise<DocsReach> {
  const { tried, elsewhere } = await candidatesOf(own, verb, ctx);
  return {
    async open(documentId) {
      const before = await rememberedFor(ctx.db, ctx.orgId, documentId);
      const order = [...tried].sort((a, b) => Number(b.id === before) - Number(a.id === before));
      const missed: string[] = [];
      const broken: string[] = [];
      for (const c of order) {
        const via = accountOf(client, c, ctx.db, resolveHost);
        try {
          const raw = await via.transport.get(documentId);
          remember(ctx.orgId, documentId, c.id);
          return { via, raw };
        } catch (error) {
          if (error instanceof DocsNoAccess) missed.push(via.name);
          else if (error instanceof NativeError && error.code === "connector.needs_reconnect") broken.push(via.name);
          else throw error;
        }
      }
      throw nowhere(missed, broken, elsewhere);
    },
    async account(connectionId, name) {
      const c = tried.find((t) => t.id === connectionId);
      if (!c) {
        throw new NativeError(
          "connector.refused",
          `That edit went through the Google account ${name ?? "of another connection"}, which this tool can't use: undo it with that account's docs_undo. Nothing was changed.`,
        );
      }
      return accountOf(client, c, ctx.db, resolveHost);
    },
  };
}

/** No account this call may use opened the document: which ones tried, and where else it may be. */
function nowhere(missed: string[], broken: string[], elsewhere: ConnectorConnection[]): NativeError {
  const tried = missed.length > 0 ? `Google didn't open it with ${missed.join(", ")}` : "No account could try it";
  const stopped =
    broken.length > 0
      ? ` ${broken.join(", ")} stopped working and must be reconnected (Settings › Connected apps).`
      : "";
  const other =
    elsewhere.length > 0
      ? ` It may be in ${elsewhere
          .map((c) => `${nameOf(c)} (its tools start with ${prefixOf(c)}_, e.g. ${prefixOf(c)}_docs_read)`)
          .join(" or ")}.`
      : "";
  return new NativeError(
    "connector.refused",
    `This document isn't in any connected Google Docs account: ${tried}.${stopped}${other} Connect the Google account that has it (Settings › Connected apps › Google Docs) or ask the document's owner to share it with one of these. Nothing was changed.`,
  );
}

/**
 * The account a person's view of a document reads it with (the panel beside the conversation,
 * `connectors/google-doc-view.ts`): the connection given first, then the workspace's other Composio Google Docs
 * connections with the same holder, the first that opens it. No run: who may see it is the caller's to check.
 */
export async function personDocsReach(
  client: ComposioClient,
  db: Database,
  orgId: string,
  first: string | null,
): Promise<DocsReach | null> {
  const all = (await activeConnections(db, orgId)).filter(isComposioDocs);
  const own = all.find((c) => c.id === first) ?? null;
  if (!own) return null;
  const same = all.filter((c) => c.id !== own.id && c.ownerUserId === own.ownerUserId);
  return docsReachOver(client, db, orgId, [own, ...same]);
}

const SCOPE_BATCH_CHUNK = 1000;

async function grantedScopeKeysForAgents(
  db: Database,
  orgId: string,
  agents: readonly { id: string; builtin: string | null }[],
): Promise<Map<string, Set<string>>> {
  const byAgent = new Map<string, Set<string>>();
  const missing: { id: string; builtin: string | null }[] = [];
  const useCache = cachesEnabled();
  for (const agent of agents) {
    if (useCache) {
      const cached = caches.scopes.get(`${orgId}:${agent.id}`) as Set<string> | undefined;
      if (cached) {
        byAgent.set(agent.id, cached);
        continue;
      }
    }
    missing.push(agent);
  }
  if (missing.length === 0) return byAgent;

  for (const agent of missing) {
    const keys = new Set<string>();
    if (isRightHand(agent)) {
      for (const scope of RIGHT_HAND_GRANTS) keys.add(grantKey(null, scope));
    }
    byAgent.set(agent.id, keys);
  }

  for (let i = 0; i < missing.length; i += SCOPE_BATCH_CHUNK) {
    const chunkIds = missing.slice(i, i + SCOPE_BATCH_CHUNK).map((a) => a.id);
    const rows = await db
      .select({
        agentId: schema.agentScopes.agentId,
        connectionId: schema.agentScopes.connectionId,
        scope: schema.agentScopes.scope,
      })
      .from(schema.agentScopes)
      .where(and(eq(schema.agentScopes.orgId, orgId), inArray(schema.agentScopes.agentId, chunkIds)));
    for (const row of rows) {
      byAgent.get(row.agentId)?.add(grantKey(row.connectionId, row.scope));
    }
  }

  if (useCache) {
    for (const agent of missing) {
      const keys = byAgent.get(agent.id);
      if (keys) caches.scopes.set(`${orgId}:${agent.id}`, keys);
    }
  }
  return byAgent;
}

/**
 * The Google Docs accounts a person may read a document with from its link: their own, and a team one that they manage
 * or that an agent they talk to reads with (`docs_read` never asks, so asking that agent shows them the same text).
 */
export async function personDocsConnections(
  db: Database,
  actorId: string,
  orgId: string,
  available: Pick<ViewDeps, "native" | "composio">,
): Promise<ConnectorConnection[]> {
  const membership = await requirePermission(db, actorId, orgId, "read");
  const all = (await activeConnections(db, orgId)).filter((c) =>
    c.connector === "google-workspace"
      ? available.native && c.status !== "needs_reconnect" && signInCoversTool(c, "docs_read")
      : available.composio && isComposioDocs(c),
  );
  const own = all.filter((c) => c.ownerUserId === actorId);
  const team = all.filter((c) => !c.ownerUserId);
  if (team.length === 0 || can(membership, "manage_connectors")) return [...own, ...team];
  const speaker = speakerOf(membership);
  const agents = await db
    .select({
      id: schema.agents.id,
      ownerUserId: schema.agents.ownerUserId,
      builtin: schema.agents.builtin,
    })
    .from(schema.agents)
    .where(
      and(
        eq(schema.agents.orgId, orgId),
        isNull(schema.agents.archivedAt),
        isNull(schema.agents.deletedAt),
        speaker.talks ? undefined : eq(schema.agents.ownerUserId, actorId),
      ),
    );
  const talkable = agents.filter((agent) => canTalkTo(agent, actorId, speaker));
  if (talkable.length === 0) return own;
  const keysByAgent = await grantedScopeKeysForAgents(db, orgId, talkable);
  const read = new Set<string>();
  for (const agent of talkable) {
    if (read.size === team.length) break;
    const keys = keysByAgent.get(agent.id);
    if (!keys) continue;
    for (const c of team) if (mayUseDocTool(keys, c, "docs_read")) read.add(c.id);
  }
  return [...own, ...team.filter((c) => read.has(c.id))];
}

/** Any of these connections, the one that opened the document before first. */
export function docsReachOver(
  client: ComposioClient,
  db: Database,
  orgId: string,
  order: ConnectorConnection[],
): DocsReach {
  return {
    async open(documentId) {
      const before = await rememberedFor(db, orgId, documentId);
      const sorted = [...order].sort((a, b) => Number(b.id === before) - Number(a.id === before));
      const missed: string[] = [];
      const broken: string[] = [];
      for (const c of sorted) {
        const via = accountOf(client, c, db);
        try {
          const raw = await via.transport.get(documentId);
          remember(orgId, documentId, c.id);
          return { via, raw };
        } catch (error) {
          if (error instanceof DocsNoAccess) missed.push(via.name);
          else if (error instanceof NativeError && error.code === "connector.needs_reconnect") broken.push(via.name);
          else throw error;
        }
      }
      throw nowhere(missed, broken, []);
    },
    async account(connectionId, name) {
      const c = order.find((t) => t.id === connectionId);
      if (!c) {
        throw new NativeError(
          "connector.refused",
          `That edit went through the Google account ${name ?? "of another connection"}, which isn't connected here any more. Nothing was changed.`,
        );
      }
      return accountOf(client, c, db);
    },
  };
}
