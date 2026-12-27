import { type ComposioClient, composioFile, FileTooLargeError } from "@dougbot/adapters";
import { BRAND_NAME } from "@dougbot/i18n/brand";
import { UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport, SseError } from "@modelcontextprotocol/sdk/client/sse.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { FetchLike, Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { ErrorCode } from "@modelcontextprotocol/sdk/types.js";
import type { jsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/types.js";
import { z } from "zod";
import { ARTIFACT_LIMITS, type ArtifactDeps, createFileArtifact, fileReach } from "../artifacts";
import { recordAudit } from "../audit";
import { runAuthorityById } from "../authority";
import { connectorKeyOf } from "../connector-usage";
import { sha256, signJwtHs256 } from "../crypto";
import { driveFileFor } from "../drive-file";
import { cutText } from "../format";
import { type GitHubAppAccess, githubCallAuth, githubListingHeaders } from "../git/github-call";
import { githubItemOfCall, recordGitHubItem } from "../git/github-events";
import { creditedMessage, runCoAuthors, signatureLine, signedBody } from "../git/signature";
import { spreadsheetEditFileId } from "../google-sheet-approval";
import type { Judge } from "../judge";
import { assertPublicHttpsUrl, outboundFetch, type ResolveHost } from "../net-guard";
import { replyThreadOf } from "../runs";
import { maskValues } from "../tool-detail";
import { queryNames } from "../tools/directory";
import { MAX_RESULT_CHARS } from "../tools/gateway";
import {
  PROMPT_LIST_GRACE_MS,
  type ToolContext,
  type ToolDefinition,
  type ToolListing,
  type ToolReload,
  type ToolSource,
} from "../tools/types";
import { CONNECTOR_CATALOG, type ConnectorTool, connectorScope, fillTitle } from "./catalog";
import { sqlArgOf } from "./classify";
import { composioFailure, composioServiceOf } from "./composio";
import { fillFileInputs } from "./composio-files";
import {
  activeConnections,
  type ConnectorConnection,
  type ConnectorDeps,
  connectionHeaders,
  GITHUB_APP_AUTH,
  markToReconnect,
  noteRefusedSignIn,
  refreshConnectionHeaders,
  TokenRefused,
  toolPrefixOfConnection,
} from "./connections";
import {
  COMPOSIO_ANY_ACTION,
  COMPOSIO_EXECUTOR,
  type ConnectionToolRows,
  classifiedTools,
  composioActions,
  connectionToolRows,
  customScope,
  isCustom,
  knownToolNames,
  levelsFromSource,
  removedToolNames,
  syncCustomTools,
  type ToolAccess,
  takeSuggested,
  undecidedTools,
} from "./custom";
import {
  appResourceOf,
  createMcpAppCards,
  isAppResource,
  MCP_APP_CLIENT_CAPABILITIES,
  MCP_APP_SHOWN_NOTE,
  type McpAppResource,
  readAppResource,
  toolUiMeta,
} from "./mcp-apps";
import { DRIVE_LINK_NOTE, takesFileUrl, withFileLinks, withOffsets } from "./mcp-files";
import {
  diagnosed,
  likelyCause,
  type McpFailure,
  McpListTimeout,
  mcpFailure,
  onFreshSession,
  recalls,
  relists,
  toolsChanged,
} from "./mcp-recovery";
import type { MediaLinks } from "./native/media";
import { auditLabel, personalTool, usableConnections } from "./personal";
import { applyToolPins } from "./pins";
import { composioAction, composioToolName, presetForServer } from "./presets";
import type { McpServerInfo } from "./server-icon";
import { toolInputSchema, usableTools } from "./tool-schema";

/** A tool as an MCP server lists it. */
export interface McpTool {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  /** The server's `readOnlyHint` annotation, when it sends one. */
  readOnlyHint?: boolean | null;
  /** The server's `destructiveHint` annotation, when it sends one. */
  destructiveHint?: boolean | null;
  /** The server's own title for the tool, when it sends one. */
  title?: string;
  /** Its view of a result (`_meta.ui.resourceUri`, MCP Apps): a `ui://` resource. */
  uiResourceUri?: string;
  /** For its view alone (`_meta.ui.visibility` without `model`): never offered to a model. */
  appOnly?: true;
}

export interface McpCallResult {
  content: string;
  isError: boolean;
  /** A text file can itself be a JSON array, but is not a table returned by the service. */
  verbatim?: true;
  /** A Composio action's answer as Composio gave it (files and all), for `keepComposioFiles`. */
  data?: unknown;
  /** The answer's `structuredContent`, when it sent one. */
  structured?: unknown;
  /** A view of this answer sent with it: an app's page as an embedded `ui://` resource. Never in `content`. */
  app?: McpAppResource;
  /** The files in the answer (a picture, audio, an embedded resource), for `keepMcpFiles`. */
  files?: { name: string | null; contentType: string | null; base64: string }[];
}

/** An open MCP client session. Only the connector tool source uses it, behind the Tool Gateway. */
export interface McpSession {
  listTools(): Promise<McpTool[]>;
  /** `meta`: what the request carries in `params._meta`, beside the tool's arguments. */
  callTool(name: string, args: Record<string, unknown>, meta?: Record<string, unknown>): Promise<McpCallResult>;
  /** Who the server said it is in `initialize` (name, title, icons); null when it said nothing. */
  serverInfo?(): McpServerInfo | null;
  /** A tool's view read from the server (`resources/read`); null when it can't be shown. Never throws. */
  readUiResource?(uri: string): Promise<McpAppResource | null>;
  /** `text` without the header values the session was opened with. */
  redact?(text: string): string;
  close(): Promise<void>;
}

/**
 * Opens a session to a connection's server (or one not stored yet). Default: streamable HTTP; tests: in-process. A
 * service through Composio is opened by its workspace and Composio account (`withComposio`).
 */
export type McpConnect = (
  connection: Pick<ConnectorConnection, "serverUrl"> &
    Partial<Pick<ConnectorConnection, "orgId" | "composioAccountId" | "composioUserOrgId" | "ownerUserId">>,
  headers: Record<string, string>,
) => Promise<McpSession>;

/**
 * Every tool result passes. The SDK's default compiles each listed tool's `outputSchema` with a new Ajv for every
 * client, so for every listing, on the main thread: a second or more and tens of MB for a server with large schemas.
 * Nothing here checks a result against its schema; it reaches the model as untrusted text either way.
 */
const NO_OUTPUT_VALIDATION: jsonSchemaValidator = {
  getValidator: () => (input) => ({ valid: true, data: input as never, errorMessage: undefined }),
};

/**
 * A page of `tools/list`, each tool read by itself (`listedTool`). The SDK's own result schema refuses the whole page
 * for one tool whose schema it can't take, and with it every other tool of the server.
 */
const TOOLS_PAGE = z.looseObject({ tools: z.array(z.unknown()), nextCursor: z.string().nullish() });

/** One listed tool. Its schema is as the server sent it, whatever it holds: `usableTools` says whether it serves. */
function listedTool(raw: unknown): McpTool {
  const tool = isRecord(raw) ? raw : {};
  const hints = isRecord(tool.annotations) ? tool.annotations : {};
  const hint = (v: unknown) => (typeof v === "boolean" ? v : null);
  const title = [tool.title, hints.title].find((v) => typeof v === "string" && v.trim()) as string | undefined;
  return {
    name: typeof tool.name === "string" ? tool.name : "",
    description: typeof tool.description === "string" ? tool.description : undefined,
    inputSchema: tool.inputSchema as Record<string, unknown>,
    readOnlyHint: hint(hints.readOnlyHint),
    destructiveHint: hint(hints.destructiveHint),
    ...(title ? { title } : {}),
    ...toolUiMeta(tool),
  };
}

/**
 * Wraps an official MCP SDK client over any transport. `mcpApps` (`MCP_APPS`, off unless said) tells the server this
 * client shows its views (docs/adr/doug-0133-mcp-apps-inline-cards.md).
 */
export async function mcpSessionOver(transport: Transport, opts?: { mcpApps?: boolean }): Promise<McpSession> {
  const client = new Client(
    { name: BRAND_NAME, version: "1" },
    {
      jsonSchemaValidator: NO_OUTPUT_VALIDATION,
      ...(opts?.mcpApps === true ? { capabilities: MCP_APP_CLIENT_CAPABILITIES } : {}),
    },
  );
  await client.connect(transport);
  return {
    async listTools() {
      const tools: McpTool[] = [];
      let cursor: string | undefined;
      const seenCursors = new Set<string>();
      for (let page = 0; page < 20; page++) {
        const res = await client.request({ method: "tools/list", params: cursor ? { cursor } : undefined }, TOOLS_PAGE);
        for (const t of res.tools) tools.push(listedTool(t));
        const next = res.nextCursor || undefined;
        if (!next || seenCursors.has(next)) break;
        seenCursors.add(next);
        cursor = next;
      }
      return tools;
    },
    async callTool(name, args, meta) {
      const res = (await client.callTool({ name, arguments: args, ...(meta ? { _meta: meta } : {}) })) as {
        content?: {
          type: string;
          text?: string;
          data?: unknown;
          mimeType?: string;
          uri?: string;
          name?: string;
          resource?: { text?: unknown; blob?: unknown; uri?: string; mimeType?: string };
        }[];
        isError?: boolean;
        structuredContent?: unknown;
      };
      // An app's page is the person's view of the answer, never words the model reads, kept or too large to keep.
      const views = (res.content ?? []).filter((c) => c.type === "resource" && isAppResource(c.resource));
      const app = views.map((c) => appResourceOf(c.resource)).find((found) => found !== null) ?? undefined;
      const files: NonNullable<McpCallResult["files"]> = [];
      let verbatim = false;
      // GitHub's `get_file_contents` sends the file itself as an embedded resource next to a one-line text block.
      const parts = (res.content ?? [])
        .filter((c) => !views.includes(c))
        .flatMap((c) => {
          if (c.type === "text") return c.text ?? "";
          if (c.type === "resource" && typeof c.resource?.text === "string") {
            verbatim = true;
            return c.resource.text;
          }
          if (c.type === "resource_link" && c.uri) return c.name ? `${c.name}: ${c.uri}` : c.uri;
          const base64 = c.type === "resource" ? c.resource?.blob : c.data;
          if (typeof base64 !== "string" || !base64) return `[${c.type}]`;
          files.push({
            name: c.resource?.uri?.split(/[?#]/)[0]?.split("/").pop() || null,
            contentType: (c.type === "resource" ? c.resource?.mimeType : c.mimeType) ?? null,
            base64,
          });
          return [];
        });
      if (parts.length === 0 && res.structuredContent !== undefined) parts.push(JSON.stringify(res.structuredContent));
      if (parts.length === 0 && views.length > 0) parts.push("[interactive view]");
      return {
        content: parts.join("\n"),
        isError: res.isError === true,
        ...(verbatim ? { verbatim: true } : {}),
        ...(res.structuredContent !== undefined ? { structured: res.structuredContent } : {}),
        ...(app ? { app } : {}),
        ...(files.length > 0 ? { files } : {}),
      };
    },
    readUiResource: (uri) => readAppResource(client, uri),
    serverInfo: () => (client.getServerVersion() as McpServerInfo | undefined) ?? null,
    close: () => {
      // DougBot: `client.close()` only stops our side; a stateful server keeps the session (and whatever it holds for
      // it, like a bridge's process or SSH connection) until it times out, or forever. End it on the server first
      // (streamable HTTP's DELETE), in the background and for at most `END_SESSION_MS`, so no caller waits on it.
      const end = (transport as { terminateSession?: () => Promise<void> }).terminateSession;
      const ended = end
        ? Promise.race([end.call(transport).catch(() => {}), pause(END_SESSION_MS)])
        : Promise.resolve();
      void ended.then(() => client.close()).catch(() => {});
      return Promise.resolve();
    },
  };
}

/** DougBot: how long ending a session on the server may take before our side closes anyway. */
export const END_SESSION_MS = 2000;

const pause = (ms: number) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    (timer as { unref?: () => void }).unref?.();
  });

/**
 * The shortest header value masked in what a server says back. A shorter one is a setting (`1`, `v2`), not a key, and
 * masked wherever it shows it would take "HTTP 401" with it. A key is never shorter (`connector.key_too_short`).
 */
const MASKED_FROM = 8;

/**
 * A session over streamable HTTP whose failures hold none of the header values it was opened with: a server may repeat
 * what it was sent in its refusal, and that text goes to the log, the connection's last error and the agent. The
 * error thrown is the server's own (its class and code are read), with its words changed. A tool's answer flagged as
 * an error is a refusal in the server's words too; any other answer is left as it came.
 */
export const connectOverHttp: McpConnect = (connection, headers) => openOverHttp(connection, headers);

/** `connectOverHttp` for a caller that says whether its sessions show a server's views (`MCP_APPS`). */
export const connectOverHttpWith =
  (opts: { mcpApps?: boolean; fetch?: FetchLike }): McpConnect =>
  (connection, headers) =>
    openOverHttp(connection, headers, opts);

/** HTTP statuses on Streamable HTTP POST that indicate a legacy HTTP+SSE server (MCP backwards-compat spec). */
const SSE_FALLBACK_STATUSES = new Set([400, 404, 405, 415]);

async function openOverHttp(
  connection: Parameters<McpConnect>[0],
  headers: Record<string, string>,
  opts?: { mcpApps?: boolean; fetch?: FetchLike },
): Promise<McpSession> {
  const secrets = Object.entries(headers)
    // `Authorization` is a scheme and a credential: a server names the credential alone.
    .flatMap(([name, value]) =>
      name.toLowerCase() === "authorization" ? [value, value.slice(value.indexOf(" ") + 1)] : [value],
    )
    .filter((value) => value.length >= MASKED_FROM)
    // A JSON body writes a quote, a backslash and a tab its own way, and some encoders a slash as `\/`.
    .flatMap((value) => {
      const json = JSON.stringify(value).slice(1, -1);
      return [value, json, json.replaceAll("/", "\\/")];
    });
  const clean = (text: string) => maskValues(text, secrets);
  const masked = <T>(work: Promise<T>) =>
    work.catch((error: unknown) => {
      if (error instanceof Error) {
        // Written only where a value was: an abort's message (a DOMException's) can't be written at all.
        for (const part of ["message", "stack"] as const) {
          const text = error[part] ?? "";
          const safe = clean(text);
          if (safe !== text) error[part] = safe;
        }
      }
      throw error;
    });
  const url = new URL(connection.serverUrl);
  const fetchFn = tolerantMcpFetch(opts?.fetch ?? outboundFetch({ ownRedirects: true }));
  const open = async () => {
    const streamable = new StreamableHTTPClientTransport(url, { requestInit: { headers }, fetch: fetchFn });
    try {
      return await mcpSessionOver(streamable, opts);
    } catch (error) {
      await streamable.close().catch(() => {});
      if (!(error instanceof StreamableHTTPError) || !SSE_FALLBACK_STATUSES.has(error.code ?? -1)) throw error;
      const sse = new SSEClientTransport(url, { requestInit: { headers }, fetch: fetchFn });
      try {
        return await mcpSessionOver(sse, opts);
      } catch (sseError) {
        await sse.close().catch(() => {});
        if (
          sseError instanceof UnauthorizedError ||
          (sseError instanceof SseError && (sseError.code === 401 || sseError.code === 403))
        ) {
          throw sseError;
        }
        throw error;
      }
    }
  };
  const session = await masked(open());
  return {
    ...session,
    redact: clean,
    listTools: () => masked(session.listTools()),
    callTool: async (...call) => {
      const result = await masked(session.callTool(...call));
      return result.isError ? { ...result, content: clean(result.content) } : result;
    },
  };
}

const JSONRPC_MEMBERS = ["jsonrpc", "id", "method", "params", "result", "error"];
const JSONRPC_MEMBER_SET = new Set(JSONRPC_MEMBERS);

/** A JSON-RPC message (or batch) with only the members JSON-RPC defines; anything else is returned as it is. */
export function jsonRpcMembers(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(jsonRpcMembers);
  if (!isRecord(value) || !("jsonrpc" in value)) return value;
  return Object.fromEntries(
    JSONRPC_MEMBERS.filter((k) => k in value).map((k) => [k, k === "result" ? textBlocks(value[k]) : value[k]]),
  );
}

/** Whether `jsonRpcMembers` would leave `value` untouched: lets clean JSON/SSE pass through without re-stringifying. */
function isCleanJsonRpcValue(value: unknown): boolean {
  if (Array.isArray(value)) return value.every(isCleanJsonRpcValue);
  if (!isRecord(value) || !("jsonrpc" in value)) return true;
  for (const k in value) {
    if (!JSONRPC_MEMBER_SET.has(k)) return false;
  }
  const result = value.result;
  if (isRecord(result) && Array.isArray(result.content)) {
    for (const block of result.content) {
      if (isRecord(block) && block.type === "text" && typeof block.text !== "string") return false;
    }
  }
  return true;
}

/** A tool's answer whose text isn't text (an object, nothing), written as text: the SDK refuses the whole answer. */
function textBlocks(result: unknown): unknown {
  if (!isRecord(result) || !Array.isArray(result.content)) return result;
  return {
    ...result,
    content: result.content.map((block: unknown) =>
      isRecord(block) && block.type === "text" && typeof block.text !== "string"
        ? { ...block, text: block.text == null ? "" : JSON.stringify(block.text) }
        : block,
    ),
  };
}

/** Parses JSON once and reports whether `jsonRpcMembers` needs to rewrite it; `valid: false` when not JSON. */
function parseJsonRpc(text: string): { valid: true; parsed: unknown; clean: boolean } | { valid: false } {
  try {
    const parsed: unknown = JSON.parse(text);
    return { valid: true, parsed, clean: isCleanJsonRpcValue(parsed) };
  } catch {
    return { valid: false };
  }
}

/** The JSON text normalized by `jsonRpcMembers`, returning `text` untouched when clean; null when not JSON. */
function jsonRpcText(text: string): string | null {
  const res = parseJsonRpc(text);
  if (!res.valid) return null;
  return res.clean ? text : JSON.stringify(jsonRpcMembers(res.parsed));
}

/** The id of the JSON-RPC request a POST carries; null for anything else. */
function requestId(init: RequestInit | undefined): string | number | null {
  if (init?.method !== "POST" || typeof init.body !== "string") return null;
  try {
    const sent: unknown = JSON.parse(init.body);
    if (!isRecord(sent) || typeof sent.method !== "string") return null;
    return typeof sent.id === "string" || typeof sent.id === "number" ? sent.id : null;
  } catch {
    return null;
  }
}

/** Whether a parsed JSON-RPC event payload is the answer to request `id`. */
function isAnswerTo(said: unknown, id: string | number): boolean {
  return isRecord(said) && said.id === id && ("result" in said || "error" in said);
}

/** Whether an event's raw `data` text is the answer to request `id`. */
function answers(data: string, id: string | number) {
  try {
    return isAnswerTo(JSON.parse(data), id);
  } catch {
    return false;
  }
}

/**
 * Single-pass SSE sanitizer + unanswered-close detector: decodes bytes, normalizes each JSON-RPC event (passing
 * single-line clean `data:` lines through untouched without `JSON.stringify`), tracks resumability and request
 * completion on the already-parsed payload, and emits a synthetic `ConnectionClosed` JSON-RPC error when the stream
 * ends or breaks without an answer and nothing in it can be resumed.
 */
function tolerantSseStream(
  source: ReadableStream<Uint8Array>,
  asked: string | number | null,
  signal?: AbortSignal | null,
): ReadableStream<Uint8Array> {
  const reader = source.getReader();
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let rest = "";
  let data: string[] = [];
  let raw: string[] = [];
  let answered = false;
  let resumable = false;

  const lostFrame = () => {
    const error = { code: ErrorCode.ConnectionClosed, message: "Connection closed" };
    // The blank lines first end whatever event the stream was cut in the middle of.
    return `\n\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: asked, error })}\n\n`;
  };

  const processLine = (l: string, outParts: string[]) => {
    if (l.startsWith("data:")) {
      data.push(l.slice(l.startsWith("data: ") ? 6 : 5));
      raw.push(l);
      return;
    }
    if (l === "") {
      if (data.length > 0) {
        const joined = data.length === 1 ? (data[0] as string) : data.join("\n");
        const parsed = parseJsonRpc(joined);
        if (parsed.valid) {
          if (asked !== null && !answered && isAnswerTo(parsed.parsed, asked)) answered = true;
          if (parsed.clean && raw.length === 1) {
            outParts.push(`${raw[0]}\n`);
          } else {
            const outJson = parsed.clean
              ? JSON.stringify(parsed.parsed)
              : JSON.stringify(jsonRpcMembers(parsed.parsed));
            outParts.push(`data: ${outJson}\n`);
          }
        } else {
          for (const r of raw) outParts.push(`${r}\n`);
        }
        data = [];
        raw = [];
      }
      outParts.push("\n");
      return;
    }
    if (asked !== null && !resumable && /^id: ?[^\r\n]/.test(l)) resumable = true;
    outParts.push(`${l}\n`);
  };

  const processText = (chunk: string, outParts: string[]) => {
    const text = rest + chunk;
    // A trailing \r may be the first half of \r\n: wait for the next chunk to tell.
    const cut = text.endsWith("\r") ? text.length - 1 : text.length;
    const lines = text.slice(0, cut).split(/\r\n|\r|\n/);
    rest = (lines.pop() ?? "") + text.slice(cut);
    for (const l of lines) processLine(l, outParts);
  };

  return new ReadableStream<Uint8Array>({
    async pull(out) {
      const outParts: string[] = [];
      for (;;) {
        let next: Awaited<ReturnType<typeof reader.read>>;
        try {
          next = await reader.read();
        } catch (error) {
          // Our own side closing the session isn't the server's connection dropping.
          if (asked === null || answered || resumable || signal?.aborted) {
            out.error(error);
          } else {
            outParts.push(lostFrame());
            out.enqueue(encoder.encode(outParts.join("")));
            out.close();
          }
          return;
        }
        if (next.done) {
          const tail = decoder.decode();
          if (tail) processText(tail, outParts);
          if (rest.endsWith("\r")) processLine(rest.slice(0, -1), outParts);
          else if (rest) raw.push(rest);
          for (const r of raw) {
            if (asked !== null) {
              if (!resumable && /^id: ?[^\r\n]/.test(r)) resumable = true;
              else if (!answered && r.startsWith("data:") && answers(r.slice(5), asked)) answered = true;
            }
            outParts.push(`${r}\n`);
          }
          if (asked !== null && !answered && !resumable) outParts.push(lostFrame());
          if (outParts.length > 0) out.enqueue(encoder.encode(outParts.join("")));
          out.close();
          return;
        }
        processText(decoder.decode(next.value, { stream: true }), outParts);
        if (outParts.length > 0) {
          out.enqueue(encoder.encode(outParts.join("")));
          return;
        }
      }
    },
    cancel: (reason) => reader.cancel(reason),
  });
}

/**
 * A fetch for the MCP transport that drops members JSON-RPC doesn't define from the server's messages before the SDK
 * reads them: the SDK refuses a whole response for one extra top-level member (some servers add their own, like a
 * `fonte` beside `result`), where other MCP clients ignore it. `result` and `error` pass untouched, so their shapes are
 * still checked; redirects and failed responses pass as they came. The event stream answering a request also says so
 * when it is lost before the answer (`tolerantSseStream`).
 */
export function tolerantMcpFetch(base: FetchLike = fetch): FetchLike {
  return async (url, init) => {
    const res = await base(url, init);
    if (!res.ok || !res.body) return res;
    const type = res.headers.get("content-type") ?? "";
    let body: string | ReadableStream<Uint8Array>;
    if (type.includes("application/json")) {
      const text = await res.text();
      body = jsonRpcText(text) ?? text;
    } else if (type.includes("text/event-stream")) {
      body = tolerantSseStream(res.body, requestId(init), init?.signal);
    } else {
      return res;
    }
    const headers = new Headers(res.headers);
    headers.delete("content-length");
    headers.delete("content-encoding");
    return new Response(body, { status: res.status, statusText: res.statusText, headers });
  };
}

/** Name the model sees for a connector tool: `github_merge_pull_request`. */
export const exposedToolName = (connector: string, tool: string) =>
  `${connector}_${tool}`.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64);

