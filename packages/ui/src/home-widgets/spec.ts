/**
 * Douggy Widgets (docs/adr/doug-0191-douggy-widgets.md): the declarative home widget contract (`HomeWidgetSpec` v1)
 * shared by the server, the agent tools, the web editor and the native app path. No code from an agent reaches a
 * device: only this validated JSON, its state and a snapshot of data.
 */

export const HOME_WIDGET_VERSION = 1 as const;

export const HOME_WIDGET_LIMITS = {
  /** Widgets one person may keep in a workspace. */
  widgets: 5,
  versions: 20,
  updates: 20,
  questionsPerDay: 30,
  questionMax: 500,
  answerMax: 280,
  answerTtlMs: 24 * 60 * 60 * 1000,
  snapshotBytes: 32 * 1024,
  specBytes: 24 * 1024,
  stateBytes: 8 * 1024,
  actionBytes: 8 * 1024,
  nodes: 64,
  depth: 8,
  text: 160,
  listItems: 12,
  actions: 12,
  hosts: 8,
  stateFields: 32,
  connectors: 1,
  title: 80,
  prompt: 2000,
  id: 80,
} as const;

export const HOME_WIDGET_SIZES = ["s", "m", "l", "xl"] as const;
export type HomeWidgetSize = (typeof HOME_WIDGET_SIZES)[number];

export const HOME_WIDGET_PLATFORMS = ["ios", "android", "web", "desktop"] as const;
export type HomeWidgetPlatform = (typeof HOME_WIDGET_PLATFORMS)[number];

export const HOME_WIDGET_SCHEDULES = ["quarter", "half", "hour", "day", "week", "manual"] as const;
export type HomeWidgetSchedule = (typeof HOME_WIDGET_SCHEDULES)[number];
const SCHEDULE_SET: ReadonlySet<string> = new Set(HOME_WIDGET_SCHEDULES);
export const isHomeWidgetSchedule = (v: unknown): v is HomeWidgetSchedule =>
  typeof v === "string" && SCHEDULE_SET.has(v);

export const HOME_WIDGET_ACCENTS = [
  "lime",
  "blue",
  "green",
  "teal",
  "amber",
  "violet",
  "pink",
  "orange",
  "red",
  "ink",
  "paper",
] as const;
export type HomeWidgetAccent = (typeof HOME_WIDGET_ACCENTS)[number];

export const HOME_WIDGET_STATE_TYPES = ["counter", "bool", "text", "list"] as const;
export type HomeWidgetStateType = (typeof HOME_WIDGET_STATE_TYPES)[number];

export interface StateFieldDef {
  type: HomeWidgetStateType;
  initial?: unknown;
  label?: string;
  min?: number;
  max?: number;
  maxLength?: number;
  maxItems?: number;
  /** Placeholder while the device is locked. */
  private?: boolean;
}

export interface HomeWidgetStateOp {
  opId: string;
  path: string;
  op: "inc" | "dec" | "set" | "toggle" | "push" | "remove";
  value?: unknown;
  by?: number;
  at?: string;
}

export const HOME_WIDGET_ACTION_KINDS = ["state", "open_url", "ask", "write", "server", "reset"] as const;
export type HomeWidgetActionKind = (typeof HOME_WIDGET_ACTION_KINDS)[number];

export interface HomeWidgetActionDef {
  kind: HomeWidgetActionKind;
  label?: string;
  placeholder?: string;
  url?: string;
  tool?: string;
  requiresConfirm?: boolean;
  ops?: { op: "inc" | "dec" | "set" | "toggle" | "reset"; path?: string; by?: number; value?: unknown }[];
}

export interface HomeWidgetConnector {
  id: string;
  app?: string;
  scope?: "read" | "read_write";
  hosts?: string[];
  what?: string;
  cta?: string;
  allowTitle?: string;
  lead?: string;
  bgTitle?: string;
  bgConnector?: string;
  bgService?: string;
  bgWarn?: string;
}

export interface HomeWidgetManifestUse {
  connectorId?: string;
  host?: string;
  scope?: "read" | "read_write";
}

/** The closed list of external access a widget asks for. Widening it needs a fresh permission. */
export interface HomeWidgetManifest {
  uses: HomeWidgetManifestUse[];
  ai: boolean;
  actions: string[];
}

