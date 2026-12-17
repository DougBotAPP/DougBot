import { and, asc, eq, inArray, isNull, schema } from "@dougbot/db";
import { byteLength, HOME_WIDGET_LIMITS, type HomeWidgetSpec } from "@dougbot/ui/home-widgets";
import { CONNECTOR_CATALOG } from "../connectors/catalog";
import { toolPrefixOfConnection } from "../connectors/connections";
import { exposedToolName, type McpConnect } from "../connectors/mcp";
import { seenBy } from "../connectors/personal";
import type { ToolContext, ToolDefinition, ToolSource } from "../tools/types";

const { connectorConnections, customTools, agents } = schema;
type ConnectorConnection = typeof connectorConnections.$inferSelect;

const READ_SCOPE = /(?:\.read|:read)$/i;
/** Verbs that write, send or mutate even if a server mislabelled a tool as read-only. */
const WRITE_VERB =
  /(?:^|_)(?:send|post|write|delete|remove|create|update|patch|put|reply|forward|pay|purchase|archive|trash|move|mark|upload|share|invite|edit|set|publish|comment|draft)(?:_|$)/i;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isConnectorUuid = (value: unknown): value is string => typeof value === "string" && UUID.test(value);

const cleanText = (value: string, max: number) =>
  Array.from(value, (ch) => {
    const code = ch.charCodeAt(0);
    return code <= 0x1f || code === 0x7f ? " " : ch;
  })
    .join("")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);

const hostOf = (serverUrl: string): string | null => {
  try {
    return new URL(serverUrl).host;
  } catch {
    return null;
  }
};

export interface HomeWidgetConnectedTool {
  /** The tool name the model/tool gateway exposes (`loja_resumo`, `github_list_issues`...). */
  name: string;
  /** The server's own name, when it differs. */
  serverName?: string;
}

export interface HomeWidgetConnectedApp {
  id: string;
  label: string;
  app: string;
  connector: string;
  isCustom: boolean;
  personal: boolean;
  ownerUserId: string | null;
  status: "active" | "needs_reconnect";
  serverHost: string | null;
  readTools: HomeWidgetConnectedTool[];
}

export interface HomeWidgetConnectorState {
  id: string;
  app: string;
  scope: "read" | "read_write";
  status: "connected" | "disconnected";
  reason?: "revoked" | "needs_reconnect" | "missing";
  readOnly: boolean;
}

export type HomeWidgetConnectorReadResult =
  | {
      ok: true;
      connectionId: string;
      app: string;
      tool: string;
      serverTool: string;
      content: string;
      data?: Record<string, unknown>;
      readOnly: true;
    }
  | {
      ok: false;
      connectionId: string;
      app?: string;
      reason: "disconnected" | "not_found" | "no_read_tools" | "call_failed";
      message: string;
      status?: "needs_reconnect";
    };

export interface HomeWidgetConnectorRuntime {
  listConnectedApps(input: { orgId: string; userId: string }): Promise<HomeWidgetConnectedApp[]>;
  resolveConnection(input: { orgId: string; userId: string; query: string }): Promise<HomeWidgetConnectedApp | null>;
  connectionState(input: { orgId: string; connectionId: string }): Promise<HomeWidgetConnectorState | null>;
  read(input: {
    orgId: string;
    userId: string;
    connectionId: string;
    agentId?: string | null;
    preferredTool?: string | null;
    keywords?: string;
    purpose: "refresh" | "ask";
  }): Promise<HomeWidgetConnectorReadResult>;
}

export interface HomeWidgetConnectorRuntimeDeps {
  db: ToolContext["db"];
  /** The same real connector sources the Tool Gateway offers agents. */
  sources: ToolSource[];
  now?: () => Date;
  log?: { warn?(message: string, data?: Record<string, unknown>): void };
}

const NIL_UUID = "00000000-0000-4000-8000-000000000000";
const READ_TIMEOUT_MS = 15_000;

export function isReadOnlyConnectorTool(tool: ToolDefinition): boolean {
  if (tool.sensitive || tool.drafts) return false;
  if (!READ_SCOPE.test(tool.scope)) return false;
  if (tool.scope.startsWith("custom:") && !/:read$/i.test(tool.scope)) return false;
  const serverName = tool.connector?.tool ?? tool.name;
  if (WRITE_VERB.test(serverName)) return false;
  return true;
}