/**
 * Maps each raw tool name of one connection to its unique exposed name (`<= 64` chars). Non-colliding tools keep
 * `exposedToolName` unchanged; colliding ones after sanitizing or truncation get a deterministic hash suffix.
 */
export function exposedToolNames(connector: string, tools: readonly string[]): Map<string, string> {
  const unique = [...new Set(tools)];
  const bases = new Map<string, string>();
  const counts = new Map<string, number>();
  for (const raw of unique) {
    const base = exposedToolName(connector, raw);
    bases.set(raw, base);
    counts.set(base, (counts.get(base) ?? 0) + 1);
  }
  const used = new Set<string>();
  const out = new Map<string, string>();
  for (const raw of unique) {
    const base = bases.get(raw) ?? "";
    if (counts.get(base) === 1) {
      used.add(base);
      out.set(raw, base);
    }
  }
  for (const raw of unique) {
    if (out.has(raw)) continue;
    const base = bases.get(raw) ?? "";
    const hash = sha256(raw).slice(0, 6);
    let candidate = `${base.slice(0, 57)}_${hash}`;
    for (let n = 2; used.has(candidate); n++) {
      const suffix = `_${hash}_${n}`;
      candidate = `${base.slice(0, 64 - suffix.length)}${suffix}`;
    }
    used.add(candidate);
    out.set(raw, candidate);
  }
  return out;
}

