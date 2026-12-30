import { createMemoryRateLimiter, type KeyWrapper, type RateLimiter, redactCommon } from "@dougbot/adapters";
import { and, type Database, eq, schema } from "@dougbot/db";
import { getAgent } from "../agents";
import { type ArtifactActor, type ArtifactDeps, fileBytesOf } from "../artifacts";
import { recordAudit } from "../audit";
import { actingFor } from "../audit-chain";
import { connectorKeyOf, countToolCall } from "../connector-usage";
import { CONNECTOR_CATALOG, connectorScope } from "../connectors/catalog";
import { actionLevel, openEnded } from "../connectors/classify";
import { type ComposioConnectors, composioServiceOf } from "../connectors/composio";
import {
  activeConnections,
  type ConnectionSecret,
  type ConnectorConnection,
  type ConnectorDeps,
  connectionSecret,
  type OAuthApps,
  openConnectionSecret,
  secretHeaders,
  toolPrefixOfConnection,
} from "../connectors/connections";
import { COMPOSIO_ANY_ACTION, COMPOSIO_EXECUTOR, classifiedTools, customScope, isCustom } from "../connectors/custom";
import { connectOverHttp, exposedToolName, type McpConnect, type McpSession } from "../connectors/mcp";
import { nativeCallCapped } from "../connectors/native";
import { oauthCovers } from "../connectors/native/oauth-scopes";
import { NATIVE_SERVICES } from "../connectors/native/services";
import { type NativeCall, NativeError } from "../connectors/native/types";
import { composioAction } from "../connectors/presets";
import { sha256 } from "../crypto";
import { asksForAccess, catalogEntryOf, getDataCatalog, maskCatalogResult, masksResults } from "../data-catalog";
import {
  formatGuardrailPauseMessage,
  GUARDRAIL_AUDIT_ACTIONS,
  getGuardrailsConfig,
  guardrailPauseOf,
} from "../guardrails";
import { matchesMandatoryApproval, scanDlpInput, shouldScanToolForDlp } from "../guardrails-dlp";
import type { ResolveHost } from "../net-guard";
import { can, requirePermission } from "../organizations";
import { standingRefusal } from "../standing";
import { carriesCredential, maskValues, redactCredentials } from "../tool-detail";
import { checkToolCall } from "../tools/checks";
import { destinationBlock, isSensitive } from "../tools/gateway";
import { validateJson } from "../tools/json-schema";
import { approvalsLevelOf } from "../tools/run-policy";
import { ALL_TOOLS, grantedScopeKeys, grantKey, isAllowed, isPrivateConnectorScope, toolAccess } from "../tools/scopes";
import type { ToolContext } from "../tools/types";
import { withoutPlainBasic } from "./scan";
import { getLocalApp } from "./service";
import {
  LOCAL_APP_STATE_BYTES,
  LOCAL_APP_STATE_KEYS_MAX,
  type LocalAppRpcRequest,
  type LocalAppRpcResult,
  type LocalAppView,
  parseDeclaredConnectorUses,
} from "./types";

const { localAppStates } = schema;

/**
 * Secure server-side RPC bridge for installed Mini-Apps (docs/adr/doug-0133-mini-apps.md).
 * Adapted from OpenMausBot (`server/routes/bot-page-rpc.ts` & `server/connector-gate.ts`,
 * Copyright 2026 Milind Soni and OpenMausBot contributors, Apache-2.0).
 */

export const RPC_ARGS_MAX_BYTES = 16 * 1024;
export const RPC_RESULT_MAX_BYTES = 64 * 1024;
export const RPC_TIMEOUT_MS = 20_000;
export const RPC_PER_APP_PER_MIN = 60;
export const RPC_PER_CONNECTOR_PER_MIN = 30;
const RPC_WINDOW_MS = 60_000;
const STATE_KEY = /^[A-Za-z0-9_.:-]{1,64}$/;
const SECRET_NAME =
  /password|passwd|senha|contrase|secret|api[_-]?key|(access|auth)[_-]?token|cvv|cvc|card[_-]?number|cart[aã]o|tarjeta/i;