export interface HomeWidgetLayoutNode {
  id?: string;
  type: string;
  children?: HomeWidgetLayoutNode[];
  text?: string;
  label?: string;
  style?: string;
  bind?: string;
  bindText?: string;
  bindItems?: string;
  bindChecks?: string[];
  key?: string;
  action?: string;
  compute?: string;
  format?: string;
  icon?: string;
  tone?: "ok" | "warn" | "danger" | "";
  items?: unknown[];
  [key: string]: unknown;
}

export interface HomeWidgetSpec {
  version: typeof HOME_WIDGET_VERSION;
  title: string;
  icon?: string;
  accent?: HomeWidgetAccent;
  platforms?: HomeWidgetPlatform[];
  /** `local` works offline; `live` reads data from a connector or routine. */
  kind?: "local" | "live";
  /** Built-in renderer family (`placar`, `reuniao`, `agua`, `pedidos`, `mercado`, `contagem`) or custom. */
  template?: string;
  skin?: string;
  example?: boolean;
  connector?: HomeWidgetConnector | null;
  dataSchema?: Record<string, unknown>;
  stateSchema: Record<string, StateFieldDef>;
  actions: Record<string, HomeWidgetActionDef>;
  manifest?: HomeWidgetManifest;
  layout?: { sizes: Partial<Record<HomeWidgetSize, HomeWidgetLayoutNode>> };
  blocks?: HomeWidgetLayoutNode[];
}

export interface SpecIssue {
  path: string;
  code: string;
  message: string;
}

export type SpecValidation = { ok: true; value: HomeWidgetSpec } | { ok: false; errors: SpecIssue[] };