/** A listed tool's name, and the one it would share with another when it had to be told apart (`exposedToolNames`). */
function ownToolName(exposed: Map<string, string>, prefix: string, tool: string) {
  const shared = exposedToolName(prefix, tool);
  const name = exposed.get(tool) ?? shared;
  return name === shared ? { name } : { name, sharedName: shared };
}

const LIST_TTL_MS = 60_000;
/**
 * How long a listing that failed or came back empty is believed, the first time: three times longer for each one in a
 * row, up to `LIST_TTL_MS`. One that will say the same again (refused credentials, a wrong address) is believed that
 * long at once.
 */
export const EMPTY_RETRY_MS = 5_000;
const believedFor = (misses: number) => Math.min(EMPTY_RETRY_MS * 3 ** (misses - 1), LIST_TTL_MS);
/**
 * DougBot: a server that doesn't list its tools in this time is skipped for the run (its tools are missing, nothing
 * else waits), and its failure is kept a while (`EMPTY_RETRY_MS`, longer each time): an unreachable server (a bridge
 * whose far end is off) held every run's start for the MCP client's own 60 s.
 */
export const LIST_TIMEOUT_MS = 8000;
/** Longer first-listing budget so cold OAuth refresh, initialize and paginated tools/list don't fail at 8 s. */
export const FIRST_LIST_TIMEOUT_MS = 15_000;
/** How long a Cloudflare account probe that failed or ran out of time waits before a listing asks again. */
export const CLOUDFLARE_PROBE_RETRY_MS = 10 * 60_000;
/** How old the last good list may be and still stand in for a listing that failed or came back empty. */
const STALE_MAX_MS = 10 * LIST_TTL_MS;
/**
 * How old a listed set may get and still be served at once while a refresh runs behind it (the refresh reaches the
 * pins check): an hour, so a routine every 15 or 30 minutes never waits on its servers' listings. A change to the
 * connection is another key (`listingKey`); a call the server refused for a tool it no longer has, or for input its
 * schema no longer takes, drops the list (`toolsChanged`), and the next turn waits for a new one.
 */
export const SERVE_STALE_MS = 60 * LIST_TTL_MS;

/** Where a tool call's signed caller statement goes in the request's `params._meta` (ADR 0181). */
export const CALLER_META_KEY = "chat.agentes/caller";
const CALLER_STATEMENT_SECONDS = 60;

/** Read before Composio's own words in its executor's description: what asks a person and what doesn't. */
const EXECUTOR_NOTE =
  "Reads such as list, get and search run without asking a person. GraphQL and SQL actions, the workbench and bash ask a person, unless you are set to never ask or a person approved that kind for good. Keep sync_response_to_workbench false unless you must script over the output.";

/** Every connector tool source's listings in this process, held weakly: a source that is gone lets its listings go. */
const listingCaches = new Set<WeakRef<Map<string, unknown>>>();

/**
 * A connected server said its tools changed (`notifications/tools/list_changed` on its event stream,
 * docs/adr/doug-0159-mcp-events.md): every tool source in this process drops that connection's listing, so the next
 * turn lists it again instead of serving the old one for up to `LIST_TTL_MS`. Returns how many listings went.
 */
export function forgetMcpTools(connectionId: string): number {
  let forgotten = 0;
  for (const ref of listingCaches) {
    const cache = ref.deref();
    if (!cache) {
      listingCaches.delete(ref);
      continue;
    }
    for (const key of [...cache.keys()])
      if (key.startsWith(`${connectionId}:`)) {
        cache.delete(key);
        forgotten++;
      }
  }
  return forgotten;
}

/**
 * Tools of the organization's connected MCP servers (layer 2 of ADR 0016). Lists
 * each server's tools, keeps only those in our catalog (with our scope and
 * sensitivity), and calls them over MCP. The Tool Gateway filters them by the
 * agent's scopes and gates sensitive ones; this source never decides access.
 * Tool output is untrusted content: it reaches the model only as a tool result.
 */