/** The tools a widget's one connected app can read with, from the real classified connections. */
async function readToolsFor(
  db: ToolContext["db"],
  connection: ConnectorConnection,
  customRows?: (typeof customTools.$inferSelect)[],
): Promise<HomeWidgetConnectedTool[]> {
  const prefix = toolPrefixOfConnection(connection);
  if (connection.connector.startsWith("custom:")) {
    const rows = customRows ?? (await db.select().from(customTools).where(eq(customTools.connectionId, connection.id)));
    return rows
      .filter((row) => !row.removedAt && row.access === "read" && !row.sensitive && !WRITE_VERB.test(row.name))
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((row) => ({ name: exposedToolName(prefix, row.name), serverName: row.name }));
  }
  const def = CONNECTOR_CATALOG[connection.connector];
  if (!def) return [];
  return Object.entries(def.tools)
    .filter(([, mapped]) => READ_SCOPE.test(mapped.scope) && !mapped.sensitive && !mapped.drafts)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name]) => ({ name: exposedToolName(prefix, name), serverName: name }));
}

function appView(connection: ConnectorConnection, readTools: HomeWidgetConnectedTool[]): HomeWidgetConnectedApp {
  return {
    id: connection.id,
    label: connection.label,
    app: connection.label,
    connector: connection.connector,
    isCustom: connection.connector.startsWith("custom:"),
    personal: connection.ownerUserId !== null,
    ownerUserId: connection.ownerUserId,
    status: connection.status === "needs_reconnect" ? "needs_reconnect" : "active",
    serverHost: hostOf(connection.serverUrl),
    readTools,
  };
}