const SAFE_KEY = /^[A-Za-z][A-Za-z0-9_]{0,39}$/;
const SAFE_ACTION_KEY = /^[A-Za-z][A-Za-z0-9_-]{0,39}$/;
const SAFE_CONNECTOR_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,79}$/;
const SAFE_HOST = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;
const SAFE_URL = /^https:\/\/[^\s"'<>]+$/i;
const BINDING_EXPR = /^\{\{[A-Za-z0-9_.]+\}\}$/;

const SIZE_SET: ReadonlySet<string> = new Set(HOME_WIDGET_SIZES);
const PLATFORM_SET: ReadonlySet<string> = new Set(HOME_WIDGET_PLATFORMS);
const ACCENT_SET: ReadonlySet<string> = new Set(HOME_WIDGET_ACCENTS);
const STATE_TYPE_SET: ReadonlySet<string> = new Set(HOME_WIDGET_STATE_TYPES);
const ACTION_KIND_SET: ReadonlySet<string> = new Set(HOME_WIDGET_ACTION_KINDS);
const STATE_OP_KINDS: ReadonlySet<string> = new Set(["inc", "dec", "set", "toggle", "reset"]);
const BUTTON_ACTION_KINDS: ReadonlySet<string> = new Set([
  "state",
  "reset",
  "ask",
  "write",
  "server",
  "open_url",
  "permit",
]);
const STATE_KEY_BLOCK_TYPES: ReadonlySet<string> = new Set(["counter", "check", "toggle", "input", "progress"]);

export const LAYOUT_TYPES: ReadonlySet<string> = new Set([
  "vstack",
  "hstack",
  "card",
  "spacer",
  "divider",
  "text",
  "number",
  "list",
  "badge",
  "icon",
  "image",
  "button",
  "counter",
  "check",
  "toggle",
  "input",
  "progress",
  "sparkline",
  "bars",
  "stepper",
]);

export const isSafeKey = (v: unknown): v is string => typeof v === "string" && SAFE_KEY.test(v);
export const isHomeWidgetStateType = (v: unknown): v is HomeWidgetStateType =>
  typeof v === "string" && STATE_TYPE_SET.has(v);

const issue = (path: string, code: string, message: string): SpecIssue => ({ path, code, message });
const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const hasBuffer = typeof Buffer !== "undefined" && typeof Buffer.byteLength === "function";

function utf8StringByteLength(str: string): number {
  if (hasBuffer) return Buffer.byteLength(str, "utf8");
  let bytes = 0;
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < str.length ? str.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

const byteLength = (v: unknown) => {
  const json = JSON.stringify(v);
  return json === undefined ? 0 : utf8StringByteLength(json);
};

function checkStateSchema(raw: unknown, errors: SpecIssue[]): Record<string, StateFieldDef> {
  const out: Record<string, StateFieldDef> = {};
  if (raw === undefined) return out;
  if (!isPlainObject(raw)) {
    errors.push(issue("stateSchema", "invalid", "stateSchema must be an object"));
    return out;
  }
  const entries = Object.entries(raw);
  if (entries.length > HOME_WIDGET_LIMITS.stateFields) {
    errors.push(issue("stateSchema", "too_many", `At most ${HOME_WIDGET_LIMITS.stateFields} state fields`));
  }
  for (const [key, value] of entries.slice(0, HOME_WIDGET_LIMITS.stateFields)) {
    const path = `stateSchema.${key}`;
    if (!SAFE_KEY.test(key)) {
      errors.push(issue(path, "invalid_key", "State key must start with a letter and use letters, digits or _"));
      continue;
    }
    if (!isPlainObject(value)) {
      errors.push(issue(path, "invalid", "State field must be an object"));
      continue;
    }
    const type = value.type;
    if (!isHomeWidgetStateType(type)) {
      errors.push(issue(`${path}.type`, "invalid", "State type must be counter, bool, text or list"));
      continue;
    }
    const field: StateFieldDef = { type };
    if (typeof value.label === "string") field.label = value.label.slice(0, 80);
    if (value.private === true) field.private = true;
    if (type === "counter") {
      const min = typeof value.min === "number" && Number.isFinite(value.min) ? Math.trunc(value.min) : 0;
      const max = typeof value.max === "number" && Number.isFinite(value.max) ? Math.trunc(value.max) : 9999;
      if (min > max) errors.push(issue(path, "invalid_range", "min must be <= max"));
      const initial =
        typeof value.initial === "number" && Number.isFinite(value.initial) ? Math.trunc(value.initial) : min;
      field.min = min;
      field.max = max;
      field.initial = Math.max(min, Math.min(max, initial));
    } else if (type === "bool") {
      field.initial = value.initial === true;
    } else if (type === "text") {
      const maxLength =
        typeof value.maxLength === "number" && Number.isFinite(value.maxLength)
          ? Math.max(1, Math.min(2000, Math.trunc(value.maxLength)))
          : 200;
      const initial = typeof value.initial === "string" ? value.initial.slice(0, maxLength) : "";
      field.maxLength = maxLength;
      field.initial = initial;
    } else {
      const maxItems =
        typeof value.maxItems === "number" && Number.isFinite(value.maxItems)
          ? Math.max(1, Math.min(100, Math.trunc(value.maxItems)))
          : HOME_WIDGET_LIMITS.listItems;
      const initial = Array.isArray(value.initial) ? value.initial.slice(0, maxItems) : [];
      field.maxItems = maxItems;
      field.initial = initial;
    }
    out[key] = field;
  }
  return out;
}

function checkActions(
  raw: unknown,
  state: Record<string, StateFieldDef>,
  errors: SpecIssue[],
): Record<string, HomeWidgetActionDef> {
  const out: Record<string, HomeWidgetActionDef> = {};
  if (raw === undefined) return out;
  if (!isPlainObject(raw)) {
    errors.push(issue("actions", "invalid", "actions must be an object"));
    return out;
  }
  const entries = Object.entries(raw);
  if (entries.length > HOME_WIDGET_LIMITS.actions) {
    errors.push(issue("actions", "too_many", `At most ${HOME_WIDGET_LIMITS.actions} actions`));
  }
  for (const [key, value] of entries.slice(0, HOME_WIDGET_LIMITS.actions)) {
    const path = `actions.${key}`;
    if (!SAFE_ACTION_KEY.test(key)) {
      errors.push(issue(path, "invalid_key", "Action key must start with a letter"));
      continue;
    }
    if (!isPlainObject(value) || typeof value.kind !== "string" || !ACTION_KIND_SET.has(value.kind)) {
      errors.push(issue(`${path}.kind`, "invalid", "Unknown action kind"));
      continue;
    }
    const action: HomeWidgetActionDef = { kind: value.kind as HomeWidgetActionKind };
    if (typeof value.label === "string") action.label = value.label.slice(0, HOME_WIDGET_LIMITS.text);
    if (typeof value.placeholder === "string") action.placeholder = value.placeholder.slice(0, HOME_WIDGET_LIMITS.text);
    if (typeof value.tool === "string") action.tool = value.tool.slice(0, 120);
    if (value.requiresConfirm === true) action.requiresConfirm = true;
    if (action.kind === "open_url") {
      if (typeof value.url !== "string" || !(SAFE_URL.test(value.url) || BINDING_EXPR.test(value.url))) {
        errors.push(issue(`${path}.url`, "invalid", "open_url needs an https URL or a {{binding}}"));
      } else action.url = value.url;
    }
    if (action.kind === "state") {
      if (value.ops === undefined) {
        action.ops = [];
      } else if (!Array.isArray(value.ops)) {
        errors.push(issue(`${path}.ops`, "invalid", "state action ops must be an array"));
      } else {
        action.ops = [];
        value.ops.forEach((op, i) => {
          if (!isPlainObject(op)) {
            errors.push(issue(`${path}.ops.${i}`, "invalid", "Op must be an object"));
            return;
          }
          const kind = op.op;
          if (typeof kind !== "string" || !STATE_OP_KINDS.has(kind)) {
            errors.push(issue(`${path}.ops.${i}.op`, "invalid", "Unknown state op"));
            return;
          }
          if (kind !== "reset") {
            if (!isSafeKey(op.path) || !(op.path in state)) {
              errors.push(issue(`${path}.ops.${i}.path`, "unknown_state", "State path is not declared in stateSchema"));
              return;
            }
            action.ops?.push({
              op: kind as "inc" | "dec" | "set" | "toggle",
              path: op.path as string,
              ...(typeof op.by === "number" ? { by: Math.trunc(op.by) } : {}),
              ...(op.value !== undefined ? { value: op.value } : {}),
            });
          } else action.ops?.push({ op: "reset" });
        });
      }
    }
    out[key] = action;
  }
  return out;
}

function checkHosts(raw: unknown, path: string, errors: SpecIssue[]): string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    errors.push(issue(path, "invalid", "hosts must be a list"));
    return [];
  }
  if (raw.length > HOME_WIDGET_LIMITS.hosts) {
    errors.push(issue(path, "too_many", `At most ${HOME_WIDGET_LIMITS.hosts} hosts`));
  }
  const hosts: string[] = [];
  for (const [i, host] of raw.slice(0, HOME_WIDGET_LIMITS.hosts).entries()) {
    if (typeof host !== "string" || !SAFE_HOST.test(host)) {
      errors.push(issue(`${path}.${i}`, "invalid_host", "Host must be a bare domain name"));
      continue;
    }
    if (!hosts.includes(host.toLowerCase())) hosts.push(host.toLowerCase());
  }
  return hosts;
}