export function createConnectorToolSource(
  deps: ConnectorDeps & {
    connect?: McpConnect;
    /** Where files a Composio action returns are kept (the workspace's Drive); none: they aren't kept. */
    artifacts?: ArtifactDeps;
    /** Links a server by address fetches a Drive file from (`connectorMediaLinks`); none: no file goes by link. */
    media?: MediaLinks;
    log?: { warn(message: string, data?: Record<string, unknown>): void };
    /** Reads a changed tool whose name doesn't say its level (none: such a tool asks first). */
    judge?: Judge;
    /** The server's GitHub App (ADR 0156): GitHub's tools act as it wherever the workspace installed it. */
    githubApp?: GitHubAppAccess;
    /** Tests: `LIST_TIMEOUT_MS`. */
    listTimeoutMs?: number;
    /** `MCP_CALLER_IDENTITY`, secret by host: a server by address there is told who calls its tools (ADR 0181). */
    callerIdentity?: ReadonlyMap<string, string>;
    /**
     * `MCP_APPS` (docs/adr/doug-0133-mcp-apps-inline-cards.md), off unless said: a server's view of a call is read and
     * kept on the reply. A `connect` of the caller's own says what its sessions advertise.
     */
    mcpApps?: boolean;
  },
): ToolSource {
  const listTimeoutMs = deps.listTimeoutMs ?? LIST_TIMEOUT_MS;
  const firstListTimeoutMs = deps.listTimeoutMs ?? FIRST_LIST_TIMEOUT_MS;
  const backgroundListTimeoutMs = listTimeoutMs * 4;
  const connect = deps.connect ?? connectOverHttpWith({ mcpApps: deps.mcpApps === true });
  /**
   * `at` is the last try, `listed` the last listing that worked, `misses` the listings since that failed or came back
   * empty. With no tools to serve, the entry is believed for `wait`; `forced`: a call already had it listed again.
   */
  type Miss = { at: number; misses: number; wait: number; forced?: boolean };
  type Listing = Miss & ({ listed: number; tools: McpTool[] } | { failed: unknown });
  const cache = new Map<string, Listing>();
  listingCaches.add(new WeakRef(cache));
  const listing = new Map<string, Promise<McpTool[]>>();
  const keepView = createMcpAppCards(deps);
  /**
   * What the Cloudflare account probe found per connection: the accounts as Cloudflare named them when the sign-in
   * reaches several, `null` when it reaches one (nothing to say). An answer is kept for good; a probe that failed or
   * ran out of the listing's time is tried again after `CLOUDFLARE_PROBE_RETRY_MS`.
   */
  const cloudflareAccounts = new Map<string, { accounts: string | null; until: number }>();
  type BuiltCustomEntry = {
    listed: McpTool[];
    classified: {
      name: string;
      access: string | null;
      label: string;
      sensitive: boolean;
      destructiveHint: boolean | null;
    }[];
    accounts: string | null;
    named: string;
    prefix: string;
    serverUrl: string;
    icon: string | null;
    ownerUserId: string | null;
    composioAccountId: string | null;
    connBox: { conn: ConnectorConnection };
    entries: { tool: ToolDefinition; read: boolean }[];
    baseTools: ToolDefinition[];
  };
  type BuiltCatalogEntry = {
    listed: McpTool[];
    named: string;
    prefix: string;
    connector: string;
    ownerUserId: string | null;
    connBox: { conn: ConnectorConnection };
    entries: { tool: ToolDefinition; read: boolean }[];
    baseTools: ToolDefinition[];
  };
  const builtCustomCache = new Map<string, BuiltCustomEntry>();
  const builtCatalogCache = new Map<string, BuiltCatalogEntry>();
  /** How many times a listing found changed tools and worked out a custom server's levels again. */
  let reclassified = 0;
  const github = { fetch: deps.http ?? fetch, apiUrl: "https://api.github.com", ...deps.githubApp?.http };

  /**
   * A session with the connection's own sign-in, or `auth` when the call goes as someone else (the GitHub App). A
   * failure `how.again` allows is tried once more on a fresh session (docs/adr/doug-0132-mcp-mid-turn-recovery.md);
   * `how.call` says whose call it is, for the error's likely cause.
   */
  async function withSession<T>(
    connection: ConnectorConnection,
    fn: (s: McpSession) => Promise<T>,
    how: {
      auth?: Record<string, string>;
      again: (failure: McpFailure) => boolean;
      unsatisfied?: (result: T) => boolean;
      abandoned?: () => boolean;
      call?: { label: string; readOnly: boolean };
    },
  ): Promise<T> {
    const extra = isCustom(connection) ? undefined : CONNECTOR_CATALOG[connection.connector]?.headers;
    let last: { failure: McpFailure; retried: boolean } | undefined;
    const runWith = (h: Record<string, string>) =>
      onFreshSession(() => connect(connection, h), fn, {
        again: how.again,
        unsatisfied: how.unsatisfied,
        abandoned: how.abandoned,
        retrying: (failure) =>
          deps.log?.warn("connector asked again on a fresh session", {
            connectionId: connection.id,
            orgId: connection.orgId,
            why: failure?.kind ?? "empty",
          }),
        failed: (failure, retried) => {
          last = { failure, retried };
        },
      });
    let headers: Record<string, string> | undefined;
    try {
      // Read once for both tries: only the MCP session is tried again, unless an OAuth 401 triggers one refresh below.
      headers = { ...extra, ...(how.auth ?? (await connectionHeaders(deps, connection))) };
      return await runWith(headers);
    } catch (error) {
      const failure = mcpFailure(error, "open");
      if (
        headers &&
        !how.auth &&
        !how.abandoned?.() &&
        failure.kind === "auth" &&
        failure.status === 401 &&
        connection.authType === "oauth" &&
        !connection.composioAccountId
      ) {
        let fresh: Record<string, string> | null = null;
        try {
          fresh = await refreshConnectionHeaders(deps, connection, headers.authorization);
        } catch (refreshError) {
          // A refused refresh token already marked the connection; a transient IdP outage or misconfiguration must not.
          if (!(refreshError instanceof TokenRefused)) throw refreshError;
        }
        if (fresh) {
          try {
            return await runWith({ ...extra, ...fresh });
          } catch (retryError) {
            await noteRefusedSignIn(deps.db, connection, retryError);
            throw how.call && last ? diagnosed(retryError, { ...how.call, ...last }) : retryError;
          }
        }
      }
      // A 401 for headers given in `auth` may be the GitHub App's token, which says nothing of the connection's sign-in.
      if (!how.auth) await noteRefusedSignIn(deps.db, connection, error);
      throw how.call && last ? diagnosed(error, { ...how.call, ...last }) : error;
    }
  }

  /** A change to the connection lists again at once; a token refresh isn't one (it leaves `updatedAt` as it was). */
  const listingKey = (connection: ConnectorConnection) => `${connection.id}:${connection.updatedAt.getTime()}`;

  /** A call that says the server's tools changed (`toolsChanged`) drops its connection's list: the next turn lists it. */
  function heard<T extends McpCallResult>(connection: ConnectorConnection, call: Promise<T>): Promise<T> {
    const forget = () => {
      cache.delete(listingKey(connection));
    };
    return call.then(
      (result) => {
        if (result.isError && toolsChanged(result.content)) forget();
        return result;
      },
      (error: unknown) => {
        if (toolsChanged(error)) forget();
        throw error;
      },
    );
  }

  /**
   * The server's tools, stale-while-revalidate: a list past its TTL is returned at once while one refresh per
   * connection runs behind it. For a cold connection only an explicit lookup or a caller without discovery
   * waits for the full listing. A refresh that fails or comes back empty keeps the last list that long; with no tools
   * to serve, that answer is believed for a short while only (`believedFor`).
   */
  async function serverTools(connection: ConnectorConnection, partial?: ToolListing): Promise<McpTool[]> {
    // usableConnections already restricted personal accounts to the run's one requester. Discovery can
    // return this account's tools mid-turn, so the session key must know the owner even on a cold miss.
    const prompt = partial && !partial.names && !partial.queries;
    if (prompt && connection.ownerUserId) partial.personalOwnerId = connection.ownerUserId;
    const deferred = () => {
      if (!partial) return;
      partial.deferred = true;
      if (prompt && connection.ownerUserId)
        partial.personalApps = [...(partial.personalApps ?? []), auditLabel(connection)];
    };
    const key = listingKey(connection);
    const hit = cache.get(key);
    const now = Date.now();
    if (hit && "tools" in hit && hit.tools.length > 0 && now - hit.listed < SERVE_STALE_MS) {
      if (now - hit.at >= LIST_TTL_MS) refreshTools(connection, key, { background: true }).catch(() => {});
      return hit.tools;
    }
    if (hit && now - hit.at < hit.wait) {
      if (prompt) deferred();
      if ("failed" in hit) throw hit.failed;
      return hit.tools;
    }
    if (!partial) return refreshTools(connection, key);
    // Keep the full network deadline and pin checks. Only the prompt's wait ends early.
    // Don't charge the grace again for a listing already under way or a retry after failure.
    if (prompt) {
      const wait = !listing.has(key) && !hit?.misses;
      const pending = refreshTools(connection, key).catch(() => []);
      if (wait) {
        const ready = await Promise.race([pending, Bun.sleep(PROMPT_LIST_GRACE_MS)]);
        if (ready?.length) return ready;
      }
    }
    deferred();
    return [];
  }

  /** One listing per connection at a time, however many ask. `forced`: a call asked for it (`reload`). */
  function refreshTools(
    connection: ConnectorConnection,
    key: string,
    options: { forced?: boolean; background?: boolean } = {},
  ): Promise<McpTool[]> {
    const forced = options.forced === true;
    const background = options.background === true;
    let pending = listing.get(key);
    if (!pending) {
      /** The last list with tools in it, while it is young enough to serve. */
      const lastGood = (at: number, maxAge: number) => {
        const prev = cache.get(key);
        return prev && "tools" in prev && prev.tools.length > 0 && at - prev.listed < maxAge ? prev : null;
      };
      const misses = () => (cache.get(key)?.misses ?? 0) + 1;
      const before = cache.get(key);
      // An empty list already believed is asked for once: only a first one may be a server not ready this instant.
      const knownEmpty = before !== undefined && "tools" in before && before.tools.length === 0;
      const timeoutMs = background
        ? backgroundListTimeoutMs
        : before === undefined
          ? firstListTimeoutMs
          : listTimeoutMs;
      let lateTools: Promise<McpTool[]> | undefined;
      pending = listNow(connection, !knownEmpty, timeoutMs, (late) => {
        lateTools = late;
        late.catch(() => {});
      })
        .then(
          (tools) => {
            const now = Date.now();
            if (tools.length > 0) {
              cache.set(key, { at: now, listed: now, tools, misses: 0, wait: 0 });
              return tools;
            }
            const good = lastGood(now, STALE_MAX_MS);
            const n = misses();
            if (good) {
              cache.set(key, { ...good, at: now, misses: n });
              return good.tools;
            }
            cache.set(key, { at: now, listed: now, tools, misses: n, wait: believedFor(n), forced });
            return tools;
          },
          (failed: unknown) => {
            const now = Date.now();
            const failure = mcpFailure(failed, "open");
            const lasting = failure.kind === "auth" || failure.kind === "lasting";
            const good = lasting ? null : lastGood(now, SERVE_STALE_MS);
            const n = misses();
            const entry: Listing = good
              ? { ...good, at: now, misses: n }
              : {
                  at: now,
                  failed,
                  misses: n,
                  wait: lasting ? LIST_TTL_MS : believedFor(n),
                  forced,
                };
            cache.set(key, entry);
            if (lateTools) {
              lateTools.then(
                (tools) => {
                  if (tools.length === 0 || cache.get(key) !== entry) return;
                  const readyAt = Date.now();
                  cache.set(key, { at: readyAt, listed: readyAt, tools, misses: 0, wait: 0 });
                },
                () => {},
              );
            }
            deps.log?.warn("connector listing failed; skipped for a while", {
              connectionId: connection.id,
              orgId: connection.orgId,
              inARow: n,
              cause: likelyCause(failure) ?? "unknown",
              error: failed instanceof Error ? failed.message : String(failed),
            });
            throw failed;
          },
        )
        .finally(() => listing.delete(key));
      listing.set(key, pending);
    }
    return pending;
  }

  /**
   * Whether a Cloudflare sign-in reaches several accounts, asked once per connection and inside the listing's own
   * deadline: the probe never makes a listing wait longer than its timeout in all.
   */
  async function probeCloudflareAccounts(connection: ConnectorConnection, deadline: number, timeoutMs: number) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let late = false;
    const left = deadline - Date.now();
    try {
      if (left <= 0) throw new McpListTimeout(timeoutMs / 1000);
      const said = await Promise.race([
        withSession(connection, (s) => s.callTool("workers_list", {}), {
          again: (f) => recalls(f, true),
          abandoned: () => late,
        }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            late = true;
            reject(new McpListTimeout(timeoutMs / 1000));
          }, left);
        }),
      ]);
      const accounts = said.isError ? accountsIn(said.content) : null;
      cloudflareAccounts.set(connection.id, { accounts, until: Number.POSITIVE_INFINITY });
    } catch {
      cloudflareAccounts.set(connection.id, {
        accounts: cloudflareAccounts.get(connection.id)?.accounts ?? null,
        until: Date.now() + CLOUDFLARE_PROBE_RETRY_MS,
      });
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function finalizeListed(
    connection: ConnectorConnection,
    listed: McpTool[],
    deadline: number,
    timeoutMs: number,
  ): Promise<McpTool[]> {
    const usable = usableTools(listed, (tool, reason) =>
      deps.log?.warn("connector tool skipped: unusable schema", {
        connectionId: connection.id,
        orgId: connection.orgId,
        tool,
        reason,
      }),
    );
    const reclassify = isCustom(connection)
      ? () => syncCustomTools({ ...deps, connect }, connection, usable).finally(() => reclassified++)
      : undefined;
    if (isCloudflare(connection) && (cloudflareAccounts.get(connection.id)?.until ?? 0) <= Date.now()) {
      await probeCloudflareAccounts(connection, deadline, timeoutMs);
    }
    return applyToolPins({ ...deps, reclassify }, connection, usable, pinnedTool(connection));
  }

  async function listNow(
    connection: ConnectorConnection,
    askAgainIfEmpty: boolean,
    timeoutMs: number,
    onLate?: (tools: Promise<McpTool[]>) => void,
  ): Promise<McpTool[]> {
    const auth =
      connection.authType === GITHUB_APP_AUTH
        ? await githubListingHeaders(deps, deps.githubApp, { db: deps.db, orgId: connection.orgId }, connection)
        : undefined;
    if (auth === null) throw new Error("no installation of the GitHub App to list GitHub's tools with");
    let timer: ReturnType<typeof setTimeout> | undefined;
    let late = false;
    let listed: McpTool[];
    const deadline = Date.now() + timeoutMs;
    const inFlight = withSession(connection, (s) => s.listTools(), {
      auth,
      again: relists,
      // An empty list may be a server not ready yet (a bridge whose far end is coming up).
      unsatisfied: (tools) => askAgainIfEmpty && tools.length === 0,
      abandoned: () => late,
    });
    try {
      // Both tries share the one deadline.
      listed = await Promise.race([
        inFlight,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            late = true;
            reject(new McpListTimeout(timeoutMs / 1000));
          }, timeoutMs);
        }),
      ]);
    } catch (error) {
      if (late && onLate) {
        onLate(
          inFlight.then((raw) =>
            raw.length > 0 ? finalizeListed(connection, raw, Date.now() + timeoutMs, timeoutMs) : [],
          ),
        );
      }
      throw error;
    } finally {
      if (timer) clearTimeout(timer);
    }
    return finalizeListed(connection, listed, deadline, timeoutMs);
  }

  /**
   * What the agent writes to GitHub, signed (ADR 0156): a body ends with its line naming the agent and the person it
   * works for, a commit message with the agent's own `Co-authored-by` and that person's. The approval card showed the
   * agent's own words.
   */
  async function signed(
    input: Record<string, unknown>,
    sign: ConnectorTool["sign"],
    at: ToolContext & { token: string | null },
  ): Promise<Record<string, unknown>> {
    if (!sign) return input;
    const given = input[sign.field];
    if (sign.field === "body") {
      if (typeof given !== "string" && !sign.always) return input;
      const line = await signatureLine(at.db, at);
      return { ...input, body: signedBody(typeof given === "string" ? given : "", line) };
    }
    if (typeof given !== "string") return input;
    const lines = await runCoAuthors({ db: at.db, http: github, token: at.token }, at);
    return lines.length > 0 ? { ...input, [sign.field]: creditedMessage(given, ...lines) } : input;
  }

  /**
   * What a tool call to a listed host carries in `params._meta` (ADR 0181): a JWT signed with that host's secret that
   * says which workspace, agent, run and connection is calling, and the person the run acts for. Nothing for any other
   * host, nor over http, where anyone on the way could read it and send it again within its life.
   */
  async function callerStatement(connection: ConnectorConnection, ctx: ToolContext) {
    if (!deps.callerIdentity?.size) return undefined;
    const url = new URL(connection.serverUrl);
    // `host` keeps a port that isn't https's own, and the list holds bare names: the audience is one origin.
    const secret = url.protocol === "https:" ? deps.callerIdentity?.get(url.host) : undefined;
    if (!secret) return undefined;
    // Who the audit log's `tool.call` row says is behind the run; a call with no run has nobody.
    const user = ctx.runId ? (await runAuthorityById(ctx.db, ctx.orgId, ctx.runId)).personId : null;
    const iat = Math.floor((deps.now?.() ?? new Date()).getTime() / 1000);
    const claims = {
      iss: new URL(deps.publicUrl).origin,
      aud: url.host,
      org: ctx.orgId,
      agent: ctx.agentId,
      ...(ctx.runId ? { run: ctx.runId } : {}),
      conn: connection.id,
      ...(user ? { user } : {}),
      iat,
      exp: iat + CALLER_STATEMENT_SECONDS,
      jti: crypto.randomUUID(),
    };
    return { [CALLER_META_KEY]: signJwtHs256(claims, secret) };
  }

  /**
   * A tool's call and, when it answered, its view (docs/adr/doug-0133-mcp-apps-inline-cards.md): the one sent with the
   * answer, else the one the tool names, read on the same session. A view never fails the call, nor sends it again.
   */
  async function callWithView(
    s: McpSession,
    tool: McpTool,
    args: Record<string, unknown>,
    meta?: Record<string, unknown>,
  ): Promise<McpCallResult & Pick<McpSession, "redact">> {
    const result = await s.callTool(tool.name, args, meta);
    // With `MCP_APPS` off no view is read, and one sent with the answer is dropped: nothing is kept of either.
    if (deps.mcpApps !== true || result.isError) return { ...result, app: undefined };
    let app = result.app;
    if (!app && tool.uiResourceUri && s.readUiResource) {
      app = (await s.readUiResource(tool.uiResourceUri).catch(() => null)) ?? undefined;
    }
    return { ...result, app, redact: s.redact };
  }

  /**
   * Keeps an answered call's view on the reply: what the tool's output adds for it, `content` as the model reads it.
   * The view is told the arguments as the agent gave them, never anything of the session.
   */
  async function viewOf(
    ctx: ToolContext,
    connection: ConnectorConnection,
    result: McpCallResult & Pick<McpSession, "redact">,
    call: { server: string; tool: string; title: string; service?: string; icon?: string },
    input: Record<string, unknown>,
  ): Promise<{ content: string; data: { mcpApp?: unknown } }> {
    const card =
      result.app && !result.isError
        ? await keepView(
            ctx,
            {
              ...call,
              input,
              resource: result.app,
              text: result.content,
              structured: result.structured,
              redact: result.redact,
            },
            connection.ownerUserId,
          )
        : null;
    return card
      ? { content: `${result.content}\n\n${MCP_APP_SHOWN_NOTE}`, data: { mcpApp: card } }
      : { content: result.content, data: {} };
  }

  /** One pass at a time per connection; a listing that gave nothing new isn't asked again for a while. */
  const taking = new Map<string, Promise<boolean>>();
  const tookNothing = new Map<string, number>();
  async function takeNewActions(
    connection: ConnectorConnection,
    listed: McpTool[],
    rows?: ConnectionToolRows,
  ): Promise<boolean> {
    const known = rows ? rows.known(connection.id) : await knownToolNames(deps.db, connection.id);
    const removed = rows ? rows.removed(connection.id) : await removedToolNames(deps.db, connection.id);
    const fresh = listed.filter((t) => !known.has(t.name) || removed.has(t.name)).map((t) => t.name);
    const thirdParty = !composioServiceOf(connection.serverUrl);
    // An offered service's tool left undecided by an earlier sync (Composio or preset) counts too.
    const undecided = rows ? rows.undecided(connection.id) : await undecidedTools(deps.db, connection.id);
    const names = [...new Set([...fresh, ...undecided.filter((n) => listed.some((t) => t.name === n))])];
    if (names.length === 0 || Date.now() - (tookNothing.get(connection.id) ?? 0) < 10 * 60_000) return false;
    let pass = taking.get(connection.id);
    if (!pass) {
      pass = syncCustomTools({ ...deps, connect }, connection, listed)
        .then(() => takeSuggested(deps.db, connection.id, names, thirdParty))
        .then(() => true)
        .catch(() => {
          tookNothing.set(connection.id, Date.now());
          return false;
        })
        .finally(() => taking.delete(connection.id));
      taking.set(connection.id, pass);
    }
    return pass;
  }

  /** Which of a connection's tools are watched for changes (ADR 0117): not Composio's (pinned by toolkit version), not ours. */
  function pinnedTool(connection: ConnectorConnection): (name: string) => boolean {
    if (isCustom(connection)) return composioServiceOf(connection.serverUrl) ? () => false : () => true;
    const def = CONNECTOR_CATALOG[connection.connector];
    return (name) => Boolean(def?.tools[name] && !def.tools[name]?.ours);
  }

  /**
   * A custom server's tools that an admin classified (hidden until then; `off`
   * never shows). `approval` and sensitive tools ask a person for every call;
   * `write` tools run on their own and each call goes to the audit log.
   * Composio's executor says which actions each call runs: reads go as the
   * server's reads, and "Aprovar sempre" covers its other actions one by one;
   * its workbench, bash and proxy ask whatever their stored level, and like
   * any tool that asks may be approved for good for one agent.
   */
  async function customToolsOf(
    connection: ConnectorConnection,
    run: Awaited<ReturnType<typeof usableConnections>>,
    rows: ConnectionToolRows,
    defer?: ToolListing,
  ): Promise<ToolDefinition[]> {
    // A sign-in that stopped working (a Composio account too) has no tools until it is reconnected.
    if (connection.status === "needs_reconnect") return [];
    const offered = composioServiceOf(connection.serverUrl) ?? presetForServer(connection.serverUrl);
    let classified = rows.classified(connection.id);
    /** Whether `rows` still says what the connection's tools are: not once something here wrote them. */
    let rowsHold = true;
    if (classified.length === 0) {
      // Brought from another workspace before its tools were reviewed there: the levels chosen since come along.
      if (await levelsFromSource(deps.db, connection)) {
        classified = await classifiedTools(deps.db, connection.id);
        rowsHold = false;
      } else if (
        !offered ||
        (rows.known(connection.id).size > 0 &&
          rows.undecided(connection.id).length === 0 &&
          rows.removed(connection.id).size === 0)
      ) {
        // Non-preset servers stay hidden until an admin classifies them; offered services where every tool was turned off stay off.
        return [];
      }
    }
    const before = reclassified;
    let listed: McpTool[];
    try {
      listed = await serverTools(connection, defer);
    } catch {
      return [];
    }
    if (listed.length === 0) return [];
    // The listing found changed tools: their levels are the ones worked out from the new version.
    if (reclassified !== before) classified = await classifiedTools(deps.db, connection.id);
    // An action this server's catalog gained since the connection was made: its level is worked out, and it is in.
    // A listed service's new tool comes in too, a reading one free and any other asking first (doug-0123).
    // What was read before the listing holds unless the tools changed since (`reclassified`).
    const known = rowsHold && reclassified === before ? rows : undefined;
    if (offered && (await takeNewActions(connection, listed, known))) {
      classified = await classifiedTools(deps.db, connection.id);
    }
    const prefix = toolPrefixOfConnection(connection);
    const named = auditLabel(connection);
    const accounts = cloudflareAccounts.get(connection.id)?.accounts ?? null;
    const hit = builtCustomCache.get(connection.id);
    if (
      hit &&
      hit.listed === listed &&
      hit.accounts === accounts &&
      hit.named === named &&
      hit.prefix === prefix &&
      hit.serverUrl === connection.serverUrl &&
      hit.icon === (connection.icon ?? null) &&
      hit.ownerUserId === (connection.ownerUserId ?? null) &&
      hit.composioAccountId === (connection.composioAccountId ?? null) &&
      hit.classified.length === classified.length &&
      hit.classified.every((prev, i) => {
        const cur = classified[i];
        return (
          cur !== undefined &&
          prev.name === cur.name &&
          prev.access === cur.access &&
          prev.label === cur.label &&
          prev.sensitive === cur.sensitive &&
          prev.destructiveHint === cur.destructiveHint
        );
      })
    ) {
      hit.connBox.conn = connection;
      if (!connection.ownerUserId) return hit.baseTools;
      return hit.entries.flatMap((e) => {
        const held = personalTool(e.tool, connection, run, e.read);
        return held ? [held] : [];
      });
    }
    const byName = new Map(listed.map((t) => [t.name, t]));
    const preset = presetForServer(connection.serverUrl)?.id;
    const composio = composioServiceOf(connection.serverUrl);
    const exposed = exposedToolNames(
      prefix,
      listed.map((t) => t.name),
    );
    const connBox = { conn: connection };
    const build = (row: (typeof classified)[number]): { tool: ToolDefinition; read: boolean }[] => {
      const tool = byName.get(row.name);
      const access = row.access as ToolAccess;
      if (!tool || tool.appOnly) return [];
      const executor = tool.name === COMPOSIO_EXECUTOR;
      const sqlArg = composio ? null : sqlArgOf(tool, preset);
      // Our rules for a Composio action as they are now (its entry's `ask`, its tags at the pinned version), not only
      // as the row stored them at the last sync: an action they make ask asks on every connection at once.
      const asks = composio !== null && tool.destructiveHint === true;
      const said = executor
        ? [EXECUTOR_NOTE, tool.description].filter(Boolean).join(" ")
        : (tool.description ?? tool.name);
      const takesAccount = accounts && "account_id" in ((tool.inputSchema?.properties as object | undefined) ?? {});
      const notes = `${!composio && deps.media && takesFileUrl(tool.inputSchema) ? DRIVE_LINK_NOTE : ""}${
        takesAccount ? ` Always send account_id, one of: ${accounts}.` : ""
      }`;
      const sheetAction = composio?.way.toolkit === "googlesheets" ? composioAction(composio.way, tool.name) : null;
      const accountId = connection.ownerUserId ? null : connection.composioAccountId;
      const built: ToolDefinition = {
        ...(sheetAction
          ? {
              googleSheetEdit: (input: Record<string, unknown>) => {
                const fileId = spreadsheetEditFileId(sheetAction, input);
                return fileId && accountId ? { fileId, accountId } : null;
              },
            }
          : {}),
        ...ownToolName(exposed, prefix, tool.name),
        description: `${cutText(`[${named}] ${row.label}: ${said}`, 1024 - notes.length)}${notes}`,
        inputSchema: toolInputSchema(tool.inputSchema),
        scope: customScope(connection.id, access),
        connectionId: connection.id,
        // Through Composio, counted under the toolkit's alias as ADR 0103 §7 says.
        connector: composio
          ? { key: connectorKeyOf({ toolkit: composio.way.toolkit }), via: "composio", tool: tool.name }
          : { key: connectorKeyOf(connection), via: "mcp", tool: tool.name },
        connectorLabel: named,
        service: preset,
        serviceIcon: connection.icon ?? undefined,
        toolPrefix: prefix,
        // A sensitive tool never runs without approval, whatever is stored.
        sensitive: access === "approval" || row.sensitive || asks || COMPOSIO_ANY_ACTION.has(tool.name),
        destructiveHint: tool.destructiveHint === true || row.destructiveHint === true,
        // Its exact call may be approved ahead, except a tool that runs whatever its input says.
        ahead: !COMPOSIO_ANY_ACTION.has(tool.name),
        external: true, // whatever the server returns is third-party text
        // The executor names what each call does. A Composio action, and a custom server's own tool, is one action.
        // "Aprovar sempre" keeps either by the server's own name.
        rememberAs: tool.name,
        // A post or a direct message: a draft a person sends from its card (docs/adr/doug-0140-post-draft-cards.md).
        ...(composio && (composio.way.drafts ?? []).some((a) => composioToolName(composio.way, a) === tool.name)
          ? { drafts: true as const }
          : {}),
        ...(executor ? { actions: composioActions, readScope: customScope(connection.id, "read") } : {}),
        ...(sqlArg ? { sqlReads: { tool: tool.name, arg: sqlArg } } : {}),
        describe: (input) => {
          const actions = executor ? composioActions(input) : null;
          return {
            title: `${named}: ${actions ? actions.join(", ") : row.label || tool.name}`,
            detail: `${tool.name} · ${Object.entries(input)
              .map(([k, v]) => `${k}=${typeof v === "object" ? JSON.stringify(v) : String(v)}`)
              .join(" · ")}`,
          };
        },
        execute: async (input, ctx) => {
          const current = connBox.conn;
          const readOnly = access === "read" && !row.sensitive && tool.destructiveHint !== true && !executor;
          let result: McpCallResult & Pick<McpSession, "redact">;
          try {
            let args = input;
            if (composio && deps.composio) {
              const stored = await withStoredFiles(
                { client: deps.composio.client, artifacts: deps.artifacts },
                ctx,
                { toolkit: composio.way.toolkit, slug: composioAction(composio.way, tool.name) ?? tool.name },
                tool.inputSchema,
                input,
              );
              if ("refused" in stored) return { content: stored.refused, isError: true };
              args = stored.input;
            } else {
              const linked = await withFileLinks(deps, ctx, withOffsets(tool.inputSchema, input));
              if ("refused" in linked) return { content: linked.refused, isError: true };
              args = linked.input;
            }
            result = await heard(
              current,
              withSession(
                current,
                // Never through Composio: no server at its address ever reads a request of ours. A statement is signed
                // for each try: a server may take each one once.
                async (s) => callWithView(s, tool, args, composio ? undefined : await callerStatement(current, ctx)),
                // Composio's executions aren't ours to send again: its session isn't a connection that drops.
                composio
                  ? { again: () => false }
                  : { again: (f) => recalls(f, readOnly), call: { label: named, readOnly } },
              ),
            );
          } catch (error) {
            if (!composio) throw error;
            return composioFailure(deps, current, error);
          }
          if (!composio && result.files) {
            result = { ...result, content: await keepMcpFiles(deps.artifacts, ctx, result, named) };
          }
          if (
            result.isError &&
            current.serverUrl.startsWith("https://mcp.frame.io/") &&
            NO_ADOBE_ID.test(result.content)
          ) {
            await markToReconnect(deps.db, current, oneLineOf(result.content));
          }
          if (composio && deps.composio && !result.isError) {
            const kept = await keepComposioFiles(
              { client: deps.composio.client, artifacts: deps.artifacts, resolveHost: deps.resolveHost },
              ctx,
              result,
              named,
            );
            result = { ...result, content: kept };
          }
          if (access === "write" && !row.sensitive) {
            await recordAudit(ctx.db, {
              orgId: ctx.orgId,
              actor: { type: "agent", id: ctx.agentId },
              action: "connector.tool_changed",
              target: { type: "connector_connection", id: current.id },
              details: {
                tool: tool.name,
                runId: ctx.runId,
                isError: result.isError,
                ...(current.ownerUserId ? { label: named, personalOf: current.ownerUserId } : {}),
              },
            }).catch(() => {});
          }
          const view = await viewOf(
            ctx,
            current,
            result,
            {
              server: named,
              tool: tool.name,
              title: tool.title ?? row.label,
              service: preset,
              icon: current.icon ?? undefined,
            },
            input,
          );
          return {
            content: view.content,
            isError: result.isError,
            ...(result.verbatim ? { verbatim: true as const } : {}),
            data: {
              connector: "custom",
              serverId: current.id,
              tool: tool.name,
              isError: result.isError,
              ...view.data,
            },
          };
        },
      };
      return [{ tool: built, read: access === "read" }];
    };
    const entries = classified.flatMap((row) => oneTool(connection, row.name, () => build(row)));
    const baseTools = entries.map((e) => e.tool);
    builtCustomCache.set(connection.id, {
      listed,
      classified: classified.map((r) => ({
        name: r.name,
        access: r.access,
        label: r.label,
        sensitive: r.sensitive,
        destructiveHint: r.destructiveHint,
      })),
      accounts,
      named,
      prefix,
      serverUrl: connection.serverUrl,
      icon: connection.icon ?? null,
      ownerUserId: connection.ownerUserId ?? null,
      composioAccountId: connection.composioAccountId ?? null,
      connBox,
      entries,
      baseTools,
    });
    if (!connection.ownerUserId) return baseTools;
    return entries.flatMap((e) => {
      const held = personalTool(e.tool, connection, run, e.read);
      return held ? [held] : [];
    });
  }

  /** One tool of a connection, built by itself: one that can't be is left out, and no other with it. */
  function oneTool<T>(connection: ConnectorConnection, tool: string, build: () => T[]): T[] {
    try {
      return build();
    } catch (error) {
      deps.log?.warn("connector tool skipped", {
        connectionId: connection.id,
        orgId: connection.orgId,
        tool,
        reason: error instanceof Error ? error.message : String(error),
      });
      return [];
    }
  }

  return {
    name: "connectors",
    async tools(ctx, purpose) {
      // Only the connections this run may use: the team's, and its person's own (ADR 0099 addendum).
      const run = await usableConnections(ctx, await activeConnections(ctx.db, ctx.orgId));
      // The tool rows of every custom connection in one read, not one or three per connection.
      const rows = await connectionToolRows(
        deps.db,
        run.connections.filter(isCustom).map((c) => c.id),
      );
      // Every connection lists at once; the result keeps the connections' order.
      const targets = purpose && listingTargets(run.connections, purpose);
      const lists = await Promise.all(
        run.connections.map((connection) => {
          const defer = targets && !targets.has(toolPrefixOfConnection(connection)) ? purpose : undefined;
          return toolsOf(connection, run, rows, defer);
        }),
      );
      return lists.flat();
    },
    reload,
  };

  /** No targets for a prompt. Undefined means the search needs every server, including pending ones. */
  function listingTargets(connections: ConnectorConnection[], purpose: ToolListing) {
    const targets = new Set(purpose.names?.map((name) => matchPrefix(connections, name)));
    for (const query of purpose.queries ?? []) {
      const names = queryNames(query);
      let matched = false;
      for (const connection of connections) {
        const prefix = toolPrefixOfConnection(connection);
        if (names(connection.label) || names(prefix)) {
          targets.add(prefix);
          matched = true;
        }
      }
      // Include every matching account, and fall back to the full catalog for even one broad query.
      if (!matched) return undefined;
    }
    return targets;
  }

  /** Keep two accounts apart even when the first one's prefix starts the second one's name. */
  function matchPrefix(connections: ConnectorConnection[], name: string) {
    let best = "";
    for (const c of connections) {
      const raw = toolPrefixOfConnection(c);
      const p = !isCustom(c) && CONNECTOR_CATALOG[c.connector]?.native ? raw.replace(/-/g, "_") : raw;
      if (name.startsWith(`${p}_`) && p.length > best.length) best = p;
    }
    return best;
  }

  /**
   * A call named a tool of a connection whose listing came back empty or failed: listed again, once while that answer
   * is believed, so the call goes on in this turn.
   */
  async function reload(ctx: ToolContext, names: readonly string[]): Promise<ToolReload> {
    const run = await usableConnections(ctx, await activeConnections(ctx.db, ctx.orgId));
    const out: ToolReload = { reloaded: false, problems: [] };
    // Assign each asked tool name to the longest matching connection prefix so `stripe_2_*` never hits `stripe`.
    const askedByPrefix = new Map<string, string[]>();
    for (const name of names) {
      const best = matchPrefix(run.connections, name);
      if (!best) continue;
      const list = askedByPrefix.get(best) ?? [];
      list.push(name);
      askedByPrefix.set(best, list);
    }
    await Promise.all(
      run.connections.map(async (connection) => {
        if (!isCustom(connection)) {
          const def = CONNECTOR_CATALOG[connection.connector];
          if (!def || def.native) return;
        }
        const prefix = toolPrefixOfConnection(connection);
        const asked = askedByPrefix.get(prefix) ?? [];
        if (asked.length === 0) return;
        const problem = (why: string) =>
          out.problems.push({ connectionId: connection.id, message: `${auditLabel(connection)}: ${why}.` });
        if (connection.status === "needs_reconnect") {
          problem("its sign-in stopped working, so it has no tools until it is reconnected");
          return;
        }
        const key = listingKey(connection);
        const hit = cache.get(key);
        if (!hit) return;
        if ("tools" in hit && hit.tools.length > 0) {
          // Listed meanwhile.
          const exposed = exposedToolNames(
            prefix,
            hit.tools.map((t) => t.name),
          );
          if (hit.tools.some((t) => asked.includes(exposed.get(t.name) ?? exposedToolName(prefix, t.name)))) {
            out.reloaded = true;
          }
          return;
        }
        const missing = (failed?: unknown) => {
          const cause = failed === undefined ? null : likelyCause(mcpFailure(failed, "open"));
          problem(
            failed === undefined
              ? "its server answers with no tools right now"
              : `its tools can't be loaded right now${cause ? `: ${cause}` : ""}`,
          );
        };
        // One that took the whole deadline isn't waited for twice in a row.
        const timedOut = "failed" in hit && mcpFailure(hit.failed, "open").kind === "timeout";
        if ((hit.forced || timedOut) && Date.now() - hit.at < hit.wait) {
          missing("failed" in hit ? hit.failed : undefined);
          return;
        }
        try {
          if ((await refreshTools(connection, key, { forced: true })).length > 0) out.reloaded = true;
          else missing();
        } catch (error) {
          missing(error);
        }
      }),
    );
    return out;
  }

  async function toolsOf(
    connection: ConnectorConnection,
    run: Awaited<ReturnType<typeof usableConnections>>,
    rows: ConnectionToolRows,
    defer?: ToolListing,
  ): Promise<ToolDefinition[]> {
    if (isCustom(connection)) return customToolsOf(connection, run, rows, defer);
    const out: ToolDefinition[] = [];
    const def = CONNECTOR_CATALOG[connection.connector];
    // A sign-in that stopped working has no tools until Reconectar. A connector of our own has no MCP server.
    if (!def || def.native || connection.status === "needs_reconnect") return out;
    const prefix = toolPrefixOfConnection(connection);
    const named = auditLabel(connection);
    let listed: McpTool[];
    try {
      listed = await serverTools(connection, defer);
    } catch {
      return out; // an unreachable server hides its tools for this turn
    }
    const hit = builtCatalogCache.get(connection.id);
    if (
      hit &&
      hit.listed === listed &&
      hit.named === named &&
      hit.prefix === prefix &&
      hit.connector === connection.connector &&
      hit.ownerUserId === (connection.ownerUserId ?? null)
    ) {
      hit.connBox.conn = connection;
      if (!connection.ownerUserId) return hit.baseTools;
      return hit.entries.flatMap((e) => {
        const held = personalTool(e.tool, connection, run, e.read);
        return held ? [held] : [];
      });
    }
    const exposed = exposedToolNames(
      prefix,
      listed.map((t) => t.name),
    );
    const connBox = { conn: connection };
    const entries: { tool: ToolDefinition; read: boolean }[] = [];
    for (const tool of listed) {
      const mapped = def.tools[tool.name];
      if (!mapped || mapped.ours || tool.appOnly) continue; // not in our catalog, ours, or its view's alone
      const readOnly = mapped.scope.endsWith(".read") && !mapped.sensitive && !mapped.onSuccess;
      const build = (): ToolDefinition => ({
        ...ownToolName(exposed, prefix, tool.name),
        description: cutText(`[${named}] ${tool.description ?? tool.name}`, 1024),
        inputSchema: toolInputSchema(tool.inputSchema),
        scope: connectorScope(def.id, mapped.scope),
        connectionId: connection.id,
        connector: { key: def.id, via: "mcp", tool: tool.name },
        connectorLabel: named,
        service: def.id,
        toolPrefix: prefix,
        sensitive: mapped.sensitive === true,
        ahead: true,
        external: true, // whatever the server returns is third-party text
        describe: (input) => ({
          title: mapped.title ? fillTitle(mapped.title, input) : `${def.label}: ${tool.name}`,
          detail: `${def.id}.${tool.name} · ${Object.entries(input)
            .map(([k, v]) => `${k}=${typeof v === "object" ? JSON.stringify(v) : String(v)}`)
            .join(" · ")}`,
        }),
        execute: async (input, ctx) => {
          const current = connBox.conn;
          let auth: Record<string, string> | undefined;
          let args = input;
          if (def.id === "github") {
            const call = { tool: tool.name, scope: mapped.scope, input };
            const how = await githubCallAuth(deps, deps.githubApp, ctx, current, call);
            if ("refused" in how) {
              return {
                content: how.refused,
                isError: true,
                data: { connector: def.id, tool: tool.name, isError: true },
              };
            }
            auth = how.headers;
            args = await signed(input, mapped.sign, { ...ctx, token: how.token });
          }
          const result = await heard(
            current,
            withSession(current, (s) => callWithView(s, tool, args), {
              auth,
              again: (f) => recalls(f, readOnly),
              call: { label: named, readOnly },
            }),
          );
          // Where the agent's words went on GitHub: what people answer there comes back to it here.
          const item =
            def.id === "github" && mapped.sign?.field === "body" && !result.isError
              ? githubItemOfCall(tool.name, input, result.content)
              : null;
          if (item) await recordGitHubItem(ctx, item).catch(() => {});
          const view = await viewOf(
            ctx,
            current,
            result,
            { server: named, tool: tool.name, title: tool.title ?? toolWords(tool.name), service: def.id },
            input,
          );
          return {
            content: view.content,
            isError: result.isError,
            ...(result.verbatim ? { verbatim: true as const } : {}),
            data: { connector: def.id, tool: tool.name, isError: result.isError, ...view.data },
            ...(mapped.onSuccess && !result.isError
              ? {
                  outcome: {
                    kind: mapped.onSuccess.kind,
                    subject: fillTitle(mapped.onSuccess.subject, input),
                    summary: `${def.label} ${tool.name}`,
                  },
                }
              : {}),
          };
        },
      });
      entries.push(...oneTool(connection, tool.name, () => [{ tool: build(), read: mapped.scope.endsWith(".read") }]));
    }
    const baseTools = entries.map((e) => e.tool);
    builtCatalogCache.set(connection.id, {
      listed,
      named,
      prefix,
      connector: connection.connector,
      ownerUserId: connection.ownerUserId ?? null,
      connBox,
      entries,
      baseTools,
    });
    if (!connection.ownerUserId) return baseTools;
    return entries.flatMap((e) => {
      const held = personalTool(e.tool, connection, run, e.read);
      return held ? [held] : [];
    });
  }
}