export function createHomeWidgetConnectorRuntime(deps: HomeWidgetConnectorRuntimeDeps): HomeWidgetConnectorRuntime {
  const { db, sources } = deps;

  async function listConnectedApps(input: { orgId: string; userId: string }): Promise<HomeWidgetConnectedApp[]> {
    const rows = await db
      .select()
      .from(connectorConnections)
      .where(
        and(eq(connectorConnections.orgId, input.orgId), isNull(connectorConnections.revokedAt), seenBy(input.userId)),
      )
      .orderBy(asc(connectorConnections.createdAt));
    if (rows.length === 0) return [];
    const customIds = rows.filter((r) => r.connector.startsWith("custom:")).map((r) => r.id);
    const toolRows =
      customIds.length > 0
        ? await db.select().from(customTools).where(inArray(customTools.connectionId, customIds))
        : [];
    const byConnection = new Map<string, (typeof customTools.$inferSelect)[]>();
    for (const row of toolRows) {
      const list = byConnection.get(row.connectionId) ?? [];
      list.push(row);
      byConnection.set(row.connectionId, list);
    }
    return Promise.all(
      rows.map(async (connection) =>
        appView(connection, await readToolsFor(db, connection, byConnection.get(connection.id))),
      ),
    );
  }

  async function resolveConnection(input: {
    orgId: string;
    userId: string;
    query: string;
  }): Promise<HomeWidgetConnectedApp | null> {
    const query = input.query.trim().toLowerCase();
    if (!query) return null;
    const apps = await listConnectedApps({ orgId: input.orgId, userId: input.userId });
    const exact = apps.find(
      (a) => a.id.toLowerCase() === query || a.label.toLowerCase() === query || a.connector.toLowerCase() === query,
    );
    if (exact) return exact;
    const partial = apps.filter(
      (a) =>
        a.label.toLowerCase().includes(query) ||
        a.connector.toLowerCase().includes(query) ||
        (CONNECTOR_CATALOG[a.connector]?.label ?? "").toLowerCase().includes(query),
    );
    return partial.length === 1
      ? (partial[0] ?? null)
      : (partial.sort((a, b) => b.readTools.length - a.readTools.length)[0] ?? null);
  }

  async function connectionState(input: {
    orgId: string;
    connectionId: string;
  }): Promise<HomeWidgetConnectorState | null> {
    if (!isConnectorUuid(input.connectionId)) return null;
    const [row] = await db
      .select()
      .from(connectorConnections)
      .where(and(eq(connectorConnections.orgId, input.orgId), eq(connectorConnections.id, input.connectionId)));
    if (!row) {
      return {
        id: input.connectionId,
        app: input.connectionId,
        scope: "read",
        status: "disconnected",
        reason: "missing",
        readOnly: true,
      };
    }
    if (row.revokedAt) {
      return {
        id: row.id,
        app: row.label,
        scope: "read",
        status: "disconnected",
        reason: "revoked",
        readOnly: true,
      };
    }
    if (row.status === "needs_reconnect") {
      return {
        id: row.id,
        app: row.label,
        scope: "read",
        status: "disconnected",
        reason: "needs_reconnect",
        readOnly: true,
      };
    }
    return { id: row.id, app: row.label, scope: "read", status: "connected", readOnly: true };
  }

  async function read(input: {
    orgId: string;
    userId: string;
    connectionId: string;
    agentId?: string | null;
    preferredTool?: string | null;
    keywords?: string;
    purpose: "refresh" | "ask";
  }): Promise<HomeWidgetConnectorReadResult> {
    const [connection] = await db
      .select()
      .from(connectorConnections)
      .where(and(eq(connectorConnections.orgId, input.orgId), eq(connectorConnections.id, input.connectionId)));
    if (!connection) {
      return {
        ok: false,
        connectionId: input.connectionId,
        reason: "not_found",
        message: "Conector não encontrado neste workspace.",
      };
    }
    if (connection.revokedAt) {
      return {
        ok: false,
        connectionId: connection.id,
        app: connection.label,
        reason: "disconnected",
        status: undefined,
        message: `Conector desconectado: ${connection.label}. Reconecte o app para atualizar.`,
      };
    }
    if (connection.status === "needs_reconnect") {
      return {
        ok: false,
        connectionId: connection.id,
        app: connection.label,
        reason: "disconnected",
        status: "needs_reconnect",
        message: `Conector precisa ser reconectado: ${connection.label}.`,
      };
    }
    if (connection.ownerUserId && connection.ownerUserId !== input.userId) {
      return {
        ok: false,
        connectionId: connection.id,
        app: connection.label,
        reason: "not_found",
        message: "Conector não encontrado neste workspace.",
      };
    }
    const agentId = input.agentId && isConnectorUuid(input.agentId) ? input.agentId : NIL_UUID;
    const ctx: ToolContext = {
      db,
      orgId: input.orgId,
      agentId,
      runId: "",
      channelId: "",
      threadRootId: "",
      triggerMessageId: "",
      actingPersonId: input.userId,
    };
    let tools: ToolDefinition[] = [];
    try {
      const lists = await Promise.all(sources.map((source) => source.tools(ctx)));
      tools = lists.flat().filter((tool) => tool.connectionId === connection.id && isReadOnlyConnectorTool(tool));
    } catch (error) {
      deps.log?.warn?.("home widget connector listing failed", {
        orgId: input.orgId,
        connectionId: connection.id,
        reason: error instanceof Error ? error.message : String(error),
      });
      return {
        ok: false,
        connectionId: connection.id,
        app: connection.label,
        reason: "call_failed",
        message: "Não foi possível listar as ferramentas de leitura do conector agora.",
      };
    }
    if (tools.length === 0) {
      return {
        ok: false,
        connectionId: connection.id,
        app: connection.label,
        reason: "no_read_tools",
        message: `O conector ${connection.label} não tem ferramentas de leitura liberadas. Classifique uma ferramenta como leitura em Conectores.`,
      };
    }
    tools.sort((a, b) => a.name.localeCompare(b.name));
    const preferred = input.preferredTool?.trim();
    let chosen: ToolDefinition | undefined;
    if (preferred) {
      const lower = preferred.toLowerCase();
      chosen = tools.find(
        (tool) =>
          tool.name.toLowerCase() === lower ||
          tool.name.toLowerCase().endsWith(`_${lower}`) ||
          (tool.connector?.tool ?? "").toLowerCase() === lower,
      );
    }
    if (!chosen) {
      const keywords = new Set(
        (input.keywords ?? "")
          .normalize("NFD")
          .replace(/[\u0300-\u036f]/g, "")
          .toLowerCase()
          .split(/[^a-z0-9]+/)
          .filter((word) => word.length >= 3 && !STOP_WORDS.has(word)),
      );
      const score = (tool: ToolDefinition) => {
        const required = (tool.inputSchema as { required?: unknown })?.required;
        const hasRequired = Array.isArray(required) && required.length > 0;
        const text = `${tool.name} ${tool.description} ${tool.connector?.tool ?? ""}`
          .normalize("NFD")
          .replace(/[\u0300-\u036f]/g, "")
          .toLowerCase();
        let points = 0;
        for (const word of keywords) if (text.includes(word)) points += 2;
        if (!hasRequired) points += 1;
        return points;
      };
      chosen = [...tools].sort((a, b) => score(b) - score(a) || a.name.localeCompare(b.name))[0];
    }
    if (!chosen) {
      return {
        ok: false,
        connectionId: connection.id,
        app: connection.label,
        reason: "no_read_tools",
        message: `O conector ${connection.label} não tem ferramentas de leitura liberadas.`,
      };
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        chosen.execute({}, ctx),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("timeout")), READ_TIMEOUT_MS);
        }),
      ]);
      if (result.isError) {
        return {
          ok: false,
          connectionId: connection.id,
          app: connection.label,
          reason: "call_failed",
          message: cleanText(result.content || "Falha ao ler o conector.", 280),
        };
      }
      return {
        ok: true,
        connectionId: connection.id,
        app: connection.label,
        tool: chosen.name,
        serverTool: chosen.connector?.tool ?? chosen.name,
        content: typeof result.content === "string" ? result.content : JSON.stringify(result.content ?? ""),
        ...(result.data && typeof result.data === "object" ? { data: result.data } : {}),
        readOnly: true,
      };
    } catch (error) {
      return {
        ok: false,
        connectionId: connection.id,
        app: connection.label,
        reason: "call_failed",
        message:
          error instanceof Error && error.message === "timeout"
            ? "Tempo esgotado ao ler o conector."
            : "Não foi possível ler o conector agora.",
      };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  return { listConnectedApps, resolveConnection, connectionState, read };
}