function checkConnector(raw: unknown, errors: SpecIssue[]): HomeWidgetConnector | null {
  if (raw === undefined || raw === null) return null;
  if (!isPlainObject(raw)) {
    errors.push(issue("connector", "invalid", "connector must be an object"));
    return null;
  }
  if (typeof raw.id !== "string" || !SAFE_CONNECTOR_ID.test(raw.id)) {
    errors.push(issue("connector.id", "invalid", "Connector id is invalid"));
    return null;
  }
  const connector: HomeWidgetConnector = { id: raw.id };
  if (typeof raw.app === "string") connector.app = raw.app.slice(0, 80);
  if (raw.scope === "read" || raw.scope === "read_write") connector.scope = raw.scope;
  else if (raw.scope !== undefined)
    errors.push(issue("connector.scope", "invalid", "scope must be read or read_write"));
  if (raw.hosts !== undefined) connector.hosts = checkHosts(raw.hosts, "connector.hosts", errors);
  if (typeof raw.what === "string") connector.what = raw.what.slice(0, 280);
  if (typeof raw.cta === "string") connector.cta = raw.cta.slice(0, 120);
  if (typeof raw.allowTitle === "string") connector.allowTitle = raw.allowTitle.slice(0, 160);
  if (typeof raw.lead === "string") connector.lead = raw.lead.slice(0, 280);
  if (typeof raw.bgTitle === "string") connector.bgTitle = raw.bgTitle.slice(0, 200);
  if (typeof raw.bgConnector === "string") connector.bgConnector = raw.bgConnector.slice(0, 120);
  if (typeof raw.bgService === "string") connector.bgService = raw.bgService.slice(0, 120);
  if (typeof raw.bgWarn === "string") connector.bgWarn = raw.bgWarn.slice(0, 200);
  return connector;
}