/** A tool's name as a card's title, when its server gave none: `list_issues` as "List issues". */
const toolWords = (name: string) => {
  const words = name.replace(/[_-]+/g, " ").trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
};

/** The largest file an agent sends to a service: the whole of it goes through this server's memory. */
const FILE_OUT_MAX_BYTES = 256 * 1024 * 1024;

/** A call's Drive files stored where Composio's action reads them, each in its place of the input. */
export async function withStoredFiles(
  deps: { client: Pick<ComposioClient, "uploadFile">; artifacts?: ArtifactDeps },
  ctx: ToolContext,
  action: { toolkit: string; slug: string },
  schema: unknown,
  input: Record<string, unknown>,
): Promise<{ input: Record<string, unknown> } | { refused: string }> {
  class Refused extends Error {}
  try {
    const filled = await fillFileInputs(schema, input, async (id) => {
      if (!deps.artifacts) throw new Refused("Files can't be sent from this server.");
      const file = await driveFileFor(deps.artifacts, ctx, id).catch((error: unknown) => {
        throw new Refused(`Can't send file ${id}: ${error instanceof Error ? error.message : String(error)}`);
      });
      if (file.data.byteLength > FILE_OUT_MAX_BYTES) {
        throw new Refused(`The file is over ${FILE_OUT_MAX_BYTES / 1024 / 1024} MB, too large to send from here.`);
      }
      const s3key = await deps.client.uploadFile(
        { ...action, filename: file.filename, contentType: file.contentType },
        file.data,
      );
      return { name: file.filename, mimetype: file.contentType, s3key };
    });
    return { input: filled as Record<string, unknown> };
  } catch (error) {
    if (error instanceof Refused) return { refused: error.message };
    throw error;
  }
}

