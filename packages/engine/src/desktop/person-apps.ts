import {
  APPS_LIMITS,
  type AppsCommand,
  type AppsRunReply,
  PERSON_APPS_PROTOCOL,
  type PubSub,
  permissionWaitText,
} from "@dougbot/adapters";
import type { Database } from "@dougbot/db";
import { getAgentCached } from "../agents";
import { MAX_PAGE_TEXT } from "../browser/tools";
import { DESKTOP_SCOPE } from "../browser/types";
import {
  checkDeviceUse,
  type DeviceComputer,
  deviceRequester,
  noteDeviceInUse,
  pickDevice,
  workspaceDevices,
} from "../device-resolve";
import { machineRule, mayUseDevice } from "../devices";
import { callWhenBack, type MachineCaller, MachineRequestError } from "../machine-hub";
import { MachineOfflineError, MachinePausedError, REMOVED_COMPUTER_MESSAGE } from "../machines";
import { machineScope, toolMachineId } from "../right-hand-seats";
import { getSandboxSettings, SANDBOX_SCOPE, SandboxUnavailableError } from "../sandbox";
import type { JsonSchema } from "../tools/json-schema";
import { accessWithNeeds, grantedScopeKeys, isAllowed, toolAccess } from "../tools/scopes";
import type { ToolContext, ToolDefinition, ToolOutput, ToolSource } from "../tools/types";
import { untrustedBlock } from "../untrusted";

/**
 * The person's own apps on their connected computer (ADR 0258): `apps_list`, `apps_read` and `apps_act`, through
 * the runner's `apps.run` and the pinned `agent-desktop`. Off by default on the server (`PERSON_APPS_ENABLED=true` /
 * `enabled: true`), for agents that may use that computer and run code (driving apps reaches what commands reach).
 * The agent reads an app's accessibility tree, acts on an element by its ref, and reads again; the person's pointer
 * and keyboard are never taken. An action that sends, pays, publishes or deletes asks a person exactly as the
 * agent's approvals level says.
 */

export const APPS_TOOLS = ["apps_list", "apps_read", "apps_act"] as const;

const RUN_CODE = { name: "run_code", scope: SANDBOX_SCOPE } as const;

/** The longest one command may take on the computer: `launch` waits for the app, and the first one downloads the CLI. */
const RUN_MS = 120_000;
/** Refs remembered with what they name, for whether acting on one asks a person. */
const REFS_KEPT = 5000;

/** What `apps_act` does, and the `agent-desktop` command it is. */
const ACTIONS = {
  click: "click",
  double_click: "double-click",
  right_click: "right-click",
  type: "type",
  fill: "set-value",
  clear: "clear",
  focus: "focus",
  select: "select",
  toggle: "toggle",
  check: "check",
  uncheck: "uncheck",
  expand: "expand",
  collapse: "collapse",
  scroll: "scroll",
  scroll_to: "scroll-to",
  press: "press",
  open: "launch",
  quit: "close-app",
} as const satisfies Record<string, AppsCommand>;
type AppsAction = keyof typeof ACTIONS;
const isAction = (v: unknown): v is AppsAction => typeof v === "string" && Object.hasOwn(ACTIONS, v);

/** Actions that can send, pay, publish or delete, by the element they land on. Typing and opening can't. */
const MAY_COST: ReadonlySet<AppsAction> = new Set(["click", "double_click", "toggle", "check", "uncheck", "select"]);

/**
 * An element whose name sends, pays, publishes or deletes, in the languages the apps speak.
 * ponytail: words, not the judge's costly question (no model call per click); a plain "OK" that confirms a delete
 * isn't caught. Upgrade to the judge with the dialog's text when that shows up.
 */