/** The manifest the spec asks for: external connector, hosts, AI and write/server actions. */
export function manifestOfSpec(
  spec: Pick<HomeWidgetSpec, "connector" | "actions" | "blocks" | "manifest">,
): HomeWidgetManifest {
  const uses: HomeWidgetManifestUse[] = [];
  const connector = spec.connector;
  if (connector) {
    uses.push({ connectorId: connector.id, scope: connector.scope ?? "read" });
    for (const host of connector.hosts ?? []) uses.push({ host });
  }
  for (const use of spec.manifest?.uses ?? []) {
    const exists = uses.some((u) => u.connectorId === use.connectorId && u.host === use.host && u.scope === use.scope);
    if (!exists) uses.push({ ...use });
  }
  const actions = new Set<string>();
  let hasAsk = false;
  if (spec.actions) {
    for (const [key, action] of Object.entries(spec.actions)) {
      if (action.kind === "write" || action.kind === "server") actions.add(key);
      else if (action.kind === "ask") hasAsk = true;
    }
  }
  if (spec.blocks) {
    for (const block of spec.blocks) {
      if (block.type === "button" && (block.action === "write" || block.action === "server")) {
        actions.add(String(block.id ?? block.label ?? "write"));
      }
      if (block.action === "ask") hasAsk = true;
    }
  }
  for (const key of spec.manifest?.actions ?? []) actions.add(key);
  const ai = Boolean(spec.manifest?.ai) || hasAsk;
  return { uses, ai, actions: [...actions].sort() };
}

/** True when `next` asks for anything `prev` did not: a new connector, host, wider scope, AI or write action. */
export function manifestWidens(prev: HomeWidgetManifest, next: HomeWidgetManifest): boolean {
  if (next.ai && !prev.ai) return true;
  for (const n of next.uses) {
    const p = prev.uses.find(
      (u) =>
        u.connectorId === n.connectorId &&
        u.host === n.host &&
        (u.scope === n.scope || (u.scope === "read_write" && n.scope !== "read_write")),
    );
    if (!p) return true;
    if (n.scope === "read_write" && p.scope !== "read_write") return true;
  }
  if (next.actions.length > 0) {
    if (prev.actions.length > 4) {
      const prevActions = new Set(prev.actions);
      for (const action of next.actions) if (!prevActions.has(action)) return true;
    } else {
      for (const action of next.actions) if (!prev.actions.includes(action)) return true;
    }
  }
  return false;
}

function walkNodes(
  nodes: unknown,
  path: string,
  depth: number,
  state: Record<string, StateFieldDef>,
  ctx: { count: number; errors: SpecIssue[] },
) {
  if (!Array.isArray(nodes)) {
    ctx.errors.push(issue(path, "invalid", "Layout children must be an array"));
    return;
  }
  for (const [i, raw] of nodes.entries()) {
    const at = `${path}.${i}`;
    ctx.count += 1;
    if (ctx.count > HOME_WIDGET_LIMITS.nodes) {
      if (ctx.count === HOME_WIDGET_LIMITS.nodes + 1) {
        ctx.errors.push(issue(path, "too_many", `At most ${HOME_WIDGET_LIMITS.nodes} layout nodes`));
      }
      return;
    }
    if (depth > HOME_WIDGET_LIMITS.depth) {
      ctx.errors.push(issue(at, "too_deep", `Layout depth exceeds ${HOME_WIDGET_LIMITS.depth}`));
      return;
    }
    if (!isPlainObject(raw)) {
      ctx.errors.push(issue(at, "invalid", "Layout node must be an object"));
      continue;
    }
    if (typeof raw.type !== "string" || !LAYOUT_TYPES.has(raw.type)) {
      ctx.errors.push(issue(`${at}.type`, "unknown_primitive", "Unknown layout primitive"));
      continue;
    }
    if (raw.type === "text" && typeof raw.text === "string" && raw.text.length > HOME_WIDGET_LIMITS.text) {
      ctx.errors.push(issue(`${at}.text`, "too_long", `Text exceeds ${HOME_WIDGET_LIMITS.text} characters`));
    }
    if (typeof raw.label === "string" && raw.label.length > HOME_WIDGET_LIMITS.text) {
      ctx.errors.push(issue(`${at}.label`, "too_long", `Label exceeds ${HOME_WIDGET_LIMITS.text} characters`));
    }
    if (raw.type === "list" && Array.isArray(raw.items) && raw.items.length > HOME_WIDGET_LIMITS.listItems) {
      ctx.errors.push(issue(`${at}.items`, "too_many", `A list holds at most ${HOME_WIDGET_LIMITS.listItems} rows`));
    }
    if (STATE_KEY_BLOCK_TYPES.has(raw.type) && typeof raw.key === "string") {
      if (!(raw.key in state)) {
        ctx.errors.push(issue(`${at}.key`, "unknown_state", "Block references an undeclared state field"));
      }
    }
    if (raw.type === "button" && typeof raw.action === "string") {
      const ok = BUTTON_ACTION_KINDS.has(raw.action) || SAFE_ACTION_KEY.test(raw.action);
      if (!ok) ctx.errors.push(issue(`${at}.action`, "invalid", "Button action is invalid"));
      if (raw.action === "open_url" && typeof raw.url === "string" && !SAFE_URL.test(raw.url)) {
        ctx.errors.push(issue(`${at}.url`, "invalid_url", "open_url needs an https URL"));
      }
    }
    if (Array.isArray(raw.children)) {
      walkNodes(raw.children, `${at}.children`, depth + 1, state, ctx);
    }
  }
}