/** A number under one of these names is a code of its own, unlike a count or a score. */
const SECRET_NUMBER_NAME = /password|passwd|senha|contrase|cvv|cvc|card[_-]?number/i;
const MASK_MIN = 8;
const NO_ID = "00000000-0000-0000-0000-000000000000";

const fallbackLimiter = createMemoryRateLimiter();

function textsOf(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) for (const item of value) textsOf(item, out);
  else if (value && typeof value === "object") for (const item of Object.values(value)) textsOf(item, out);
  return out;
}

function numberOf(value: unknown): boolean {
  if (typeof value === "number") return Math.abs(value) >= 100;
  if (Array.isArray(value)) return value.some(numberOf);
  return !!value && typeof value === "object" && Object.values(value).some(numberOf);
}

export function appValueHoldsSecret(key: string, value: unknown): boolean {
  if (SECRET_NUMBER_NAME.test(key) && numberOf(value)) return true;
  if (SECRET_NAME.test(key) && textsOf(value).some((t) => t.trim() !== "")) return true;
  if (carriesCredential(value)) return true;
  return textsOf(value)
    .map(withoutPlainBasic)
    .some((t) => redactCommon(t) !== t || redactCredentials(t) !== t);
}

function cleanText(text: string, secrets: readonly string[]): string {
  return maskValues(redactCredentials(redactCommon(text)), secrets);
}

/** Strips credential shapes/values and caps serialized result payloads to `maxBytes`. */
export function fitResult(value: unknown, secrets: readonly string[] = [], maxBytes = RPC_RESULT_MAX_BYTES): unknown {
  const sanitize = (v: unknown): unknown => {
    if (typeof v === "string") return cleanText(v, secrets);
    if (Array.isArray(v)) return v.map(sanitize);
    if (v && typeof v === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, val] of Object.entries(v)) out[k] = sanitize(val);
      return out;
    }
    return v;
  };

  let sanitized = sanitize(value);
  const encoded = JSON.stringify(sanitized) ?? "null";
  if (Buffer.byteLength(encoded, "utf8") <= maxBytes) return sanitized;

  if (typeof sanitized === "string") {
    const budget = Math.max(256, maxBytes - 64);
    return { text: sanitized.slice(0, budget), truncated: true };
  }
  if (Array.isArray(sanitized)) {
    const kept: unknown[] = [];
    for (const item of sanitized) {
      kept.push(item);
      if (Buffer.byteLength(JSON.stringify({ items: kept, truncated: true }), "utf8") > maxBytes) {
        kept.pop();
        break;
      }
    }
    return { items: kept, truncated: true, total: sanitized.length };
  }
  sanitized = { preview: cleanText(encoded.slice(0, Math.max(512, maxBytes - 128)), secrets), truncated: true };
  return sanitized;
}

function collectSecrets(secret: ConnectionSecret | null, headers: Record<string, string>): string[] {
  const list = new Set<string>();
  const add = (val: string | undefined) => {
    if (!val || val.length < MASK_MIN) return;
    list.add(val);
    const json = JSON.stringify(val).slice(1, -1);
    list.add(json);
    list.add(json.replaceAll("/", "\\/"));
  };
  if (secret) {
    add(secret.apiKey);
    add(secret.accessToken);
    add(secret.refreshToken);
    add(secret.webhookSecret);
    for (const v of Object.values(secret.headers ?? {})) add(v);
  }
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === "authorization" && v.includes(" ")) {
      add(v);
      add(v.slice(v.indexOf(" ") + 1));
    } else {
      add(v);
    }
  }
  return [...list];
}

export interface LocalAppRpcDeps {
  db: Database;
  keyWrappers: KeyWrapper[];
  oauthApps?: OAuthApps;
  publicUrl: string;
  http?: typeof fetch;
  resolveHost?: ResolveHost;
  connect?: McpConnect;
  composio?: ComposioConnectors | null;
  rateLimiter?: RateLimiter;
  artifacts?: ArtifactDeps;
  /** Calls a workspace may make per month (UTC) by connector, as the agents' (`createNativeConnectorToolSource`). */
  monthlyCaps?: Record<string, number>;
}