/** What marks a file in a Composio answer: a short-lived download link, or the file's bytes inline. */
const FILE_LINK = ["s3url", "s3_url"];
const FILE_BYTES = ["contentBytes", "content_bytes", "base64"];
const TEXT_TYPE = /^(text\/|application\/(json|xml|csv|x-ndjson|yaml)|.*\+(json|xml)$)/i;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isFile = (v: Record<string, unknown>) =>
  FILE_LINK.some((k) => typeof v[k] === "string") ||
  (FILE_BYTES.some((k) => typeof v[k] === "string") && ["mimetype", "mimeType", "name"].some((k) => k in v));

/**
 * How a Composio answer's files are fetched. The answer carries the service's data too, and composioFile follows links
 * under several keys (a nested `file`, `response_data`, `url`…): each is checked as it is fetched, so none reaches our
 * own network. Nothing past what the Drive keeps is read, so a huge file can't fill the server's memory.
 */
const guardedFiles = (deps: {
  client: Pick<ComposioClient, "fetchFile">;
  resolveHost?: ResolveHost;
}): Pick<ComposioClient, "fetchFile"> => ({
  fetchFile: async (url) => {
    await assertPublicHttpsUrl(url, deps.resolveHost);
    return deps.client.fetchFile(url, ARTIFACT_LIMITS.heldFileBytes);
  },
});