/** Validates an unknown value as `HomeWidgetSpec` v1 and returns a normalized copy. */
export function validateHomeWidgetSpec(raw: unknown): SpecValidation {
  const errors: SpecIssue[] = [];
  if (!isPlainObject(raw)) return { ok: false, errors: [issue("", "invalid", "Spec must be an object")] };
  if (byteLength(raw) > HOME_WIDGET_LIMITS.specBytes) {
    errors.push(issue("", "too_large", `Spec exceeds ${HOME_WIDGET_LIMITS.specBytes} bytes`));
  }
  if (raw.version !== HOME_WIDGET_VERSION) {
    errors.push(issue("version", "unsupported_version", `Spec version must be ${HOME_WIDGET_VERSION}`));
  }
  const title = typeof raw.title === "string" ? raw.title.trim() : "";
  if (!title) errors.push(issue("title", "missing", "Title is required"));
  else if (title.length > HOME_WIDGET_LIMITS.title) {
    errors.push(issue("title", "too_long", `Title exceeds ${HOME_WIDGET_LIMITS.title} characters`));
  }
  const state = checkStateSchema(raw.stateSchema, errors);
  const actions = checkActions(raw.actions, state, errors);
  const connector = checkConnector(raw.connector, errors);
  let platforms: HomeWidgetPlatform[] = [...HOME_WIDGET_PLATFORMS];
  if (raw.platforms !== undefined) {
    if (
      !Array.isArray(raw.platforms) ||
      raw.platforms.length === 0 ||
      raw.platforms.some((p) => typeof p !== "string" || !PLATFORM_SET.has(p))
    ) {
      errors.push(issue("platforms", "invalid", "platforms must list ios, android, web or desktop"));
    } else {
      platforms = [...new Set(raw.platforms as HomeWidgetPlatform[])];
    }
  }
  let accent: HomeWidgetAccent = "lime";
  if (raw.accent !== undefined) {
    if (typeof raw.accent !== "string" || !ACCENT_SET.has(raw.accent)) {
      errors.push(issue("accent", "invalid", "Accent must be a design-system token"));
    } else accent = raw.accent as HomeWidgetAccent;
  }
  const blocks = raw.blocks;
  if (blocks !== undefined) {
    if (!Array.isArray(blocks)) errors.push(issue("blocks", "invalid", "blocks must be an array"));
    else walkNodes(blocks, "blocks", 1, state, { count: 0, errors });
  }
  if (raw.layout !== undefined) {
    const layout = raw.layout;
    if (!isPlainObject(layout) || !isPlainObject(layout.sizes)) {
      errors.push(issue("layout", "invalid", "layout.sizes must be an object"));
    } else {
      const sizes = layout.sizes as Record<string, unknown>;
      const known = Object.keys(sizes).filter((k) => SIZE_SET.has(k));
      if (known.length === 0) errors.push(issue("layout.sizes", "missing", "layout.sizes needs s, m or l"));
      for (const key of known) {
        walkNodes([sizes[key]], `layout.sizes.${key}`, 1, state, { count: 0, errors });
      }
    }
  }
  if (blocks === undefined && raw.layout === undefined) {
    errors.push(issue("layout", "missing", "Spec needs blocks or layout.sizes"));
  }
  let manifest: HomeWidgetManifest | undefined;
  if (raw.manifest !== undefined) {
    if (!isPlainObject(raw.manifest)) {
      errors.push(issue("manifest", "invalid", "manifest must be an object"));
    } else {
      const uses: HomeWidgetManifestUse[] = [];
      const rawUses = Array.isArray(raw.manifest.uses) ? raw.manifest.uses : [];
      for (const [i, u] of rawUses.entries()) {
        if (!isPlainObject(u)) {
          errors.push(issue(`manifest.uses.${i}`, "invalid", "Manifest use must be an object"));
          continue;
        }
        const use: HomeWidgetManifestUse = {};
        if (typeof u.connectorId === "string" && SAFE_CONNECTOR_ID.test(u.connectorId)) use.connectorId = u.connectorId;
        else if (u.connectorId !== undefined)
          errors.push(issue(`manifest.uses.${i}.connectorId`, "invalid", "Invalid connector id"));
        if (typeof u.host === "string" && SAFE_HOST.test(u.host)) use.host = u.host.toLowerCase();
        else if (u.host !== undefined)
          errors.push(issue(`manifest.uses.${i}.host`, "invalid_host", "Host must be a bare domain"));
        if (u.scope === "read" || u.scope === "read_write") use.scope = u.scope;
        if (use.connectorId || use.host) uses.push(use);
      }
      const manifestActions = Array.isArray(raw.manifest.actions)
        ? raw.manifest.actions.filter((a): a is string => typeof a === "string" && SAFE_ACTION_KEY.test(a)).slice(0, 64)
        : [];
      manifest = { uses, ai: raw.manifest.ai === true, actions: manifestActions };
    }
  }
  if (errors.length > 0) return { ok: false, errors };
  const value: HomeWidgetSpec = {
    version: HOME_WIDGET_VERSION,
    title,
    accent,
    platforms,
    stateSchema: state,
    actions,
    ...(typeof raw.icon === "string" ? { icon: raw.icon.slice(0, 40) } : {}),
    ...(raw.kind === "live" || raw.kind === "local" ? { kind: raw.kind } : {}),
    ...(typeof raw.template === "string" ? { template: raw.template.slice(0, 40) } : {}),
    ...(typeof raw.skin === "string" ? { skin: raw.skin.slice(0, 40) } : {}),
    ...(raw.example === true ? { example: true } : {}),
    ...(connector ? { connector } : {}),
    ...(isPlainObject(raw.dataSchema) ? { dataSchema: raw.dataSchema } : {}),
    ...(blocks !== undefined ? { blocks: blocks as HomeWidgetLayoutNode[] } : {}),
    ...(raw.layout !== undefined ? { layout: raw.layout as HomeWidgetSpec["layout"] } : {}),
    manifest: manifest ?? manifestOfSpec({ connector, actions, blocks: blocks as HomeWidgetLayoutNode[] | undefined }),
  };
  if (byteLength(value) > HOME_WIDGET_LIMITS.specBytes) {
    return { ok: false, errors: [issue("", "too_large", `Spec exceeds ${HOME_WIDGET_LIMITS.specBytes} bytes`)] };
  }
  return { ok: true, value };
}