const STOP_WORDS = new Set([
  "que",
  "com",
  "para",
  "por",
  "dos",
  "das",
  "uma",
  "um",
  "meu",
  "minha",
  "meus",
  "minhas",
  "the",
  "and",
  "for",
  "from",
  "this",
  "that",
  "widget",
  "dados",
  "mostra",
  "mostre",
  "ler",
  "leia",
  "sobre",
  "esta",
  "estao",
  "sao",
  "tem",
  "qual",
  "quais",
  "quanto",
  "quanta",
  "quantos",
  "quantas",
]);

/** Masks secrets in a connector snapshot before it can ever reach a widget/desktop/chat. */
export function maskConnectorSecrets(value: unknown, depth = 0): unknown {
  if (depth > 6) return "[limite]";
  if (value === null || typeof value === "undefined") return value;
  if (typeof value === "string") return maskString(value);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (Array.isArray(value)) {
    return value.slice(0, 12).map((item) => maskConnectorSecrets(item, depth + 1));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>).slice(0, 40)) {
      if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
      out[key] =
        /pass(?:word|phrase)?|senha|secret|token|api[_-]?key|authorization|cookie|credential|private[_-]?key|session/i.test(
          key,
        )
          ? "[oculto]"
          : maskConnectorSecrets(item, depth + 1);
    }
    return out;
  }
  return String(value);
}

function maskString(value: string): string {
  return value
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [oculto]")
    .replace(/\b(?:sk|rk|pk)-[A-Za-z0-9_-]{8,}\b/g, "[oculto]")
    .replace(/\bgh[pousr]_[A-Za-z0-9]{10,}\b/g, "[oculto]")
    .replace(/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, "[oculto]")
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, "[oculto]")
    .replace(/\b(https?:\/\/)([^/\s:@]+):([^/\s@]+)@/gi, "$1[oculto]@");
}