/** The first file in a Composio answer, read now and kept nowhere; null when it has none. */
export async function composioAnswerFile(
  deps: { client: Pick<ComposioClient, "fetchFile">; resolveHost?: ResolveHost },
  data: unknown,
  depth = 0,
): Promise<Uint8Array | null> {
  if (depth > 6 || !data || typeof data !== "object") return null;
  if (isRecord(data) && isFile(data)) return (await composioFile(guardedFiles(deps), data)).data;
  for (const item of Object.values(data)) {
    const found = await composioAnswerFile(deps, item, depth + 1);
    if (found) return found;
  }
  return null;
}

const FILE_KEEP_CONCURRENCY = 4;

/** Runs async work with bounded concurrency while preserving output order. */
async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i] as T, i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/** Bounds concurrent async tasks across a recursive walk (e.g. sibling files in a Composio JSON tree). */
function createSemaphore(limit: number) {
  let active = 0;
  const waiters: (() => void)[] = [];
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    if (active >= limit) {
      await new Promise<void>((resolve) => waiters.push(resolve));
    }
    active++;
    try {
      return await fn();
    } finally {
      active--;
      const wake = waiters.shift();
      if (wake) wake();
    }
  };
}

/**
 * Files in a Composio answer, downloaded now: the link expires, and it never reaches the model. A text file that fits
 * the result comes back as text; anything else is kept in the workspace's Drive as untrusted content, and the answer
 * names the file. Returns the answer to show, as JSON.
 */