function initialFieldValue(def: StateFieldDef): unknown {
  if (def.type === "counter") return def.initial ?? def.min ?? 0;
  if (def.type === "bool") return def.initial === true;
  if (def.type === "text") return typeof def.initial === "string" ? def.initial : "";
  return Array.isArray(def.initial) ? structuredClone(def.initial) : [];
}

/** Initial state values for a new widget from its stateSchema. */
export function initialStateOf(schema: Record<string, StateFieldDef>): Record<string, unknown> {
  const state: Record<string, unknown> = {};
  for (const [key, def] of Object.entries(schema)) {
    state[key] = initialFieldValue(def);
  }
  return state;
}

/** Rejects values that do not fit a state field; lists accept short JSON rows or strings. */
export function validStateValue(def: StateFieldDef, value: unknown): boolean {
  if (def.type === "counter") {
    return (
      typeof value === "number" &&
      Number.isFinite(value) &&
      Math.trunc(value) === value &&
      value >= (def.min ?? 0) &&
      value <= (def.max ?? 9999)
    );
  }
  if (def.type === "bool") return typeof value === "boolean";
  if (def.type === "text") return typeof value === "string" && value.length <= (def.maxLength ?? 200);
  if (!Array.isArray(value) || value.length > (def.maxItems ?? HOME_WIDGET_LIMITS.listItems)) return false;
  return value.every((row) => {
    if (typeof row === "string") return row.length <= 200;
    if (!isPlainObject(row)) return false;
    return Object.keys(row).length <= 12 && byteLength(row) <= 1024;
  });
}

export type StateApplyResult =
  | { ok: true; state: Record<string, unknown> }
  | { ok: false; path: string; message: string };

/**
 * Applies state operations against the widget's stateSchema (docs/adr/0001): counters sum deltas and clamp to
 * [min, max]; bool, text and list are last-value-wins; one invalid operation rejects the whole batch.
 */