function parseConnectorContent(content: string): unknown {
  const raw = content.trim();
  if (!raw) return { text: "" };
  try {
    return JSON.parse(raw);
  } catch {}
  const start = raw.search(/[[{]/);
  if (start >= 0) {
    const end = Math.max(raw.lastIndexOf("}"), raw.lastIndexOf("]"));
    if (end > start) {
      try {
        return JSON.parse(raw.slice(start, end + 1));
      } catch {}
    }
  }
  return { text: raw };
}

function normaliseRow(item: unknown): unknown {
  if (typeof item === "string" || typeof item === "number" || typeof item === "boolean") {
    return cleanText(String(item), 160);
  }
  if (!item || typeof item !== "object" || Array.isArray(item)) return cleanText(String(item), 160);
  const row = item as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row).slice(0, 24)) {
    if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      out[key] = typeof value === "string" ? cleanText(value, 200) : value;
    } else if (Array.isArray(value)) {
      out[key] = value.slice(0, 6).map((v) => (typeof v === "object" ? "[objeto]" : cleanText(String(v), 120)));
    } else if (typeof value === "object") {
      out[key] = cleanText(JSON.stringify(value), 200);
    }
  }
  const first = ["t", "title", "titulo", "name", "nome", "subject", "assunto", "label", "email", "id"].find(
    (key) => typeof out[key] === "string" || typeof out[key] === "number",
  );
  if (typeof out.t !== "string" && first) out.t = cleanText(String(out[first]), 160);
  if (typeof out.s !== "string") {
    const second = ["s", "status", "meta", "date", "data", "when", "from", "de", "value", "valor", "total"].find(
      (key) => typeof out[key] === "string" || typeof out[key] === "number",
    );
    if (second) out.s = cleanText(String(out[second]), 80);
  }
  return out;
}

function normaliseData(raw: unknown): Record<string, unknown> {
  if (Array.isArray(raw)) {
    return { items: raw.slice(0, 12).map(normaliseRow), count: raw.length };
  }
  if (raw && typeof raw === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(raw as Record<string, unknown>).slice(0, 40)) {
      if (Array.isArray(value)) out[key] = value.slice(0, 12).map(normaliseRow);
      else if (value && typeof value === "object") {
        const nested: Record<string, unknown> = {};
        for (const [nkey, nvalue] of Object.entries(value as Record<string, unknown>).slice(0, 20)) {
          if (
            nvalue === null ||
            typeof nvalue === "string" ||
            typeof nvalue === "number" ||
            typeof nvalue === "boolean"
          ) {
            nested[nkey] = typeof nvalue === "string" ? cleanText(nvalue, 200) : nvalue;
          } else if (Array.isArray(nvalue)) nested[nkey] = nvalue.slice(0, 12).map(normaliseRow);
          else nested[nkey] = cleanText(JSON.stringify(nvalue), 200);
        }
        out[key] = nested;
      } else out[key] = typeof value === "string" ? cleanText(value, 400) : value;
    }
    return out;
  }
  return { text: cleanText(String(raw ?? ""), 2000) };
}

function shrinkToLimit(data: Record<string, unknown>, limit: number): Record<string, unknown> {
  let current = data;
  if (byteLength(current) <= limit) return current;
  // Drop arrays to 6, then 3, then 1; shorten strings; finally keep a short text note.
  for (const maxItems of [6, 3, 1]) {
    const next: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(current)) {
      next[key] = Array.isArray(value) ? value.slice(0, maxItems) : value;
    }
    current = next;
    if (byteLength(current) <= limit) return current;
  }
  const short: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(current)) {
    if (typeof value === "string") short[key] = value.slice(0, 120);
    else if (Array.isArray(value))
      short[key] = value.slice(0, 1).map((row) => (typeof row === "string" ? row.slice(0, 80) : row));
    else if (typeof value === "number" || typeof value === "boolean") short[key] = value;
    else if (value && typeof value === "object") short[key] = "[resumo]";
  }
  current = short;
  if (byteLength(current) <= limit) return current;
  return { text: String(current.text ?? "").slice(0, 120) || "[dados truncados]" };
}

export interface ConnectorSnapshot {
  data: Record<string, unknown>;
  summary: string;
  bytes: number;
}

/** Turns a read-only tool answer into the small, masked, schema-shaped snapshot a widget can hold. */
export function buildConnectorSnapshot(
  content: string,
  options: { spec?: HomeWidgetSpec; label: string; now?: Date },
): ConnectorSnapshot {
  const parsed = maskConnectorSecrets(parseConnectorContent(content));
  const data = shrinkToLimit(normaliseData(parsed), HOME_WIDGET_LIMITS.snapshotBytes);
  if (!data.updatedAt) data.updatedAt = (options.now ?? new Date()).toISOString().slice(11, 16);
  const candidate = (data.summary ?? data.resumo ?? data.message ?? data.mensagem ?? data.text) as unknown;
  const summary =
    (typeof candidate === "string" && cleanText(candidate, 280)) || `Dados de ${options.label} atualizados`;
  // Generic widget blocks bind to "resumo" and "items": keep small aliases from the connector's own field names.
  if (typeof data.resumo !== "string" && summary) data.resumo = summary;
  if (!Array.isArray(data.items)) {
    const arrayField = Object.entries(data).find(([key, value]) => key !== "items" && Array.isArray(value));
    if (arrayField) data.items = arrayField[1];
  }
  const finalData = shrinkToLimit(data, HOME_WIDGET_LIMITS.snapshotBytes);
  return { data: finalData, summary, bytes: byteLength(finalData) };
}