const err = (code: Extract<LocalAppRpcResult, { ok: false }>["error"]["code"], message: string): LocalAppRpcResult => ({
  ok: false,
  error: { code, message },
});

/** What a page does is its author's: opening a colleague's, or one with no agent behind it, lends it no own account. */
const lendsOwnAccount = (app: LocalAppView, userId: string) => app.agentId !== null && app.ownerUserId === userId;

/** Who wrote what the page does: its agent, or the person who saved their own page. */
function authorOf(app: LocalAppView): ArtifactActor | null {
  if (app.agentId) return { type: "agent", agentId: app.agentId, channelId: app.channelId ?? NO_ID };
  return app.ownerUserId ? { type: "person", userId: app.ownerUserId } : null;
}

/** The team's connections and this person's own, never another's. The team's come first where theirs can't serve. */
function visibleConnections(all: ConnectorConnection[], userId: string, app: LocalAppView): ConnectorConnection[] {
  const visible = all.filter((c) => c.ownerUserId === null || c.ownerUserId === userId);
  if (lendsOwnAccount(app, userId)) return visible;
  return [...visible.filter((c) => !c.ownerUserId), ...visible.filter((c) => c.ownerUserId)];
}

function matchConnection(connections: ConnectorConnection[], ref: string): ConnectorConnection | null {
  const needle = ref.toLowerCase();
  // Prefer an exact connection id match, then exact catalog/connector slug, then toolPrefix.
  const active = connections.filter((c) => c.status !== "needs_reconnect");
  return (
    active.find((c) => c.id.toLowerCase() === needle) ??
    active.find((c) => c.connector.toLowerCase() === needle) ??
    active.find((c) => toolPrefixOfConnection(c).toLowerCase() === needle) ??
    null
  );
}

type RpcTool =
  /** What the agents' gate knows of it: the scope it needs and the names an agent's grants say. */
  | { level: "read" | "write"; scope: string; name: string; sharedName: string }
  | { level: "sensitive" }
  /** Not a tool anyone here may use: unreviewed, turned off, no longer listed, or outside our catalog. */
  | { level: "unavailable" };

/**
 * A connection's tool as a mini-app may call it, by the same facts the agents' tool sources read
 * (`connectors/mcp.ts`, `connectors/native`). Nothing is guessed from a name: a tool nobody classified isn't one.
 */
async function rpcToolOf(db: Database, connection: ConnectorConnection, toolName: string): Promise<RpcTool> {
  const custom = isCustom(connection);
  const def = custom ? undefined : CONNECTOR_CATALOG[connection.connector];
  let access: "read" | "write";
  let scope: string;
  let asks: boolean;

  if (custom) {
    const row = (await classifiedTools(db, connection.id)).find((t) => t.name === toolName);
    if (!row) return { level: "unavailable" };
    const composio = composioServiceOf(connection.serverUrl);
    const action = composio && composioAction(composio.way, toolName);
    access = row.access === "read" ? "read" : "write";
    scope = customScope(connection.id, access);
    asks =
      row.access === "approval" ||
      row.sensitive ||
      toolName === COMPOSIO_EXECUTOR ||
      COMPOSIO_ANY_ACTION.has(toolName) ||
      // Our rules for a Composio action as they are now, not only as its row stored them at the last sync.
      (!!action &&
        (actionLevel(action) === "sensitive" ||
          [...(composio.way.ask ?? []), ...(composio.way.drafts ?? [])].includes(action)));
  } else {
    const mapped = def && Object.hasOwn(def.tools, toolName) ? def.tools[toolName] : undefined;
    // A tool of ours on a vendor's server (`git_clone`) is served to agents by other means, never asked of the vendor.
    if (!def || !mapped || (mapped.ours && !def.native)) return { level: "unavailable" };
    access = mapped.scope.endsWith(".read") ? "read" : "write";
    scope = connectorScope(def.id, mapped.scope);
    asks = mapped.sensitive === true || mapped.drafts === true || mapped.askAlways === true;
  }

  const prefix = toolPrefixOfConnection(connection);
  const sharedName = exposedToolName(def?.native ? prefix.replace(/-/g, "_") : prefix, toolName);
  if (asks || openEnded(toolName) || isSensitive({ name: sharedName, scope })) return { level: "sensitive" };
  // The name it has when another tool of the connection would share it (`exposedToolNames`).
  const name = `${sharedName.slice(0, 57)}_${sha256(toolName).slice(0, 6)}`;
  return { level: access, scope, name, sharedName };
}