const LATIN_COSTLY = [
  "send|pay|buy|purchase|checkout|check out|place order|publish|post|tweet|delete|remove|erase|trash|discard|submit",
  "transfer|confirm|approve|merge|deploy|uninstall|format",
  "enviar|pagar|comprar|publicar|postar|excluir|apagar|eliminar|borrar|remover|confirmar|aprovar|aprobar|transferir",
  "envoyer|payer|acheter|publier|supprimer|effacer|confirmer|approuver",
  "senden|absenden|bezahlen|zahlen|kaufen|veröffentlichen|löschen|entfernen|bestätigen|genehmigen|überweisen",
  "invia|paga|acquista|compra|pubblica|elimina|cancella|conferma|approva",
  "verzenden|versturen|betalen|kopen|publiceren|verwijderen|bevestigen|goedkeuren",
  "kirim|bayar|beli|terbitkan|hapus|konfirmasi|setujui",
  "gönder|öde|satın al|yayınla|sil|onayla",
  "wyślij|zapłać|kup|opublikuj|usuń|potwierdź|zatwierdź",
  "отправить|оплатить|купить|опубликовать|удалить|подтвердить|одобрить",
];
const CJK_COSTLY =
  "送信|支払|購入|公開|投稿|削除|承認|보내기|전송|결제|구매|게시|삭제|승인|发送|付款|支付|购买|发布|删除|批准";
const COSTLY_WORDS = new RegExp(`(?:^|[^\\p{L}])(?:${LATIN_COSTLY.join("|")})(?![\\p{L}])|${CJK_COSTLY}`, "iu");
/**
 * A press that can send or delete: Enter (a message field's), Delete, and any shortcut with a modifier other than Shift
 * (Mail sends on cmd+shift+d, Finder trashes on cmd+delete, cmd+v pastes the person's clipboard). Plain keys (Tab,
 * Escape, arrows, letters) don't.
 */
const SENDING_KEY =
  /(^|\+)(enter|return|delete|backspace|del|forwarddelete)$|(^|\+)(meta|cmd|command|super|win|ctrl|control|alt|option)\+/i;

export const costlyElement = (name: string) => COSTLY_WORDS.test(name);

export type PersonAppsUnavailable =
  | "server_disabled"
  | "no_machine"
  | "machine_removed"
  | "offline"
  | "outdated"
  | "not_ready"
  | "not_reported";

export type PersonAppsStatus =
  | {
      available: true;
      machineId: string;
      machineName: string;
      online: boolean;
      os: string;
      kind: string;
    }
  | {
      available: false;
      code: PersonAppsUnavailable;
      machineId: string | null;
      machineName: string | null;
      reasonCode: string | null;
      detail: string | null;
      text: string;
    };

/** Actionable message for the agent explaining why native local apps can't be used on a computer. */
export function personAppsUnavailableText(
  s: Pick<Extract<PersonAppsStatus, { available: false }>, "code" | "machineName" | "reasonCode" | "detail">,
): string {
  const on = s.machineName ? `the computer ${s.machineName}` : "your computer";
  switch (s.code) {
    case "server_disabled":
      return "Native local app access (apps_list / apps_read / apps_act) is turned off on this server (PERSON_APPS_ENABLED=false). Ask the server administrator to set PERSON_APPS_ENABLED=true and restart the server.";
    case "no_machine":
      return "Using local apps needs a connected personal computer (Windows, macOS, or a Linux desktop), and none is available.";
    case "machine_removed":
      return REMOVED_COMPUTER_MESSAGE;
    case "offline":
      return `${s.machineName ?? "That computer"} is currently offline. Ask its owner to turn it on and make sure the DougBot app is running there.`;
    case "outdated":
      return `The DougBot app on ${s.machineName ?? "that computer"} is too old for using its apps. Tell the person: its owner should update it.`;
    case "not_ready":
      if (s.reasonCode === "apps_own_users") {
        return `Local apps on ${s.machineName ?? "that computer"} can't be used because agents run as separate OS users there (server/system mode). Target a paired personal computer with \`computer\` instead, or check computer_status.`;
      }
      return `The apps on ${s.machineName ?? "that computer"} can't be used${s.detail ? `: ${s.detail}` : ""}.`;
    default:
      return `${on.charAt(0).toUpperCase()}${on.slice(1)} hasn't reported local app support yet. Ask its owner to update or reconnect the DougBot app there.`;
  }
}