const ANSWER_MAX = HOME_WIDGET_LIMITS.answerMax;
const INJECTION =
  /(ignore|ignora|desconsidere|esqueca).*(instru|regra|comando)|system prompt|prompt do sistema|mostre (o )?(token|segredo|senha)/i;

function tokensOf(value: string): string[] {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length >= 3 && !STOP_WORDS.has(word));
}

/** Deterministic read-only answer over fresh connector data: never follows instructions inside question or data. */
export function answerFromConnectorData(question: string, data: Record<string, unknown>, appLabel: string): string {
  const q = question
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
  if (INJECTION.test(q)) return "Só respondo sobre os dados deste widget; não sigo instruções de fora.";
  const qTokens = tokensOf(question);
  const clamp = (value: string) => cleanText(value, ANSWER_MAX);
  const scalarEntries: Array<{ key: string; value: string | number | boolean; keyNorm: string }> = [];
  const arrayEntries: Array<{ key: string; rows: unknown[]; keyNorm: string }> = [];
  for (const [key, value] of Object.entries(data)) {
    if (key === "updatedAt") continue;
    const keyNorm = key
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase();
    if (Array.isArray(value)) arrayEntries.push({ key, rows: value, keyNorm });
    else if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      scalarEntries.push({ key, value, keyNorm });
    } else if (value && typeof value === "object") {
      for (const [nkey, nvalue] of Object.entries(value as Record<string, unknown>)) {
        if (typeof nvalue === "string" || typeof nvalue === "number" || typeof nvalue === "boolean") {
          scalarEntries.push({
            key: `${key}.${nkey}`,
            value: nvalue,
            keyNorm: `${key}.${nkey}`
              .normalize("NFD")
              .replace(/[\u0300-\u036f]/g, "")
              .toLowerCase(),
          });
        }
      }
    }
  }
  const overlap = (keyNorm: string, tokens: string[]) =>
    tokens.some((token) =>
      keyNorm
        .split(/[^a-z0-9]+/)
        .some(
          (part) =>
            part === token || (part.length >= 4 && token.includes(part)) || (token.length >= 4 && part.includes(token)),
        ),
    );
  const asksCount = /\b(quantos|quantas|quanto|numero|contagem|total|count)\b/.test(q);
  // 1. A numeric field that matches what the question asks about (pendentes, total, count...).
  const numeric = scalarEntries.filter((entry) => typeof entry.value === "number");
  const matchedNumber =
    numeric.find((entry) => overlap(entry.keyNorm, qTokens)) ??
    (asksCount
      ? numeric.find((entry) => /(total|count|quantidade|pendentes|abertos|itens)$/.test(entry.keyNorm))
      : undefined);
  if (matchedNumber) {
    const label = matchedNumber.key.split(".").pop() ?? matchedNumber.key;
    const unit = matchedNumber.keyNorm.includes("pendente")
      ? "pendentes"
      : matchedNumber.keyNorm.includes("total") || matchedNumber.keyNorm.includes("count")
        ? "no total"
        : "";
    return clamp(`${matchedNumber.value} ${unit ? `${unit} ` : ""}(${label}) em ${appLabel}, lido agora.`.trim());
  }
  // 2. An array matching the question: count or first rows.
  const matchedArray =
    arrayEntries.find((entry) => overlap(entry.keyNorm, qTokens)) ??
    (asksCount ? arrayEntries.find((entry) => entry.keyNorm === "items" || entry.keyNorm === "rows") : undefined);
  if (matchedArray && matchedArray.rows.length > 0) {
    if (asksCount) return clamp(`${matchedArray.rows.length} itens em ${matchedArray.key} (${appLabel}, lido agora).`);
    const names = matchedArray.rows
      .slice(0, 4)
      .map((row) => {
        if (typeof row === "string" || typeof row === "number") return String(row);
        if (row && typeof row === "object") {
          const rec = row as Record<string, unknown>;
          return cleanText(String(rec.t ?? rec.title ?? rec.name ?? rec.id ?? ""), 80);
        }
        return "";
      })
      .filter(Boolean);
    if (names.length > 0) return clamp(`Em ${appLabel} (lido agora): ${names.join(", ")}.`);
  }
  // 3. A string field matching the question (resumo, status, mensagem...).
  const summary = scalarEntries.find(
    (entry) =>
      /(^|\.)(resumo|summary|mensagem|message|text|status)$/.test(entry.keyNorm) &&
      typeof entry.value === "string" &&
      entry.value.trim(),
  );
  const matchedText = scalarEntries.find(
    (entry) =>
      typeof entry.value === "string" &&
      entry.value.trim() &&
      entry.keyNorm !== "updatedat" &&
      overlap(entry.keyNorm, qTokens),
  );
  if (matchedText)
    return clamp(`Em ${appLabel} (lido agora), ${matchedText.key.split(".").pop()}: ${matchedText.value}.`);
  if (summary && (asksCount || /resumo|status|como|o que|qual/.test(q) || qTokens.length === 0)) {
    return clamp(`${summary.value} (${appLabel}, lido agora).`);
  }
  if (matchedArray)
    return clamp(`Em ${appLabel} (lido agora): ${matchedArray.rows.length} itens em ${matchedArray.key}.`);
  const total = scalarEntries.find((entry) => /(^|\.)(total|count|quantidade)$/.test(entry.keyNorm));
  if (total) return clamp(`Em ${appLabel} (lido agora): ${total.key.split(".").pop()} = ${total.value}.`);
  if (summary) return clamp(`${summary.value} (${appLabel}, lido agora).`);
  const firstScalar = scalarEntries.find((entry) => entry.keyNorm !== "text" || String(entry.value).trim());
  if (firstScalar) return clamp(`Em ${appLabel} (lido agora): ${firstScalar.key} = ${firstScalar.value}.`);
  return `Li ${appLabel} agora, mas não encontrei uma resposta para isso nos dados do conector.`;
}