/** Whether this app may use the connection's tool for this person: by its agent's grants, or as a person's own page. */
async function appMayUse(
  db: Database,
  orgId: string,
  userId: string,
  app: LocalAppView,
  connection: ConnectorConnection,
  tool: Extract<RpcTool, { level: "read" | "write" }>,
): Promise<boolean> {
  if (connection.ownerUserId && !lendsOwnAccount(app, userId)) return false;
  if (!app.agentId) {
    // No agent's grant covers a person's own page: whoever manages the team's connections may put them on theirs.
    // The team's mailbox always needs an agent's grant.
    if (!app.ownerUserId || isPrivateConnectorScope(tool.scope)) return false;
    const author = await requirePermission(db, app.ownerUserId, orgId, "read").catch(() => null);
    return !!author && can(author, "manage_connectors");
  }
  const agent = await getAgent(db, orgId, app.agentId);
  if (!agent || agent.archivedAt) return false;
  const granted = await grantedScopeKeys(db, orgId, agent.id);
  // "All tools" never covers someone's personal connection: only the grants on it count (ADR 0099 addendum).
  const keys = connection.ownerUserId ? new Set([...granted].filter((k) => k !== grantKey(null, ALL_TOOLS))) : granted;
  const { name, sharedName, scope } = tool;
  return isAllowed(toolAccess(keys, { name, sharedName, scope, connectionId: connection.id }));
}

/**
 * The workspace's own rules on a call, as the Tool Gateway applies them (`tools/gateway.ts`): its standing and pause,
 * the domains and recipients it allows, DLP, the calls a person approves and an agent's repositories. A mini-app has
 * no card to ask on, so a call that waits for a person is refused. Answers the arguments that may go out.
 */
async function workspaceRules(
  deps: LocalAppRpcDeps,
  userId: string,
  orgId: string,
  app: LocalAppView,
  connection: ConnectorConnection,
  toolName: string,
  tool: Extract<RpcTool, { level: "read" | "write" }>,
  args: Record<string, unknown>,
): Promise<{ args: Record<string, unknown> } | { refused: LocalAppRpcResult }> {
  const { db } = deps;
  const held = await standingRefusal(db, orgId, app.agentId);
  if (held) return { refused: err("forbidden", held.message) };
  const rules = await getGuardrailsConfig(db, orgId);
  const paused = guardrailPauseOf(rules, { agentId: app.agentId ?? undefined, personWaiting: true });
  if (paused) return { refused: err("forbidden", formatGuardrailPauseMessage(paused)) };

  const called = { name: tool.sharedName, scope: tool.scope, connectionId: connection.id };
  const destination = destinationBlock(rules, called, args);
  if (destination) return { refused: err("forbidden", destination.content) };

  const waits = (why: string) => ({
    refused: err("sensitive_tool_refused", `${why} A mini-app can't ask for it: ask an agent instead.`),
  });
  if (tool.level === "write" && app.agentId && (await approvalsLevelOf(db, orgId, app.agentId)) === "always")
    return waits("This agent asks a person before every change.");
  const connector = { slug: connection.connector, tool: toolName };
  const mandatory = matchesMandatoryApproval({ ...called, connector }, args, rules.requireApproval);
  if (mandatory.matched) return waits(`The workspace requires a person's approval for this (${mandatory.matchedBy}).`);
  if (asksForAccess(catalogEntryOf(await getDataCatalog(db, orgId), connection.id)))
    return waits("The workspace's data catalog classifies this source as sensitive: a person approves every access.");
  const check = await checkToolCall(called, args, syntheticToolContext(deps, orgId, app));
  if (!check.ok) return { refused: err("agent_denied", check.message) };

  if (rules.dlp.mode === "off" || !shouldScanToolForDlp(called, rules.dlp.scope, tool.level === "write"))
    return { args };
  const scan = scanDlpInput(args, rules.dlp);
  if (!scan.matched) return { args };
  await recordAudit(db, {
    orgId,
    ...actingFor(userId),
    action: GUARDRAIL_AUDIT_ACTIONS.dlpDetected,
    target: { type: "local_app", id: app.id },
    details: { tool: tool.sharedName, dlp: { action: rules.dlp.mode, findings: scan.findings } },
  }).catch(() => {});
  if (rules.dlp.mode === "approve") return waits("The workspace's DLP policy asks a person first.");
  if (rules.dlp.mode === "block")
    return { refused: err("forbidden", "Blocked by the workspace's DLP policy: sensitive data detected.") };
  return { args: rules.dlp.mode === "redact" ? scan.redactedInput : args };
}