export function applyHomeWidgetStateOps(
  schema: Record<string, StateFieldDef>,
  current: Record<string, unknown>,
  ops: readonly HomeWidgetStateOp[],
): StateApplyResult {
  const next: Record<string, unknown> = { ...current };
  for (const [key, def] of Object.entries(schema)) {
    if (!(key in next)) next[key] = initialFieldValue(def);
  }
  for (const [i, op] of ops.entries()) {
    const at = `ops.${i}`;
    if (
      !isPlainObject(op) ||
      typeof op.opId !== "string" ||
      !op.opId.trim() ||
      typeof op.path !== "string" ||
      typeof op.op !== "string"
    ) {
      return { ok: false, path: at, message: "Operation needs opId, path and op" };
    }
    const def = schema[op.path];
    if (!def) return { ok: false, path: `${at}.path`, message: "Unknown state field" };
    if (def.type === "counter") {
      if (op.op === "inc" || op.op === "dec") {
        const rawBy = typeof op.by === "number" && Number.isFinite(op.by) ? Math.trunc(op.by) : 1;
        if (rawBy < 0 || rawBy > 10000)
          return { ok: false, path: `${at}.by`, message: "Counter delta must be between 0 and 10000" };
        const cur = Number(next[op.path] ?? def.initial ?? 0);
        const delta = op.op === "inc" ? rawBy : -rawBy;
        next[op.path] = Math.max(def.min ?? 0, Math.min(def.max ?? 9999, cur + delta));
      } else if (op.op === "set") {
        if (!validStateValue(def, op.value))
          return { ok: false, path: `${at}.value`, message: "Value outside counter range" };
        next[op.path] = op.value;
      } else {
        return { ok: false, path: `${at}.op`, message: "Counter accepts inc, dec or set" };
      }
    } else if (def.type === "bool") {
      if (op.op === "toggle") next[op.path] = !next[op.path];
      else if (op.op === "set" && typeof op.value === "boolean") next[op.path] = op.value;
      else return { ok: false, path: `${at}.op`, message: "Bool accepts toggle or set boolean" };
    } else if (def.type === "text") {
      if (op.op === "set") {
        if (!validStateValue(def, op.value)) return { ok: false, path: `${at}.value`, message: "Text is too long" };
        next[op.path] = op.value;
      } else return { ok: false, path: `${at}.op`, message: "Text accepts set" };
    } else if (def.type === "list") {
      if (op.op === "set") {
        if (!validStateValue(def, op.value))
          return { ok: false, path: `${at}.value`, message: "List value is invalid or too long" };
        next[op.path] = op.value;
      } else if (op.op === "push") {
        const list = Array.isArray(next[op.path]) ? [...(next[op.path] as unknown[])] : [];
        if (!validStateValue(def, [op.value]))
          return { ok: false, path: `${at}.value`, message: "List row is invalid" };
        list.push(op.value);
        if (list.length > (def.maxItems ?? HOME_WIDGET_LIMITS.listItems))
          return { ok: false, path: `${at}.value`, message: "List is full" };
        next[op.path] = list;
      } else if (op.op === "remove") {
        const list = Array.isArray(next[op.path]) ? [...(next[op.path] as unknown[])] : [];
        const item = op.value;
        const index = list.findIndex((row) =>
          typeof row === "string" || typeof item === "string"
            ? row === item
            : isPlainObject(row) && isPlainObject(item)
              ? row.id !== undefined && row.id === item.id
              : row === item,
        );
        if (index < 0) return { ok: false, path: `${at}.value`, message: "Item is not in the list" };
        list.splice(index, 1);
        next[op.path] = list;
      } else return { ok: false, path: `${at}.op`, message: "List accepts set, push or remove" };
    }
  }
  if (byteLength(next) > HOME_WIDGET_LIMITS.stateBytes) {
    return { ok: false, path: "state", message: `State exceeds ${HOME_WIDGET_LIMITS.stateBytes} bytes` };
  }
  return { ok: true, state: next };
}

/** State as shown on a locked screen: fields marked private become a placeholder. */
export function maskPrivateState(
  schema: Record<string, StateFieldDef>,
  state: Record<string, unknown>,
  locked: boolean,
) {
  if (!locked) return { ...state };
  const out: Record<string, unknown> = { ...state };
  for (const [key, def] of Object.entries(schema)) {
    if (!def.private) continue;
    if (def.type === "text") out[key] = "••••••";
    else if (def.type === "list") out[key] = [];
    else if (def.type === "counter") out[key] = 0;
    else out[key] = false;
  }
  return out;
}

export { byteLength, byteLength as homeWidgetByteLength };