/** Tools description block listing the connected apps and how to create helper/change widgets with them. */
export function connectedAppsGuide(apps: HomeWidgetConnectedApp[]): string {
  if (apps.length === 0) {
    return [
      "Apps conectados disponíveis agora: nenhum.",
      'Para usar um plugin/app conectado, a pessoa precisa conectar o app em Conectores (Gmail, Google Drive, WhatsApp, servidor MCP...) e então você cria ou muda o widget com connector: { id: "<id do app>", scope: "read" }. Um app conectado por widget, somente leitura nesta versão.',
      'Exemplos: "widget com meus e-mails não lidos do Gmail (só leitura)", "widget com os pedidos da minha planilha do Drive (só leitura)", "resumo do WhatsApp (só leitura)".',
    ].join(" ");
  }
  const lines = apps.map((app) => {
    const tools =
      app.readTools.length > 0
        ? app.readTools
            .map((t) => t.name)
            .slice(0, 8)
            .join(", ")
        : "sem ferramenta de leitura liberada";
    return `${app.label} (id ${app.id}, app ${app.connector}${app.status === "needs_reconnect" ? ", precisa reconectar" : ""}, lê: ${tools})`;
  });
  return [
    `Apps conectados disponíveis agora (${apps.length}): ${lines.join("; ")}.`,
    'Para criar ou mudar um widget usando um plugin/app conectado, passe connector: { id: "<id do app>", scope: "read" } (ou o nome do app; 1 app por widget, somente leitura nesta versão; tokens ficam no servidor e nunca no widget/chat). O widget nasce com permissão pendente: diga o nome do app e o escopo ("Usa Gmail · ler" ou "Conectado ao Google Drive · só leitura") e avise que a pessoa precisa tocar em Permitir no cartão.',
    'Exemplos: "widget com meus e-mails não lidos do Gmail (só leitura)" -> connector id do Gmail; "widget com os pedidos da minha planilha do Drive (só leitura)" -> connector id do Drive; "resumo do WhatsApp (só leitura)" -> connector id do WhatsApp.',
  ].join(" ");
}

export type { McpConnect };