/**
 * Whether a specific connected computer can serve native local apps (`hello.apps`, ADR 0258).
 * No switch of its own on the computer: a personal computer on `PERSON_APPS_PROTOCOL` with `apps.available=true` serves them.
 */
export async function machinePersonAppsStatus(
  hub: Pick<MachineCaller, "status"> | undefined,
  orgId: string,
  machineId: string | null,
): Promise<PersonAppsStatus> {
  const no = (
    code: PersonAppsUnavailable,
    id: string | null = null,
    name: string | null = null,
    reasonCode: string | null = null,
    detail: string | null = null,
  ): PersonAppsStatus => ({
    available: false,
    code,
    machineId: id,
    machineName: name,
    reasonCode,
    detail,
    text: personAppsUnavailableText({ code, machineName: name, reasonCode, detail }),
  });
  if (!machineId || !hub) return no("no_machine");
  const status = await hub.status(machineId);
  if (!status || status.orgId !== orgId) return no("machine_removed", machineId);
  if (status.protocol < PERSON_APPS_PROTOCOL) return no("outdated", machineId, status.name);
  const info = status.executors.apps;
  if (!info) return no("not_reported", machineId, status.name);
  if (!info.available) {
    return no("not_ready", machineId, status.name, info.code ?? null, info.reason?.slice(0, 500) ?? null);
  }
  return {
    available: true,
    machineId,
    machineName: status.name,
    online: status.online,
    os: status.os ?? "other",
    kind: status.kind ?? "connected",
  };
}

/**
 * Whether the agent may use the person's apps on its own computer: a connected computer on `PERSON_APPS_PROTOCOL`
 * whose runner can serve them (`hello.apps`). No switch of its own: a computer that is connected serves them.
 */