/** What a source the data catalog classifies answers, its personal data masked as an agent would read it. */
async function maskedAnswer(db: Database, orgId: string, connectionId: string, value: unknown): Promise<unknown> {
  const entry = catalogEntryOf(await getDataCatalog(db, orgId), connectionId);
  if (!masksResults(entry)) return value;
  if (typeof value === "string") return (await maskCatalogResult(db, orgId, entry, value)).text;
  const { text, findings } = await maskCatalogResult(db, orgId, entry, JSON.stringify(value) ?? "null");
  if (findings.length === 0) return value;
  try {
    return JSON.parse(text);
  } catch {
    // A number was masked, so what is left is no longer JSON.
    return text;
  }
}

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("RPC call timed out")), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function syntheticToolContext(deps: LocalAppRpcDeps, orgId: string, app: LocalAppView): ToolContext {
  return {
    db: deps.db,
    orgId,
    agentId: app.agentId ?? NO_ID,
    runId: NO_ID,
    channelId: app.channelId ?? NO_ID,
    threadRootId: app.threadId ?? NO_ID,
    triggerMessageId: NO_ID,
  };
}

/**
 * Executes a sandboxed Mini-App RPC request safely on the server.
 * Credentials/tokens never leave the server; writes require frame engagement; sensitive tools are refused.
 */