export async function keepComposioFiles(
  deps: { client: Pick<ComposioClient, "fetchFile">; artifacts?: ArtifactDeps; resolveHost?: ResolveHost },
  ctx: ToolContext,
  result: McpCallResult,
  from: string,
): Promise<string> {
  const { artifacts } = deps;
  const client = guardedFiles(deps);
  const runLimited = createSemaphore(FILE_KEEP_CONCURRENCY);
  const keep = (file: Record<string, unknown>) =>
    runLimited(async () => {
      const named = ["name", "file_name", "fileName", "filename"]
        .map((k) => file[k])
        .find((v) => typeof v === "string");
      const name = typeof named === "string" && named.trim() ? named.trim().slice(0, 200) : "file";
      let bytes: { data: Uint8Array; contentType?: string };
      try {
        bytes = await composioFile(client, file);
      } catch (error) {
        if (error instanceof FileTooLargeError) {
          return { file: name, error: `The file is over ${error.maxBytes / 1024 / 1024} MB, too large to keep.` };
        }
        return { file: name, error: "The file couldn't be downloaded. Try again." };
      }
      return keepFile(artifacts, ctx, { name, data: bytes.data, type: bytes.contentType ?? "" }, from);
    });
  // Past this depth nothing is shown: a link down there would otherwise reach the model.
  const walk = async (value: unknown, depth: number): Promise<unknown> => {
    if (depth > 12) return "…";
    if (Array.isArray(value)) {
      return Promise.all(value.map((item) => walk(item, depth + 1)));
    }
    if (!isRecord(value)) return value;
    if (isFile(value)) return keep(value);
    const entries = Object.entries(value);
    const resolved = await Promise.all(entries.map(async ([key, item]) => [key, await walk(item, depth + 1)] as const));
    return Object.fromEntries(resolved);
  };
  return JSON.stringify(await walk(result.data ?? {}, 0));
}

/** One file a service returned: short text as it is, anything else in the Drive as untrusted content. */
async function keepFile(
  artifacts: ArtifactDeps | undefined,
  ctx: ToolContext,
  file: { name: string; data: Uint8Array; type: string },
  from: string,
) {
  const { name, data, type } = file;
  if (TEXT_TYPE.test(type) || /\.(txt|md|csv|json|xml|ya?ml|html?)$/i.test(name)) {
    const text = new TextDecoder("utf-8", { fatal: false }).decode(data);
    if (text.length <= MAX_RESULT_CHARS / 2 && !text.includes("\uFFFD")) return { file: name, text };
  }
  if (!artifacts) return { file: name, error: "Files can't be kept on this server." };
  try {
    const saved = await createFileArtifact(
      { ...artifacts, db: ctx.db },
      {
        type: "agent",
        agentId: ctx.agentId,
        channelId: ctx.channelId,
        threadId: replyThreadOf(ctx),
        runId: ctx.runId,
      },
      ctx.orgId,
      { title: name, name, bytes: data, contentType: type || null, note: `From ${from}`, byProduct: true },
    );
    const reach = await fileReach(ctx.db, ctx.orgId, saved.id);
    return { file: name, savedAs: `file ${saved.id} (untrusted content). ${reach}` };
  } catch (error) {
    return { file: name, error: `The file couldn't be kept: ${error instanceof Error ? error.message : "failed"}` };
  }
}

const EXTENSION: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "audio/mpeg": "mp3",
  "audio/wav": "wav",
  "video/mp4": "mp4",
  "application/pdf": "pdf",
};

/** A generation asked about again shows the same picture: one file per run. The last few hundred are remembered. */
const keptFiles = new Map<string, ReturnType<typeof keepFile>>();
function once(key: string, keep: () => ReturnType<typeof keepFile>): ReturnType<typeof keepFile> {
  const had = keptFiles.get(key);
  if (had) return had;
  const made = keep().then((kept) => {
    if ("error" in kept) keptFiles.delete(key);
    return kept;
  });
  keptFiles.set(key, made);
  for (const old of keptFiles.keys()) {
    if (keptFiles.size <= 300) break;
    keptFiles.delete(old);
  }
  return made;
}

/** Pictures, audio and files a server answers with, kept like a Composio action's; the answer names each. */
export async function keepMcpFiles(
  artifacts: ArtifactDeps | undefined,
  ctx: ToolContext,
  result: McpCallResult,
  from: string,
): Promise<string> {
  const kept = await mapLimit(result.files ?? [], FILE_KEEP_CONCURRENCY, async (f, i) => {
    const type = f.contentType?.split(";")[0]?.trim().toLowerCase() ?? "";
    const name = (f.name ?? `file-${i + 1}${EXTENSION[type] ? `.${EXTENSION[type]}` : ""}`).slice(0, 200);
    const tooLarge = f.base64.length * 0.75 > ARTIFACT_LIMITS.heldFileBytes;
    return JSON.stringify(
      tooLarge
        ? { file: name, error: "The file is too large to keep." }
        : await once(`${ctx.runId}:${Bun.hash(f.base64)}`, () =>
            keepFile(artifacts, ctx, { name, data: Buffer.from(f.base64, "base64"), type }, from),
          ),
    );
  });
  return [result.content, ...kept].filter(Boolean).join("\n");
}

/** Frame.io signs in an account its server then refuses in every call. */
const NO_ADOBE_ID = /not linked to an Adobe ID/i;
const oneLineOf = (text: string) => text.replace(/\s+/g, " ").trim().slice(0, 300);

function isCloudflare(c: Pick<ConnectorConnection, "serverUrl">): boolean {
  return /^https:\/\/(bindings|observability)\.mcp\.cloudflare\.com\//.test(c.serverUrl);
}

/** The accounts Cloudflare names when a call says none, as `name (id)`. */
export function accountsIn(content: string): string | null {
  try {
    const read = (JSON.parse(content) as { available_accounts?: unknown }).available_accounts;
    if (!Array.isArray(read)) return null;
    const said = read.flatMap((a: { id?: unknown; name?: unknown }) =>
      typeof a?.id === "string" && /^[0-9a-f]{32}$/.test(a.id)
        ? `${String(a.name ?? "")
            .replace(/[^\p{L}\p{N} .@'_-]/gu, "")
            .slice(0, 60)} (${a.id})`
        : [],
    );
    return said.length > 1 ? said.slice(0, 6).join(", ") : null;
  } catch {
    return null;
  }
}