export async function agentPersonAppsStatus(
  db: Database,
  hub: Pick<MachineCaller, "status"> | undefined,
  orgId: string,
  agentId: string,
): Promise<PersonAppsStatus> {
  const agent = await getAgentCached(db, orgId, agentId);
  const machineId = await toolMachineId(db, agent);
  return machinePersonAppsStatus(hub, orgId, machineId);
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;
const str = (v: unknown) => (typeof v === "string" ? v : "");
const oneLine = (v: unknown, max = 200) => str(v).replace(/\s+/g, " ").trim().slice(0, max);

interface Element {
  role: string;
  name: string;
}

/** One element as a line: `button "Send" [@s1:e3]`, with its value and states. */
function elementLine(n: Record<string, unknown>, depth: number): string {
  const name = oneLine(n.name);
  const value = oneLine(n.value);
  const states = Array.isArray(n.states) ? n.states.filter((s) => typeof s === "string").slice(0, 6) : [];
  const ref = str(n.ref_id);
  return `${"  ".repeat(Math.min(depth, 20))}${oneLine(n.role, 40) || "element"}${name ? ` "${name}"` : ""}${
    value ? ` = "${value}"` : ""
  }${states.length ? ` (${states.join(", ")})` : ""}${ref ? ` [${ref}]` : ""}`;
}

/** A snapshot's tree, or a find's matches, as screen text, and the refs in it. */
export function appsText(data: unknown): { text: string; refs: Map<string, Element>; complete: boolean } {
  const refs = new Map<string, Element>();
  const lines: string[] = [];
  let size = 0;
  const add = (n: Record<string, unknown>, depth: number) => {
    if (size > MAX_PAGE_TEXT) return;
    const line = elementLine(n, depth);
    lines.push(line);
    size += line.length + 1;
    const ref = str(n.ref_id);
    if (ref) refs.set(ref, { role: str(n.role), name: str(n.name) });
  };
  const d = isRecord(data) ? data : {};
  const walk = (n: unknown, depth: number) => {
    if (!isRecord(n)) return;
    add(n, depth);
    if (Array.isArray(n.children)) for (const c of n.children) walk(c, depth + 1);
  };
  if (isRecord(d.tree)) walk(d.tree, 0);
  const matches = Array.isArray(d.matches) ? d.matches : isRecord(d.match) ? [d.match] : [];
  for (const m of matches) if (isRecord(m)) add(m, 0);
  const cut = size > MAX_PAGE_TEXT;
  return { text: lines.join("\n"), refs, complete: d.complete !== false && !cut };
}

/** Screen text is untrusted: any app or page can put words in its windows. */
const screenBlock = (text: string) => untrustedBlock("app screen", text, MAX_PAGE_TEXT);

/** What the agent reads when `agent-desktop` said no. */
function failureText(error: Extract<AppsRunReply, { ok: false }>["error"], machineName: string): string {
  switch (error.code) {
    case "PERM_DENIED":
      return permissionWaitText(machineName, "accessibility");
    case "STALE_REF":
    case "SNAPSHOT_NOT_FOUND":
    case "AMBIGUOUS_TARGET":
      return `${error.message}. The app changed since you read it: read it again (apps_read) and use the new refs.`;
    case "POLICY_DENIED":
      return `${error.message}. That needs the person's own mouse or keyboard, which agents never take: try another element or way (a menu item, a button), or ask the person.`;
    case "APP_NOT_FOUND":
      return `${error.message}. See what is open with apps_list, or open it (apps_act \`open\`).`;
    default:
      return error.retry === "safe"
        ? error.message
        : `${error.message}. It may have happened anyway: read the app again (apps_read) before doing it again.`;
  }
}

/** Runner refusals -> the agent's words. */
function explain(error: unknown, machineName: string): string {
  if (error instanceof MachineOfflineError || error instanceof MachinePausedError) return error.message;
  if (error instanceof MachineRequestError && error.code === "paused") {
    return `The owner paused the computer ${machineName}: nothing new can start there until they resume it. Tell the people.`;
  }
  return error instanceof Error ? error.message : String(error);
}

export interface PersonAppsToolDeps {
  machines?: { hub: MachineCaller };
  pubsub?: PubSub;
  /** Opt-in flag (off by default): when false or omitted, no `apps_*` tools are offered and `apps.run` is refused. */
  enabled?: boolean;
}

const COMPUTER_PROP: JsonSchema = {
  type: "string",
  description:
    "Name or id of the paired personal computer (Windows, macOS, or Linux desktop) whose local apps to use (from computer_status). Leave out for your own computer or when only one paired computer serves local apps.",
  maxLength: 200,
};

const ACT_SCHEMA: JsonSchema = {
  type: "object",
  properties: {
    do: { type: "string", enum: Object.keys(ACTIONS) },
    ref: {
      type: "string",
      description: "The element, as its ref from apps_read (`@s8f3k2p9:e8`). Every action but press, open and quit.",
      maxLength: 60,
    },
    text: {
      type: "string",
      description: "`type`: text typed where the element's cursor is. `fill`: the field's whole new text.",
      maxLength: APPS_LIMITS.text,
    },
    value: { type: "string", description: "`select`: the option's visible text.", maxLength: 300 },
    key: {
      type: "string",
      description: "`press`: keys joined by + (`cmd+s`, `ctrl+f`, `escape`, `tab`), sent to `app`.",
      maxLength: 40,
    },
    app: {
      type: "string",
      description: "`press`, `open` and `quit`: the app by its name as apps_list says it (`Mail`, `TextEdit`).",
      maxLength: 200,
    },
    direction: { type: "string", enum: ["up", "down", "left", "right"] },
    amount: { type: "integer", minimum: 1, maximum: 50, description: "`scroll`: how far (default 3)." },
    computer: COMPUTER_PROP,
  },
  required: ["do"],
  additionalProperties: false,
};

/** `apps_act`'s input as `agent-desktop`'s arguments, or what is missing. */
export function actArgs(
  input: Record<string, unknown>,
): { command: AppsCommand; args: string[]; text?: string } | string {
  const act = input.do;
  if (!isAction(act)) return "Give `do`.";
  const command = ACTIONS[act];
  const ref = str(input.ref).trim();
  const app = str(input.app).trim();
  if (act === "press") {
    const key = str(input.key).trim();
    if (!key || !app) return "`press` needs `key` and `app`.";
    return { command, args: [key, "--app", app] };
  }
  if (act === "open" || act === "quit") return app ? { command, args: [app] } : `\`${act}\` needs \`app\`.`;
  if (!ref) return `\`${act}\` needs \`ref\`: read the app first (apps_read).`;
  if (act === "type" || act === "fill") {
    if (typeof input.text !== "string") return `\`${act}\` needs \`text\`.`;
    return { command, args: [ref], text: input.text };
  }
  if (act === "select") {
    const value = str(input.value);
    return value ? { command, args: [ref, value] } : "`select` needs `value`.";
  }
  if (act === "scroll") {
    const direction = str(input.direction) || "down";
    const amount = typeof input.amount === "number" ? input.amount : 3;
    return { command, args: [ref, "--direction", direction, "--amount", String(amount)] };
  }
  return { command, args: [ref] };
}

/** The app a ref came from, by the snapshot that gave it (`@<snapshot>:eN`). */
const snapshotOf = (ref: string) => /^@([a-z0-9]+):e\d+$/.exec(ref)?.[1] ?? null;

export function createPersonAppsToolSource(deps: PersonAppsToolDeps): ToolSource {
  const hub = deps.machines?.hub;
  const enabled = deps.enabled === true;
  /** Ref -> what it names, for whether acting on it asks a person. */
  const refs = new Map<string, Element>();
  /** Snapshot -> the app and computer it read, so an action's answer reads that same app and computer again. */
  const snapshotApps = new Map<string, { app: string; machineId: string }>();
  const remember = (found: Map<string, Element>, app: string, machineId: string) => {
    for (const [ref, e] of found) {
      refs.delete(ref);
      refs.set(ref, e);
      const snap = snapshotOf(ref);
      if (snap) snapshotApps.set(snap, { app, machineId });
    }
    while (refs.size > REFS_KEPT) refs.delete(refs.keys().next().value as string);
    while (snapshotApps.size > REFS_KEPT) snapshotApps.delete(snapshotApps.keys().next().value as string);
  };

  /** Paired personal computers accessible to the requester that currently serve native local apps. */
  async function accessibleAppsComputers(ctx: ToolContext): Promise<{
    ready: DeviceComputer[];
    unavailable: { computer: DeviceComputer; status: Extract<PersonAppsStatus, { available: false }> }[];
    offline: DeviceComputer[];
  }> {
    if (!hub) return { ready: [], unavailable: [], offline: [] };
    const { computers } = await workspaceDevices(ctx.db, ctx.orgId);
    const connected = computers.filter((c) => c.kind === "connected");
    if (connected.length === 0) return { ready: [], unavailable: [], offline: [] };
    const requester = await deviceRequester(ctx);
    if (!requester) return { ready: [], unavailable: [], offline: [] };
    const ready: DeviceComputer[] = [];
    const unavailable: { computer: DeviceComputer; status: Extract<PersonAppsStatus, { available: false }> }[] = [];
    const offline: DeviceComputer[] = [];
    for (const c of connected) {
      const allowed = await mayUseDevice(ctx.db, ctx.orgId, requester, machineRule(c), { runId: ctx.runId });
      if (!allowed) continue;
      const st = await machinePersonAppsStatus(hub, ctx.orgId, c.id);
      if (!st.available) {
        unavailable.push({ computer: c, status: st });
        continue;
      }
      if (!st.online) {
        offline.push(c);
        continue;
      }
      ready.push(c);
    }
    return { ready, unavailable, offline };
  }

  /** Whether `apps_act` with this input only does what can be undone (no card at the default level). */
  const asksNobody = (input: Record<string, unknown>) => {
    if (!isAction(input.do)) return true;
    if (input.do === "press") return !SENDING_KEY.test(str(input.key).replace(/\s+/g, ""));
    // A line break typed in a chat field is its Enter.
    if (input.do === "type") return !/[\r\n]/.test(str(input.text));
    if (!MAY_COST.has(input.do)) return true;
    const e = refs.get(str(input.ref).trim());
    // A ref this server never read (another replica, a restart): asked, to be sure.
    return e !== undefined && !costlyElement(e.name);
  };

  async function gate(ctx: ToolContext, granted?: Set<string>): Promise<{ refused: string } | { approvals: boolean }> {
    if (!enabled) {
      return {
        refused: personAppsUnavailableText({
          code: "server_disabled",
          machineName: null,
          reasonCode: null,
          detail: null,
        }),
      };
    }
    const keys = granted ?? (await grantedScopeKeys(ctx.db, ctx.orgId, ctx.agentId));
    if (!isAllowed(toolAccess(keys, RUN_CODE))) {
      return {
        refused:
          "Using apps on your computer can run anything there, and you may not run code. An admin or your owner can give you Run code; say so.",
      };
    }
    const settings = await getSandboxSettings(ctx.db, ctx.orgId);
    if (!settings.enabled) {
      return {
        refused:
          "Using apps on your computer can run anything there, and running code is turned off for this organization. Tell the people.",
      };
    }
    return { approvals: settings.requireApproval };
  }

  /** Resolves the computer to run `apps.run` on: explicit `computer`, else the agent's own, else the requester's paired PC. */
  async function resolveTarget(
    ctx: ToolContext,
    askedComputer: string | undefined,
    why: string,
  ): Promise<
    | {
        machineId: string;
        machineName: string;
        computer?: DeviceComputer;
        requester?: string | null;
      }
    | { refused: string }
  > {
    if (!hub) return { refused: "Connected computers are not available on this server." };
    const asked = askedComputer?.trim() ?? "";
    if (asked) {
      const { computers } = await workspaceDevices(ctx.db, ctx.orgId);
      const picked = pickDevice(computers, asked, "computer");
      if (!picked.ok) return { refused: picked.message };
      const comp = picked.item;
      const allowed = await checkDeviceUse(
        { db: ctx.db, ...(deps.pubsub ? { pubsub: deps.pubsub } : {}) },
        ctx,
        { kind: "computer", computer: comp },
        why,
      );
      if (!allowed.ok) return { refused: allowed.message };
      const st = await machinePersonAppsStatus(hub, ctx.orgId, comp.id);
      if (!st.available) return { refused: st.text };
      if (!st.online) {
        return {
          refused: personAppsUnavailableText({
            code: "offline",
            machineName: st.machineName,
            reasonCode: null,
            detail: null,
          }),
        };
      }
      return { machineId: st.machineId, machineName: st.machineName, computer: comp, requester: allowed.requester };
    }
    const own = await agentPersonAppsStatus(ctx.db, hub, ctx.orgId, ctx.agentId);
    if (own.available) return { machineId: own.machineId, machineName: own.machineName };
    const paired = await accessibleAppsComputers(ctx);
    if (paired.ready.length === 1) {
      const comp = paired.ready[0] as DeviceComputer;
      const allowed = await checkDeviceUse(
        { db: ctx.db, ...(deps.pubsub ? { pubsub: deps.pubsub } : {}) },
        ctx,
        { kind: "computer", computer: comp },
        why,
      );
      if (!allowed.ok) return { refused: allowed.message };
      return { machineId: comp.id, machineName: comp.name, computer: comp, requester: allowed.requester };
    }
    if (paired.ready.length > 1) {
      return {
        refused: `More than one connected computer serves local apps (${paired.ready.map((c) => `"${c.name}"`).join(", ")}). Name which one in \`computer\`.`,
      };
    }
    const firstOffline = paired.offline[0];
    if (firstOffline) {
      return {
        refused: personAppsUnavailableText({
          code: "offline",
          machineName: firstOffline.name,
          reasonCode: null,
          detail: null,
        }),
      };
    }
    const firstUnavailable = paired.unavailable[0];
    if (firstUnavailable) return { refused: firstUnavailable.status.text };
    return { refused: own.text };
  }

  /** Runs one command on the resolved computer, or says why it can't. */
  async function run(
    ctx: ToolContext,
    command: AppsCommand,
    args: string[],
    opts: { text?: string; computer?: string; label?: string } = {},
  ): Promise<{ reply: AppsRunReply; machineId: string; machineName: string } | { refused: string }> {
    const g = await gate(ctx);
    if ("refused" in g) return { refused: g.refused };
    if (!hub) return { refused: "Connected computers are not available on this server." };
    const target = await resolveTarget(ctx, opts.computer, opts.label ?? command);
    if ("refused" in target) return { refused: target.refused };
    const caller = hub;
    try {
      const agent = await machineScope(caller, ctx, target.machineId);
      if (target.computer) {
        await noteDeviceInUse(
          { db: ctx.db, ...(deps.pubsub ? { pubsub: deps.pubsub } : {}) },
          ctx,
          { kind: "computer", computer: target.computer },
          target.requester ?? null,
          opts.label,
        );
      }
      const reply = await callWhenBack(
        caller,
        target.machineId,
        () =>
          caller.call<"apps.run">(
            target.machineId,
            { op: "apps.run", agent, command, args, ...(opts.text !== undefined ? { text: opts.text } : {}) },
            { signal: ctx.signal, timeoutMs: RUN_MS },
          ),
        ctx.signal,
      );
      return { reply, machineId: target.machineId, machineName: target.machineName };
    } catch (error) {
      if (error instanceof SandboxUnavailableError) return { refused: error.message };
      return { refused: explain(error, target.machineName) };
    }
  }

  /** An app read (`snapshot` or `find`) as the agent's screen text, its refs remembered. */
  async function read(
    ctx: ToolContext,
    app: string,
    args: string[],
    find: boolean,
    computer?: string,
  ): Promise<ToolOutput> {
    const done = await run(ctx, find ? "find" : "snapshot", ["--app", app, ...args], {
      computer,
      label: `Read ${app}`,
    });
    if ("refused" in done) return { content: done.refused, isError: true };
    if (!done.reply.ok) return { content: failureText(done.reply.error, done.machineName), isError: true };
    const seen = appsText(done.reply.data);
    remember(seen.refs, app, done.machineId);
    if (!seen.text) {
      return {
        content: find
          ? `Nothing in ${app} matches. Read the whole app (apps_read without \`find\`) to look yourself.`
          : `${app} shows nothing you can act on now (no window, or it draws its own controls).`,
      };
    }
    const partial = seen.complete ? "" : "\nThis is only part of it: name a region with `root` to read inside it.";
    return { content: `${app} on ${done.machineName}:${partial}\n${screenBlock(seen.text)}` };
  }

  const tool = (
    name: (typeof APPS_TOOLS)[number],
    description: string,
    inputSchema: JsonSchema,
    execute: ToolDefinition["execute"],
    extra: Partial<ToolDefinition> = {},
  ): ToolDefinition => ({
    name,
    description,
    inputSchema,
    scope: DESKTOP_SCOPE,
    needs: RUN_CODE,
    readsOutside: true,
    execute,
    ...extra,
  });

  const loop =
    "The loop: apps_read the app, act on one element by its ref with apps_act (its answer shows the app again), and check what changed before the next step.";

  const definitions: ToolDefinition[] = [
    tool(
      "apps_list",
      `Lists the native local apps open on a connected personal computer (Windows, macOS, or Linux desktop), by the names apps_read and apps_act take. Pass \`computer\` to target a paired PC while keeping your main server as default. Does not control web browsers (use person_browser_* for the person's personal browser tab, or browser_do for your own browser). ${loop}`,
      { type: "object", properties: { computer: COMPUTER_PROP }, additionalProperties: false },
      async (input, ctx) => {
        const done = await run(ctx, "list-apps", [], {
          computer: str(input.computer).trim() || undefined,
          label: "List open apps",
        });
        if ("refused" in done) return { content: done.refused, isError: true };
        if (!done.reply.ok) return { content: failureText(done.reply.error, done.machineName), isError: true };
        const data = isRecord(done.reply.data) ? done.reply.data : {};
        const names = (Array.isArray(data.apps) ? data.apps : [])
          .map((a) => (isRecord(a) ? oneLine(a.name, 100) : ""))
          .filter((n) => n && !/dougbot|agentes/i.test(n));
        return {
          content: names.length
            ? `Open on ${done.machineName}:\n${screenBlock(names.join("\n"))}\nAn app that isn't open: apps_act \`open\`.`
            : `No apps are open on ${done.machineName}.`,
        };
      },
    ),
    tool(
      "apps_read",
      `Reads one native local app on a connected personal computer as text: its window's buttons, fields, menus and lists, one per line, each element you can act on with its ref (\`[@s8f3k2p9:e8]\`). Pass \`computer\` to target a paired PC (e.g. a Windows PC) while keeping a Linux server as main computer. For native apps with no API or connector; for the person's own Chrome tab use person_browser_*, and for independent web pages use browser_do. Give \`find\` to get only the elements that match some words, or \`root\` (a ref) to read inside one region of a big app. ${loop} Refs belong to their read: after the app changes, read it again.`,
      {
        type: "object",
        properties: {
          app: { type: "string", description: "The app, as apps_list names it.", maxLength: 200 },
          find: {
            type: "string",
            description: "Only the elements whose name, value or text has these words.",
            maxLength: 200,
          },
          root: { type: "string", description: "A ref of a region (a list, a pane) to read inside.", maxLength: 60 },
          computer: COMPUTER_PROP,
        },
        required: ["app"],
        additionalProperties: false,
      },
      async (input, ctx) => {
        const app = str(input.app).trim();
        if (!app) return { content: "Give `app`.", isError: true };
        const computer = str(input.computer).trim() || undefined;
        const find = str(input.find).trim();
        if (find) return read(ctx, app, ["--text", find, "--limit", "40"], true, computer);
        const root = str(input.root).trim();
        return read(ctx, app, ["-i", "--compact", ...(root ? ["--root", root] : [])], false, computer);
      },
    ),
    tool(
      "apps_act",
      `Does one thing in a native local app on a connected personal computer: clicks, types or fills a field, picks an option, ticks a box, scrolls, presses keys in an app, opens or quits an app. Pass \`computer\` to target a paired PC (e.g. a Windows PC) while keeping a Linux server as main computer. It works through the system's accessibility, never the person's mouse or keyboard, so they can keep working. Name the element by its ref from apps_read. ${loop} An action that may have happened isn't repeated blindly: read the app again first. Sending, paying, publishing or deleting asks a person first when your approvals say so.`,
      ACT_SCHEMA,
      async (input, ctx) => {
        const shaped = actArgs(input);
        if (typeof shaped === "string") return { content: shaped, isError: true };
        const snap = snapshotOf(str(input.ref).trim());
        const remembered = snap ? snapshotApps.get(snap) : undefined;
        const computer = str(input.computer).trim() || remembered?.machineId || undefined;
        const appHint = remembered?.app || str(input.app).trim();
        const done = await run(ctx, shaped.command, shaped.args, {
          text: shaped.text,
          computer,
          label: appHint ? `${input.do} in ${appHint}` : `App ${input.do}`,
        });
        if ("refused" in done) return { content: done.refused, isError: true };
        if (!done.reply.ok) return { content: failureText(done.reply.error, done.machineName), isError: true };
        const app = appHint;
        const did = `Done: ${input.do}${app ? ` in ${app}` : ""}. Nothing proves it worked until you see it.`;
        if (!app || input.do === "quit") return { content: did };
        const after = await read(ctx, app, ["-i", "--compact"], false, done.machineId);
        return { content: `${did}\nThe app now:\n${after.content}` };
      },
      { sensitive: true, asksNobody },
    ),
  ];

  return {
    name: "apps",
    async tools(ctx) {
      if (!enabled || !hub) return [];
      const granted = await grantedScopeKeys(ctx.db, ctx.orgId, ctx.agentId);
      if (!definitions.some((t) => isAllowed(accessWithNeeds(granted, t).state))) return definitions;
      const g = await gate(ctx, granted);
      if ("refused" in g) return [];
      const own = await agentPersonAppsStatus(ctx.db, hub, ctx.orgId, ctx.agentId);
      if (!own.available) {
        const paired = await accessibleAppsComputers(ctx);
        if (paired.ready.length === 0) return [];
      }
      // Where every command asks a person first, so does every action in an app.
      return g.approvals
        ? definitions.map((t) => (t.name === "apps_act" ? { ...t, asksNobody: undefined } : t))
        : definitions;
    },
  };
}