export async function runLocalAppRpc(
  deps: LocalAppRpcDeps,
  userId: string,
  orgId: string,
  appId: string,
  req: LocalAppRpcRequest,
): Promise<LocalAppRpcResult> {
  const app = await getLocalApp({ db: deps.db, artifacts: deps.artifacts }, userId, orgId, appId);
  if (app.sample) {
    return err("forbidden", "Starter sample apps cannot access workspace data or connectors");
  }

  const limiter = deps.rateLimiter ?? fallbackLimiter;
  const appLimit = await limiter.consume(`local_app_rpc:${orgId}:${userId}:${appId}`, {
    limit: RPC_PER_APP_PER_MIN,
    windowMs: RPC_WINDOW_MS,
  });
  if (!appLimit.allowed) {
    return err("rate_limited", "Too many requests from this mini-app. Wait a moment and try again.");
  }

  const params = req.params ?? {};
  if (typeof params !== "object" || params === null || Array.isArray(params)) {
    return err("invalid_request", "RPC params must be a JSON object");
  }
  if (Buffer.byteLength(JSON.stringify(params), "utf8") > RPC_ARGS_MAX_BYTES) {
    return err("invalid_request", "RPC arguments exceed size limit");
  }

  switch (req.method.replace(/^doug\//, "dougbot/")) {
    case "dougbot/state/get": {
      const key = typeof params.key === "string" ? params.key : "";
      if (!STATE_KEY.test(key)) return err("invalid_request", "Invalid state key");
      const [row] = await deps.db
        .select({ value: localAppStates.value })
        .from(localAppStates)
        .where(
          and(
            eq(localAppStates.orgId, orgId),
            eq(localAppStates.appId, appId),
            eq(localAppStates.userId, userId),
            eq(localAppStates.key, key),
          ),
        );
      return { ok: true, result: { value: row?.value ?? null } };
    }

    case "dougbot/state/keys": {
      const rows = await deps.db
        .select({ key: localAppStates.key })
        .from(localAppStates)
        .where(
          and(eq(localAppStates.orgId, orgId), eq(localAppStates.appId, appId), eq(localAppStates.userId, userId)),
        );
      return { ok: true, result: { keys: rows.map((r) => r.key).sort() } };
    }

    case "dougbot/state/delete":
    case "dougbot/state/set": {
      const key = typeof params.key === "string" ? params.key : "";
      if (!STATE_KEY.test(key)) return err("invalid_request", "Invalid state key");
      const value = req.method.endsWith("/delete") ? null : params.value;
      if (value === undefined || value === null) {
        await deps.db
          .delete(localAppStates)
          .where(
            and(
              eq(localAppStates.orgId, orgId),
              eq(localAppStates.appId, appId),
              eq(localAppStates.userId, userId),
              eq(localAppStates.key, key),
            ),
          );
        return { ok: true, result: { key, removed: true } };
      }
      if (appValueHoldsSecret(key, value)) {
        return err("secret_refused", "Mini-app state cannot store passwords, API keys, or tokens");
      }
      const existing = await deps.db
        .select({ key: localAppStates.key, value: localAppStates.value })
        .from(localAppStates)
        .where(
          and(eq(localAppStates.orgId, orgId), eq(localAppStates.appId, appId), eq(localAppStates.userId, userId)),
        );
      const nextMap: Record<string, unknown> = Object.fromEntries(existing.map((r) => [r.key, r.value]));
      nextMap[key] = value;
      if (Object.keys(nextMap).length > LOCAL_APP_STATE_KEYS_MAX) {
        return err("invalid_request", `Mini-app state is limited to ${LOCAL_APP_STATE_KEYS_MAX} keys`);
      }
      if (Buffer.byteLength(JSON.stringify(nextMap), "utf8") > LOCAL_APP_STATE_BYTES) {
        return err("invalid_request", "Mini-app state storage limit exceeded");
      }
      await deps.db
        .insert(localAppStates)
        .values({ orgId, appId, userId, key, value, updatedAt: new Date() })
        .onConflictDoUpdate({
          target: [localAppStates.orgId, localAppStates.appId, localAppStates.userId, localAppStates.key],
          set: { value, updatedAt: new Date() },
        });
      return { ok: true, result: { key, saved: true } };
    }

    case "dougbot/connectors/list": {
      const declared = parseDeclaredConnectorUses(app.uses);
      const byRef = new Map<string, string[]>();
      for (const d of declared) {
        const list = byRef.get(d.connectorRef);
        if (list) list.push(d.toolName);
        else byRef.set(d.connectorRef, [d.toolName]);
      }
      const all = visibleConnections(await activeConnections(deps.db, orgId), userId, app);
      const connectors = [...byRef.entries()].map(([ref, tools]) => {
        const match = matchConnection(all, ref);
        const def = match ? CONNECTOR_CATALOG[match.connector] : CONNECTOR_CATALOG[ref];
        return {
          ref,
          label: match?.label ?? def?.label ?? ref,
          connector: match?.connector ?? ref,
          connected: Boolean(match),
          personal: Boolean(match?.ownerUserId),
          status: match ? match.status : "not_connected",
          tools,
        };
      });
      return { ok: true, result: { connectors } };
    }

    case "dougbot/connectors/call": {
      const connectorRef = typeof params.connector === "string" ? params.connector.trim().toLowerCase() : "";
      const toolName = typeof params.tool === "string" ? params.tool.trim() : "";
      let args =
        params.args === undefined
          ? {}
          : typeof params.args === "object" && params.args !== null && !Array.isArray(params.args)
            ? (params.args as Record<string, unknown>)
            : null;
      if (!connectorRef || !toolName || !args) {
        return err("invalid_request", "Provide connector, tool, and optional object args");
      }

      const declared = parseDeclaredConnectorUses(app.uses);
      const isDeclared = declared.some((d) => d.connectorRef === connectorRef && d.toolName === toolName);
      if (!isDeclared) {
        return err("tool_not_declared", `Tool ${connectorRef}:${toolName} is not declared by this mini-app`);
      }

      const all = visibleConnections(await activeConnections(deps.db, orgId), userId, app);
      const connection = matchConnection(all, connectorRef);
      if (!connection) {
        return err("not_connected", `No active connection available for ${connectorRef}`);
      }

      const tool = await rpcToolOf(deps.db, connection, toolName);
      if (tool.level === "unavailable") {
        return err("tool_unavailable", `Tool ${toolName} is not available on ${connectorRef}`);
      }
      if (tool.level === "sensitive") {
        return err(
          "sensitive_tool_refused",
          `Sensitive or approval-gated tool ${toolName} cannot be executed directly by a mini-app`,
        );
      }
      if (!(await appMayUse(deps.db, orgId, userId, app, connection, tool))) {
        return err("agent_denied", "This mini-app has no access to this connector tool");
      }
      if (tool.level === "write") {
        const membership = await requirePermission(deps.db, userId, orgId, "read");
        if (!can(membership, "post")) return err("forbidden", "Your role can't make changes from a mini-app");
        if (req.engaged !== true) {
          return err("engagement_required", `Click inside the mini-app before running write action ${toolName}`);
        }
      }

      const def = CONNECTOR_CATALOG[connection.connector];
      const nativeTool = def?.native ? NATIVE_SERVICES[connection.connector]?.tools[toolName] : undefined;
      if (nativeTool) {
        // Our own code reads these; a vendor's server checks its own. The page can send anything.
        const problems = validateJson(
          { type: "object", ...nativeTool.input, additionalProperties: false },
          args,
          "args",
        );
        if (problems.length > 0) return err("invalid_request", problems.join("; "));
      }
      const ruled = await workspaceRules(deps, userId, orgId, app, connection, toolName, tool, args);
      if ("refused" in ruled) return ruled.refused;
      args = ruled.args;

      const connLimit = await limiter.consume(`local_app_conn:${orgId}:${userId}:${connection.id}`, {
        limit: RPC_PER_CONNECTOR_PER_MIN,
        windowMs: RPC_WINDOW_MS,
      });
      if (!connLimit.allowed) {
        return err("rate_limited", "Connector call rate limit reached for this mini-app");
      }

      const connectorDeps: ConnectorDeps = {
        db: deps.db,
        keyWrappers: deps.keyWrappers,
        oauthApps: deps.oauthApps,
        publicUrl: deps.publicUrl,
        http: deps.http,
        resolveHost: deps.resolveHost,
        connect: deps.connect,
        composio: deps.composio,
      };

      const rawSecret = await openConnectionSecret(deps.keyWrappers, connection).catch(() => null);
      let secrets = collectSecrets(rawSecret, {});
      let result: LocalAppRpcResult;
      let costNanoUsd = 0;

      const masked = (value: unknown) => maskedAnswer(deps.db, orgId, connection.id, value);

      if (nativeTool) {
        if (!oauthCovers(connection, nativeTool.requiredOAuthScopes)) {
          result = err("forbidden", `${connection.label} is missing the required permission scope for ${toolName}`);
        } else {
          try {
            const secret = await connectionSecret(connectorDeps, connection);
            if (!secret) {
              result = err("not_connected", `${connection.label} needs reconnection`);
            } else {
              secrets = collectSecrets(secret, secretHeaders(secret, connection.serverUrl));
              const toolCtx = syntheticToolContext(deps, orgId, app);
              const call: NativeCall = {
                secret,
                connection: {
                  id: connection.id,
                  orgId: connection.orgId,
                  label: connection.label,
                  accountLabel: connection.accountLabel,
                  accountId: connection.accountId,
                  oauthScopes: connection.oauthScopes,
                },
                http: deps.http ?? fetch,
                db: deps.db,
                ctx: toolCtx,
                file: async (id) => {
                  if (!deps.artifacts) throw new NativeError("connector.failed", "Drive unavailable");
                  const files = { ...deps.artifacts, db: deps.db };
                  // The page's author chooses the file, so it must be one they could open too, not only the viewer.
                  const author = authorOf(app);
                  if (!author) throw new NativeError("connector.refused", "This mini-app can't send Drive files");
                  await fileBytesOf(files, author, orgId, id);
                  return fileBytesOf(files, { type: "person", userId }, orgId, id);
                },
              };
              const cap = deps.monthlyCaps?.[connection.connector] ?? 0;
              const capped = await nativeCallCapped(deps.db, connection, nativeTool, args, cap);
              if (capped) throw new NativeError("connector.capped", capped);
              const output = await withTimeout(nativeTool.run(args, call), RPC_TIMEOUT_MS);
              costNanoUsd = output.costNanoUsd ?? 0;
              result = output.isError
                ? err("upstream_error", cleanText(output.content, secrets))
                : { ok: true, result: fitResult(await masked(output.data ?? output.content), secrets) };
            }
          } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            result = err("upstream_error", cleanText(msg, secrets));
          }
        }
      } else {
        let session: McpSession | null = null;
        try {
          const freshSecret = await connectionSecret(connectorDeps, connection);
          const headers = freshSecret ? secretHeaders(freshSecret, connection.serverUrl) : {};
          secrets = collectSecrets(freshSecret, headers);
          const connect = deps.connect ?? connectOverHttp;
          session = await withTimeout(connect(connection, headers), RPC_TIMEOUT_MS);
          const callRes = await withTimeout(session.callTool(toolName, args), RPC_TIMEOUT_MS);
          if (callRes.isError) {
            result = err("upstream_error", cleanText(callRes.content, secrets));
          } else {
            let parsed: unknown = callRes.data ?? callRes.content;
            if (callRes.data === undefined && typeof callRes.content === "string") {
              try {
                parsed = JSON.parse(callRes.content);
              } catch {
                parsed = callRes.content;
              }
            }
            result = { ok: true, result: fitResult(await masked(parsed), secrets) };
          }
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          result = err("upstream_error", cleanText(msg, secrets));
        } finally {
          await session?.close().catch(() => {});
        }
      }

      if (!result.ok) result.error.message = String(await masked(result.error.message));

      // Counted as an agent's call is: the monthly cap and the budget read these rows.
      const composio = composioServiceOf(connection.serverUrl);
      await countToolCall(deps.db, {
        orgId,
        agentId: app.agentId ?? NO_ID,
        connector: {
          key: composio ? connectorKeyOf({ toolkit: composio.way.toolkit }) : connectorKeyOf(connection),
          via: nativeTool ? "native" : composio ? "composio" : "mcp",
          tool: toolName,
        },
        calls: 1,
        errors: result.ok ? 0 : 1,
        costNanoUsd,
      });

      await recordAudit(deps.db, {
        orgId,
        ...actingFor(userId),
        action: "local_app.rpc",
        target: { type: "local_app", id: appId },
        details: {
          connector: connection.connector,
          connectionId: connection.id,
          tool: toolName,
          ok: result.ok,
          ...(result.ok ? {} : { errorCode: result.error.code }),
        },
      }).catch(() => {});

      return result;
    }

    default:
      return err("unknown_method", `Unknown RPC method: ${req.method}`);
  }
}
