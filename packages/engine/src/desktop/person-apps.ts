import { setTimeout as delay } from "node:timers/promises";
import {
  APPS_LIMITS,
  APPS_WAYLAND_OPT_IN,
  type AppsCommand,
  type AppsRunReply,
  isProtectedAppElement,
  PERSON_APPS_PROTOCOL,
  type PubSub,
  permissionWaitText,
} from "@dougbot/adapters";
import { and, type Database, eq, inArray, isNotNull, isNull, or, schema, sql } from "@dougbot/db";
import { getAgentCached, workspaceHomeId } from "../agents";
import { UUID } from "../authority";
import { MAX_PAGE_TEXT } from "../browser/tools";
import { DESKTOP_SCOPE } from "../browser/types";
import { cachesEnabled, hasOrgResource, TtlCache } from "../cache";
import { callWhenBack, type MachineCaller, MachineRequestError } from "../machine-hub";
import { REMOVED_COMPUTER_MESSAGE } from "../machines";
import { RIGHT_HAND } from "../right-hand";
import { machineScope, seatOn } from "../right-hand-seats";
import { getSandboxSettings, SANDBOX_SCOPE, SandboxUnavailableError } from "../sandbox";
import { APPROVAL_DETAIL_CHARS } from "../tools/gateway";
import { canonicalJson, type JsonSchema } from "../tools/json-schema";
import { accessWithNeeds, freshGrantedKeys, grantedScopeKeys, isAllowed } from "../tools/scopes";
import type { ToolContext, ToolDefinition, ToolOutput, ToolSource } from "../tools/types";
import { untrustedBlock } from "../untrusted";
import { AppChanges } from "./app-changes";
import { type AppGuide, exactVoiceControl, snapshotOf } from "./app-guide";
import {
  approvedControl,
  controlCheck,
  interactivePerson,
  OWNER_ONLY,
  type PersonalComputer,
  personalApprovers,
} from "./personal-control";
import { namedVoiceControl, voiceGuideTarget } from "./spoken-control";
import { appsOptedIn } from "./status";

/**
 * The person's own apps on their connected computer (ADR 0258): `apps_list`, `apps_read` and `apps_act`, through
 * the runner's `apps.run` and the pinned `agent-desktop`. Off by default on the server (`PERSON_APPS_ENABLED=true` /
 * `enabled: true`), for agents that may use that computer and run code (driving apps reaches what commands reach).
 * The agent reads an app's accessibility tree, acts on an element by its ref, and reads again.
 * Only the interactive owner can use them and each action needs their own card.
 */

export const APPS_TOOLS = ["apps_list", "apps_read", "apps_act"] as const;
type AppTool = (typeof APPS_TOOLS)[number];

const RUN_CODE = { name: "run_code", scope: SANDBOX_SCOPE } as const;

/** The longest one command may take on the computer: `launch` waits for the app, and the first one downloads the CLI. */
const RUN_MS = 120_000;
const SNAPSHOTS_KEPT = 5000;

/** What `apps_act` does, and the `agent-desktop` command it is. */
const ACTIONS = {
  point: "hover",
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

export type PersonAppsUnavailable =
  | "server_disabled"
  | "no_machine"
  | "machine_removed"
  | "offline"
  | "outdated"
  | "not_ready"
  | "not_reported";

export type MachineAppsStatus =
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
  s: Pick<Extract<MachineAppsStatus, { available: false }>, "code" | "machineName" | "reasonCode" | "detail">,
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
): Promise<MachineAppsStatus> {
  const no = (
    code: PersonAppsUnavailable,
    id: string | null = null,
    name: string | null = null,
    reasonCode: string | null = null,
    detail: string | null = null,
  ): MachineAppsStatus => ({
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

const WAYLAND_GUIDE =
  "This Wayland session cannot move the mouse. Guide the person by the control's visible name and role. Do not click, focus, or substitute another action for pointing.";
type AppComputer = PersonalComputer & { wayland?: true };
export type PersonAppsStatus = ({ available: true } & AppComputer) | { available: false; text: string };

/**
 * Whether the agent may use the person's apps on its computer: a connected computer on `PERSON_APPS_PROTOCOL`
 * whose runner serves them (`hello.apps`) for the person who paired it.
 */
export async function agentPersonAppsStatus(
  db: Database,
  hub: Pick<MachineCaller, "status"> | undefined,
  orgId: string,
  agentId: string,
  person?: string,
  control?: ToolContext["personalControl"],
): Promise<PersonAppsStatus> {
  const no = (text: string) => ({ available: false as const, text });
  if (!hub) return no("Connected computers are not available on this server.");
  if (control?.machineId !== undefined && !UUID.test(control.machineId)) return no(OWNER_ONLY);
  const { agents, machines } = schema;
  const computers = await db
    .select({ id: machines.id, kind: machines.kind, owner: machines.pairedByUserId, builtin: agents.builtin })
    .from(agents)
    .innerJoin(
      machines,
      and(
        eq(machines.orgId, agents.orgId),
        or(
          eq(machines.id, agents.machineId),
          // A system server cannot expose its users' desktops. Only consider
          // the requester's own connected PC, under the same local opt-in.
          person
            ? and(
                eq(machines.kind, "connected"),
                sql`exists (
            select 1 from ${machines} assigned where assigned.id = ${agents.machineId}
            and assigned.org_id = ${agents.orgId} and assigned.deleted_at is null
            and assigned.executors->>'mode' = 'system'
          )`,
              )
            : undefined,
          person ? and(isNull(agents.machineId), eq(agents.builtin, RIGHT_HAND)) : undefined,
        ),
      ),
    )
    .where(
      and(
        eq(agents.orgId, orgId),
        eq(agents.id, agentId),
        isNull(agents.archivedAt),
        isNull(agents.deletedAt),
        inArray(machines.kind, ["connected", "host"]),
        control ? and(eq(machines.os, "darwin"), eq(machines.belongsToWorkspace, false)) : undefined,
        control?.machineId ? eq(machines.id, control.machineId) : undefined,
        person ? eq(machines.pairedByUserId, person) : isNotNull(machines.pairedByUserId),
        sql`${machines.executors}->>'mode' is distinct from 'system'`,
        isNotNull(machines.tokenHash),
        isNull(machines.deletedAt),
      ),
    );
  const isHome = (computer: (typeof computers)[number]) => computer.builtin === RIGHT_HAND && computer.kind === "host";
  const home = computers.some(isHome) ? await workspaceHomeId(db, orgId) : undefined;
  const candidates = await Promise.all(
    computers.map(async (computer): Promise<PersonAppsStatus> => {
      const machineId = computer.id;
      if (!computer.owner || (isHome(computer) && home !== machineId)) return no(OWNER_ONLY);
      const status = await hub.status(machineId);
      if (!status || status.id !== machineId || status.orgId !== orgId) return no(REMOVED_COMPUTER_MESSAGE);
      if (
        (control && status.os !== "darwin") ||
        status.kind !== computer.kind ||
        (status.pairedByUserId !== undefined && status.pairedByUserId !== computer.owner) ||
        status.mode === "system" ||
        status.executors.mode === "system" ||
        !status.online ||
        status.paused
      )
        return no(OWNER_ONLY);
      if (status.protocol < PERSON_APPS_PROTOCOL) {
        return no(
          `The DougBot app on ${status.name} is too old for using its apps. Tell the person: its owner should update it.`,
        );
      }
      const info = status.executors.apps;
      if (info?.available !== true) {
        return no(`The apps on ${status.name} can't be used${info?.reason ? `: ${info.reason}` : ""}.`);
      }
      if (!appsOptedIn(status)) return no("The computer's owner must enable app control locally in DougBot.");
      return {
        available: true,
        machineId,
        machineName: status.name,
        ownerUserId: computer.owner,
        ...(info.code === APPS_WAYLAND_OPT_IN ? { wayland: true as const } : {}),
      };
    }),
  );
  const eligible = candidates.filter((candidate) => candidate.available);
  if (eligible.length > 1) return no("More than one of your computers has app control enabled. Enable it on just one.");
  return eligible[0] ?? (candidates.length === 1 ? candidates[0] : undefined) ?? no(OWNER_ONLY);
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

const buttonKey = (name: string) => name.normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase();
const spokenLabel = (name: string) => name.normalize("NFC").toLowerCase();

/** A snapshot's tree, or a find's matches, as screen text, and the refs in it. */
export function appsText(data: unknown) {
  const refs = new Map<string, Element>();
  const disabledRefs = new Set<string>();
  const buttons = new Map<string, string | null>();
  const unavailable = (node: Record<string, unknown>) =>
    isProtectedAppElement(node) ||
    node.hidden === true ||
    node.visible === false ||
    (Array.isArray(node.states) && node.states.some((state) => /^(?:hidden|invisible)$/i.test(str(state))));
  const lines: string[] = [];
  let size = 0;
  const add = (n: Record<string, unknown>, depth: number, disabled: boolean) => {
    if (size > MAX_PAGE_TEXT) return;
    const line = elementLine(n, depth);
    lines.push(line);
    size += line.length + 1;
    const ref = str(n.ref_id);
    if (/^(?:ax|push[ _-]?)?button$/i.test(str(n.role))) {
      const key = buttonKey(str(n.name));
      buttons.set(key, disabled || buttons.has(key) ? null : ref);
    }
    if (ref && disabled) disabledRefs.add(ref);
    if (ref) refs.set(ref, { role: str(n.role), name: str(n.name) });
  };
  const d = isRecord(data) ? data : {};
  const disabled = (node: Record<string, unknown>) =>
    node.disabled === true ||
    node.enabled === false ||
    (Array.isArray(node.states) &&
      node.states.some((state) => /^(?:disabled|unavailable|insensitive)$/i.test(str(state))));
  const walk = (n: unknown, depth: number, parentDisabled = false) => {
    if (!isRecord(n) || unavailable(n)) return;
    const inactive = parentDisabled || disabled(n);
    add(n, depth, inactive);
    if (Array.isArray(n.children)) for (const c of n.children) walk(c, depth + 1, inactive);
  };
  if (isRecord(d.tree)) walk(d.tree, 0);
  const matches = Array.isArray(d.matches) ? d.matches : isRecord(d.match) ? [d.match] : [];
  for (const m of matches) if (isRecord(m) && !unavailable(m)) add(m, 0, disabled(m));
  const cut = size > MAX_PAGE_TEXT;
  const wholeTree = d.complete === true && !cut && isRecord(d.tree) && !matches.length;
  if (!wholeTree) buttons.clear();
  return { text: lines.join("\n"), refs, buttons, disabledRefs, wholeTree, complete: d.complete !== false && !cut };
}

function spokenPointTarget(guide: string, seen: ReturnType<typeof appsText>) {
  if (!guide.startsWith("button ")) return null;
  const label = guide.slice("button ".length);
  const ref = seen.buttons.get(buttonKey(label));
  if (!ref || !snapshotOf(ref)) return null;
  const button = seen.refs.get(ref);
  return button && spokenLabel(button.name) === spokenLabel(label) ? { ...button, ref } : null;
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
      return `${error.message}. Try another accessible element (a menu item, a button), or ask the person to take over.`;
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
  if (error instanceof MachineRequestError && error.code === "paused") {
    return `The owner paused the computer ${machineName}: nothing new can start there until they resume it. Tell the people.`;
  }
  return error instanceof Error ? error.message : String(error);
}

export interface PersonAppsToolDeps {
  pubsub?: PubSub;
  machines?: { hub: MachineCaller };
  guide?: AppGuide;
  /** Opt-in flag (off by default): when false or omitted, no `apps_*` tools are offered and `apps.run` is refused. */
  enabled?: boolean;
}

const actSchema = (wayland = false, guided = false): JsonSchema => ({
  type: "object",
  properties: {
    do: { type: "string", enum: Object.keys(ACTIONS).filter((action) => !wayland || action !== "point") },
    button: {
      type: "string",
      maxLength: 100,
      description:
        "For an explicit request to click a named button, use do=click, app and the exact button label without ref. Requires a single visible match and owner confirmation. Never for pointing.",
    },
    ...(guided && !wayland
      ? {
          guide: {
            type: "string" as const,
            maxLength: 200,
            description:
              "For an explicit request to point without clicking, prefer do=point with app and guide (control name and role) instead of ref. Looks up the control and requests one approval. No field values or secrets.",
          },
        }
      : {}),
    ref: {
      type: "string",
      description:
        "The element, as its ref from apps_read (`@s8f3k2p9:e8`). Omit for a named button, guided pointing, press, open and quit.",
      maxLength: 60,
    },
    text: {
      type: "string",
      description: "`type`: text typed where the element's cursor is. `fill`: the field's whole new text.",
      maxLength: Math.min(APPS_LIMITS.text, APPROVAL_DETAIL_CHARS),
    },
    value: { type: "string", description: "`select`: the option's visible text.", maxLength: 300 },
    key: {
      type: "string",
      description: "`press`: keys joined by + (`cmd+s`, `ctrl+f`, `escape`, `tab`), sent to `app`.",
      maxLength: 40,
    },
    app: {
      type: "string",
      description:
        "Named button, guided pointing, `press`, `open` and `quit`: the app by its name as apps_list says it (`Mail`, `TextEdit`).",
      maxLength: 200,
    },
    direction: { type: "string", enum: ["up", "down", "left", "right"] },
    amount: { type: "integer", minimum: 1, maximum: 50, description: "`scroll`: how far (default 3)." },
  },
  required: ["do"],
  additionalProperties: false,
});

let actSchemaDefault: JsonSchema | undefined;
let actSchemaGuided: JsonSchema | undefined;
let actSchemaWayland: JsonSchema | undefined;
const getActSchema = (wayland: boolean, guided: boolean): JsonSchema => {
  if (wayland) {
    if (!actSchemaWayland) actSchemaWayland = actSchema(true, false);
    return actSchemaWayland;
  }
  if (guided) {
    if (!actSchemaGuided) actSchemaGuided = actSchema(false, true);
    return actSchemaGuided;
  }
  if (!actSchemaDefault) actSchemaDefault = actSchema(false, false);
  return actSchemaDefault;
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
  if (
    act === "point" &&
    (!snapshotOf(ref) || Object.keys(input).some((key) => !["do", "ref", "personalMachineId"].includes(key)))
  )
    return "`point` takes just one `ref` from apps_read, without other arguments.";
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

/** Resolve a private voice call to the caller's own connected machine before audio starts.
 * The right hand uses a personal seat here even when it runs on another machine. */
export async function localPointerScope(
  db: Database,
  hub: MachineCaller,
  orgId: string,
  agentId: string,
  person: string,
) {
  const keys = await freshGrantedKeys(db, orgId, agentId);
  if (
    !isAllowed(accessWithNeeds(keys, { name: "apps_act", scope: DESKTOP_SCOPE, needs: RUN_CODE }).state) ||
    !(await getSandboxSettings(db, orgId)).enabled
  )
    return;
  const status = await agentPersonAppsStatus(db, hub, orgId, agentId, person);
  if (!status.available || status.wayland || status.ownerUserId !== person) return;
  const agent = await getAgentCached(db, orgId, agentId);
  if (!agent) return;
  const machineId = status.machineId;
  if (agent.builtin !== RIGHT_HAND) return { machineId, scopeId: agentId };
  const target = await hub.status(machineId);
  if (
    target?.kind !== "connected" ||
    target.orgId !== orgId ||
    target.id !== machineId ||
    !target.online ||
    target.paused ||
    target.mode === "system"
  )
    return;
  const seat = await seatOn(
    db,
    agent,
    person,
    { id: machineId, orgId, name: target.name, system: false, kind: "connected" },
    async (id) => hub.agentsChanged?.(id),
  );
  if (seat.ok && seat.scope) return { machineId, scopeId: seat.scope.id };
}

export function createPersonAppsToolSource(deps: PersonAppsToolDeps): ToolSource {
  const hub = deps.machines?.hub;
  const enabled = deps.enabled === true;
  /** Snapshot -> the app it read, so an action's answer can read that app again. */
  const changes = new AppChanges();
  const snapshotApps = new Map<string, string>();
  const snapshotKey = (ctx: ToolContext, machineId: string, snapshot: string) =>
    `${ctx.orgId}:${ctx.agentId}:${ctx.runId}:${machineId}:${snapshot}`;
  const pointLabels = new TtlCache<string>(APPS_LIMITS.pointMs, SNAPSHOTS_KEPT);
  const clickLabels = new TtlCache<string>(APPS_LIMITS.pointMs, SNAPSHOTS_KEPT);
  const exactLabel = (label: string, limit: number) =>
    label.length > 0 && label.length <= limit && label === oneLine(label, limit) && !/[\p{Cc}\p{Cf}·"\\]/u.test(label);
  const displayLabel = (label: string, length: number) => oneLine(label.replace(/[\p{Cc}\p{Cf}]/gu, " "), length);
  const rememberPoint = (ctx: ToolContext, machineId: string, app: string, ref: string, element: Element) => {
    const name = displayLabel(element.name, 100);
    if (!name || !snapshotOf(ref)) return;
    const key = snapshotKey(ctx, machineId, ref);
    pointLabels.set(key, `${displayLabel(app, 64)} · ${displayLabel(element.role, 32)} ${JSON.stringify(name)}`);
  };

  async function gate(
    ctx: ToolContext,
    name: AppTool,
    granted?: Set<string>,
  ): Promise<{ refused: string } | AppComputer> {
    if (!enabled) {
      return {
        refused:
          "Using apps on your computer is turned off on this server (PERSON_APPS_ENABLED). Tell whoever runs it if you need it.",
      };
    }
    const keys = granted ?? (await freshGrantedKeys(ctx.db, ctx.orgId, ctx.agentId));
    if (!isAllowed(accessWithNeeds(keys, { name, scope: DESKTOP_SCOPE, needs: RUN_CODE }).state))
      return { refused: "Using apps on your computer requires both Desktop use and Run code." };
    const settings = await getSandboxSettings(ctx.db, ctx.orgId);
    if (!settings.enabled) {
      return {
        refused:
          "Using apps on your computer can run anything there, and running code is turned off for this organization. Tell the people.",
      };
    }
    const person = await interactivePerson(ctx);
    if (!person) return { refused: OWNER_ONLY };
    const status = await agentPersonAppsStatus(ctx.db, hub, ctx.orgId, ctx.agentId, person, ctx.personalControl);
    if (!status.available) return { refused: status.text };
    return status.ownerUserId === person ? status : { refused: OWNER_ONLY };
  }

  // A dropped acknowledgement must not turn a fresh approval into a second send.
  // Keep only a digest, never typed text or a key. Scope to the run and paired computer.
  const unresolved = new TtlCache<true>(30 * 60_000, 1024);
  const reads = new TtlCache<number>(30 * 60_000, 1024);
  const pending = new Set<string>();
  const uncertain =
    "Delivery unknown. Inspect the app with apps_read and confirm the result before retrying. Never replay the previous action automatically.";
  /** Runs one command on the agent's computer, or says why it can't. */
  async function run(
    ctx: ToolContext,
    command: AppsCommand,
    args: string[],
    options: { text?: string; action?: Record<string, unknown>; machineId?: string } = {},
  ): Promise<({ reply: AppsRunReply } & AppComputer) | { refused: string; uncertain?: true }> {
    const name =
      command === "list-apps" ? "apps_list" : command === "snapshot" || command === "find" ? "apps_read" : "apps_act";
    const status = await gate(ctx, name);
    if ("refused" in status) return status;
    if (name === "apps_act" && (!options.action || !approvedControl(ctx, options.action, status)))
      return { refused: OWNER_ONLY };
    if (options.machineId && options.machineId !== status.machineId) return { refused: OWNER_ONLY };
    if (!hub) return { refused: "Connected computers are not available on this server." };
    const caller = hub;
    const receiptKey =
      name === "apps_act" && command !== "hover"
        ? [
            ctx.orgId,
            ctx.agentId,
            ctx.runId,
            status.machineId,
            status.ownerUserId,
            options.action?.ref ? 0 : (reads.get(snapshotKey(ctx, status.machineId, str(options.action?.app))) ?? 0),
            new Bun.CryptoHasher("sha256").update(JSON.stringify([command, args, options.text])).digest("hex"),
          ].join(":")
        : null;
    if (receiptKey && unresolved.get(receiptKey)) return { refused: uncertain, uncertain: true };
    if (receiptKey && pending.has(receiptKey))
      return { refused: "This action is already pending. Wait for its result." };
    if (receiptKey) pending.add(receiptKey);
    let dispatched = false;
    try {
      const agent = await machineScope(caller, ctx, status.machineId);
      const { text } = options;
      return await callWhenBack(
        caller,
        status.machineId,
        async () => {
          const current = await gate(ctx, name);
          if ("refused" in current) return current;
          if (current.machineId !== status.machineId || current.ownerUserId !== status.ownerUserId)
            return { refused: OWNER_ONLY };
          if (current.wayland && command === "hover") return { refused: WAYLAND_GUIDE };
          dispatched = true;
          const reply = await caller.call<"apps.run">(
            status.machineId,
            {
              op: "apps.run",
              agent,
              command,
              args,
              ...(text !== undefined ? { text } : {}),
              ...(command === "snapshot" && ctx.directVoiceCommand && ctx.controlLookup?.button
                ? { buttonLookup: true as const, buttonName: ctx.controlLookup.button }
                : {}),
            },
            { signal: ctx.signal, timeoutMs: RUN_MS },
          );
          if (receiptKey && !reply.ok && reply.error.retry === "unsafe") unresolved.set(receiptKey, true);
          return { ...current, reply };
        },
        ctx.signal,
      );
    } catch (error) {
      if (
        receiptKey &&
        dispatched &&
        (!(error instanceof MachineRequestError) || error.code === "timeout" || error.code === "canceled") &&
        !(error instanceof SandboxUnavailableError)
      ) {
        unresolved.set(receiptKey, true);
        return { refused: uncertain, uncertain: true };
      }
      if (error instanceof SandboxUnavailableError) return { refused: error.message };
      return { refused: explain(error, status.machineName) };
    } finally {
      if (receiptKey) pending.delete(receiptKey);
    }
  }

  /** An app read (`snapshot` or `find`) as the agent's screen text, its refs remembered. */
  async function read(
    ctx: ToolContext,
    app: string,
    args: string[],
    find: boolean,
    machineId?: string,
    guide?: string,
    changesOnly = false,
  ): Promise<ToolOutput> {
    const done = await run(ctx, find ? "find" : "snapshot", ["--app", app, ...args], { machineId });
    if ("refused" in done) return { content: done.refused, isError: true };
    if (!done.reply.ok) return { content: failureText(done.reply.error, done.machineName), isError: true };
    const seen = appsText(done.reply.data);
    if (!find && !guide && !args.includes("--root") && !ctx.controlLookup && seen.wholeTree && seen.text) {
      const key = snapshotKey(ctx, done.machineId, app);
      reads.set(key, (reads.get(key) ?? 0) + 1);
    }
    if (ctx.controlLookup?.scroll) {
      const areas = [...seen.refs].filter(([, e]) => /^(?:ax)?scroll[ _-]?(?:area|pane|view)$/iu.test(e.role));
      const ref = areas.length === 1 ? areas[0]?.[0] : undefined;
      const snapshot = ref && snapshotOf(ref);
      if (!seen.wholeTree || !ref || !snapshot || seen.disabledRefs.has(ref))
        return { content: "No single available scroll area.", isError: true };
      snapshotApps.set(snapshotKey(ctx, done.machineId, snapshot), app);
      while (snapshotApps.size > SNAPSHOTS_KEPT) snapshotApps.delete(snapshotApps.keys().next().value as string);
      return { content: "One scroll area found.", data: { scrollRef: ref } };
    }
    const requestedButton = ctx.controlLookup?.button;
    let clickRef: string | undefined;
    if (
      !guide &&
      !find &&
      !args.includes("--root") &&
      seen.complete &&
      exactLabel(done.machineName, 48) &&
      exactLabel(app, 64)
    ) {
      for (const ref of seen.buttons.values()) {
        if (!ref || !snapshotOf(ref)) continue;
        const button = seen.refs.get(ref);
        if (!button || !exactLabel(button.name, 100)) continue;
        if (
          requestedButton &&
          requestedButton !== button.name &&
          (!ctx.directVoiceCommand || spokenLabel(requestedButton) !== spokenLabel(button.name))
        )
          continue;
        if (requestedButton) clickRef = ref;
        clickLabels.set(
          snapshotKey(ctx, done.machineId, ref),
          `${done.machineName} · ${app} · button "${button.name}"`,
        );
      }
    }
    for (const [ref, element] of seen.refs) {
      if (requestedButton && ref !== clickRef) continue;
      const snapshot = snapshotOf(ref);
      if (snapshot) snapshotApps.set(snapshotKey(ctx, done.machineId, snapshot), app);
      if (!requestedButton && !guide && !done.wayland && !seen.disabledRefs.has(ref))
        rememberPoint(ctx, done.machineId, app, ref, element);
    }
    while (snapshotApps.size > SNAPSHOTS_KEPT) snapshotApps.delete(snapshotApps.keys().next().value as string);
    if (requestedButton)
      return clickRef
        ? { content: "One exact button found. Nothing clicked.", data: { clickRef } }
        : { content: "No unique exact button found. Nothing clicked.", isError: true };
    if (guide) {
      const description = ctx.directVoiceCommand ? voiceGuideTarget(guide) : guide;
      const usable = ctx.directVoiceCommand ? seen.wholeTree : seen.complete;
      const named = ctx.directVoiceCommand && namedVoiceControl(guide);
      const target = named
        ? usable
          ? exactVoiceControl(seen.refs, named.role, named.label)
          : null
        : description
          ? usable && deps.guide
            ? await deps.guide({
                ctx,
                personId: done.ownerUserId,
                machineId: done.machineId,
                app,
                target: description,
                refs: seen.refs,
              })
            : null
          : spokenPointTarget(guide, seen);
      if (!target || seen.disabledRefs.has(target.ref))
        return {
          content:
            "No unique control identified. Ask for clarification or read a smaller region with `root`. Do not move the mouse.",
        };
      if (done.wayland)
        return { content: `${WAYLAND_GUIDE}\n${screenBlock(`${target.role} ${JSON.stringify(target.name)}`)}` };
      rememberPoint(ctx, done.machineId, app, target.ref, target);
      const control = `${target.role} ${JSON.stringify(target.name)} [${target.ref}]`;
      return {
        ...(ctx.controlLookup ? { data: { pointRef: target.ref } } : {}),
        content: `One matching control. No mouse movement or click. Only for an explicit request to show where: name the app and control in the approval reason, request apps_act point once, then stop.\n${screenBlock(control)}`,
      };
    }
    const key = JSON.stringify([ctx.orgId, ctx.agentId, ctx.runId, done.ownerUserId, done.machineId, app]);
    const text = changes.render(
      key,
      done.reply.data,
      seen.text,
      changesOnly && !find && !guide && !args.includes("--root") && seen.wholeTree,
    );
    if (!seen.text) {
      return {
        content: find
          ? `Nothing in ${app} matches. Read the whole app (apps_read without \`find\`) to look yourself.`
          : `${app} shows nothing you can act on now (no window, or it draws its own controls).`,
      };
    }
    const partial = seen.complete ? "" : "\nThis is only part of it: name a region with `root` to read inside it.";
    return { content: `${app} on ${done.machineName}:${partial}\n${screenBlock(text)}` };
  }

  const tool = (
    name: AppTool,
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
    async checkCall(input, ctx) {
      const computer = await gate(ctx, name);
      if ("refused" in computer) return { ok: false, message: computer.refused };
      if (
        input.computer !== undefined &&
        input.computer !== computer.machineName &&
        input.computer !== computer.machineId
      )
        return { ok: false, message: OWNER_ONLY };
      if (name !== "apps_act") return { ok: true };
      if (
        ctx.directVoiceCommand &&
        input.do === "scroll" &&
        input.ref === undefined &&
        exactLabel(str(input.app), 64) &&
        (input.direction === "up" || input.direction === "down") &&
        Object.keys(input).every((k) => ["do", "direction", "app"].includes(k))
      )
        return controlCheck(input, computer);
      if (input.button !== undefined) {
        if (
          input.do !== "click" ||
          !exactLabel(str(input.app), 64) ||
          !exactLabel(str(input.button), 100) ||
          Object.keys(input).some((key) => !["do", "app", "button"].includes(key))
        )
          return {
            ok: false,
            message: "Use button only with click and the exact app name, without ref or other arguments.",
          };
        return controlCheck(input, computer);
      }
      if (input.guide !== undefined) {
        if (computer.wayland) return { ok: false, message: WAYLAND_GUIDE };
        if (
          !deps.guide ||
          input.do !== "point" ||
          !str(input.app).trim() ||
          !str(input.guide).trim() ||
          Object.keys(input).some((key) => !["do", "app", "guide"].includes(key))
        )
          return { ok: false, message: "Use guide only with point and an app, without a ref or any other action." };
        return controlCheck(input, computer);
      }
      const action = actArgs(input);
      if (typeof action === "string") return { ok: false, message: action };
      if (computer.wayland && action.command === "hover") return { ok: false, message: WAYLAND_GUIDE };
      const checked = controlCheck(input, computer);
      if (
        checked.ok &&
        action.command === "click" &&
        Object.keys(input).every((key) => ["do", "ref", "app"].includes(key))
      ) {
        if (input.app !== undefined) {
          const snapshot = snapshotOf(str(input.ref));
          if (
            !snapshot ||
            !exactLabel(str(input.app), 64) ||
            snapshotApps.get(snapshotKey(ctx, computer.machineId, snapshot)) !== input.app
          )
            return { ok: false, message: "This reference does not match the named app. Read that app again." };
        }
        const clickLabel = clickLabels.get(snapshotKey(ctx, computer.machineId, str(input.ref)));
        if (clickLabel?.startsWith(`${computer.machineName} · `))
          return { ok: true, data: { ...checked.data, clickLabel } };
      }
      if (!checked.ok || action.command !== "hover" || input.personalMachineId !== undefined) return checked;
      const label = pointLabels.get(snapshotKey(ctx, computer.machineId, action.args[0] ?? ""));
      if (!label) return { ok: false, message: "Read the app again and choose a named control from this request." };
      return {
        ok: true,
        data: { ...checked.data, pointLabel: `${displayLabel(computer.machineName, 48)} · ${label}` },
      };
    },
    execute,
    ...extra,
  });

  const loop =
    'For an explicit click on a known button, call apps_act directly with do="click", app and button (exact label). Otherwise read the app with apps_read and act on one ref with apps_act. Check the returned window before the next step.';

  const definitions: ToolDefinition[] = [
    tool(
      "apps_list",
      `Lists the apps open on the person's own computer (the one you use), by the names apps_read and apps_act take. ${loop}`,
      { type: "object", properties: {}, additionalProperties: false },
      async (_input, ctx) => {
        const done = await run(ctx, "list-apps", []);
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
      `Reads one app on the person's own computer as text: its window's buttons, fields, menus and lists, one per line, each element you can act on with its ref (\`[@s8f3k2p9:e8]\`). For apps with no API, connector or web version; web pages go to your own browser (browser_do). Give \`find\` to get only the elements that match some words, or \`root\` (a ref) to read inside one region of a big app. ${loop} Refs belong to their read: after the app changes, read it again.`,
      {
        type: "object",
        properties: {
          computer: { type: "string", description: "Exact name or id of your opted-in computer.", maxLength: 200 },
          app: { type: "string", description: "The app, as apps_list names it.", maxLength: 200 },
          ...(deps.guide
            ? {
                guide: {
                  type: "string" as const,
                  description:
                    "For verbal guidance only, give the specific control in words. If the person explicitly asks to move the mouse and apps_act offers guide, use apps_act point with app and guide directly. Never include a field value or secret. Not with find.",
                  maxLength: 200,
                },
              }
            : {}),
          wait_for_button: {
            type: "object",
            description:
              "Read only. Wait up to three seconds for one enabled button in the exact named window. Use a fresh read before deciding what to do. No click.",
            properties: {
              window: { type: "string", minLength: 1, maxLength: 200 },
              name: { type: "string", minLength: 1, maxLength: 100 },
            },
            required: ["window", "name"],
            additionalProperties: false,
          },
          find: {
            type: "string",
            description: "Only the elements whose name, value or text has these words.",
            maxLength: 200,
          },
          changes_only: {
            type: "boolean",
            description:
              "Opt in on consecutive whole app reads. Omit unchanged table rows after the first. Old refs expire. Omit this option to see all current refs.",
          },
          root: { type: "string", description: "A ref of a region (a list, a pane) to read inside.", maxLength: 60 },
        },
        required: ["app"],
        additionalProperties: false,
      },
      async (input, ctx) => {
        const app = str(input.app).trim();
        if (!app) return { content: "Give `app`.", isError: true };
        let machineId = ctx.controlLookup?.machineId;
        if (input.computer !== undefined) {
          const target = await gate(ctx, "apps_read");
          if (
            "refused" in target ||
            (input.computer !== target.machineId && input.computer !== target.machineName) ||
            (machineId && machineId !== target.machineId)
          )
            return { content: OWNER_ONLY, isError: true };
          machineId = target.machineId;
        }
        const find = str(input.find).trim();
        const guide = str(input.guide).trim();
        if (input.guide !== undefined && (!deps.guide || find || !guide || guide.length > 200))
          return { content: "Give one short control description in `guide`, without `find`.", isError: true };
        if (input.wait_for_button !== undefined) {
          const spec = input.wait_for_button;
          if (
            !isRecord(spec) ||
            !str(spec.window).trim() ||
            !str(spec.name).trim() ||
            input.find !== undefined ||
            input.root !== undefined ||
            input.guide !== undefined ||
            ctx.controlLookup ||
            ctx.directVoiceCommand
          )
            return { content: "Give an exact window and button on a whole app read.", isError: true };
          const signal = AbortSignal.any([AbortSignal.timeout(3000), ...(ctx.signal ? [ctx.signal] : [])]);
          const stopped = { content: "Stopped waiting for the button. Nothing clicked.", isError: true };
          const scoped = { ...ctx, signal };
          let windowId: string | undefined;
          for (let attempt = 0; attempt < 3; attempt++) {
            if (signal.aborted) return stopped;
            const res = await run(scoped, "snapshot", ["--app", app], { machineId });
            if (signal.aborted) return stopped;
            if ("refused" in res) return { content: res.refused, isError: true };
            if (!res.reply.ok) return { content: failureText(res.reply.error, res.machineName), isError: true };
            machineId = res.machineId;
            const data = res.reply.data;
            const seen = appsText(data);
            if (
              !seen.wholeTree ||
              !isRecord(data) ||
              !isRecord(data.window) ||
              !str(data.window.id) ||
              !isRecord(data.tree) ||
              !str(data.tree.name) ||
              !/^(ax)?window$/i.test(str(data.tree.role))
            )
              return { content: "Incomplete window read. The button may still be present.", isError: true };
            if (data.tree.name !== spec.window || (windowId && windowId !== data.window.id))
              return { content: "Window changed. Read the app again.", isError: true };
            windowId = str(data.window.id);
            const key = buttonKey(str(spec.name));
            const ref = seen.buttons.get(key);
            if (seen.buttons.has(key)) {
              if (!ref || !snapshotOf(ref) || seen.disabledRefs.has(ref))
                return { content: "Button ambiguous, disabled or unavailable. Nothing clicked.", isError: true };
              const current = await gate(scoped, "apps_read");
              if (signal.aborted) return stopped;
              if ("refused" in current || current.machineId !== machineId || current.ownerUserId !== res.ownerUserId)
                return { content: OWNER_ONLY, isError: true };
              return {
                content:
                  "One enabled button found. Nothing clicked. Read the app for a current reference before acting.",
                data: { buttonReady: true },
              };
            }
            if (attempt < 2) await delay(400, undefined, { signal }).catch(() => {});
          }
          return {
            content: "No matching button in three complete window reads. Nothing clicked.",
            data: { buttonReady: false },
          };
        }
        if (find) return read(ctx, app, ["--text", find, "--limit", "40"], true, machineId);
        const root = str(input.root).trim();
        return read(
          ctx,
          app,
          [...(ctx.controlLookup?.scroll ? [] : ["-i", "--compact"]), ...(root ? ["--root", root] : [])],
          false,
          machineId,
          guide,
          input.changes_only === true,
        );
      },
    ),
    tool(
      "apps_act",
      `${deps.guide ? 'For "me mostra com o mouse", "aponta" or an explicit request to point without clicking, call this tool directly with do="point", app, guide (control role and name), and why. No prior apps_read or ref needed. The owner must confirm one specific control before any movement. ' : ""}Does one thing in an app on the person's own computer: clicks, types or fills a field, picks an option, ticks a box, scrolls, presses keys in an app, opens or quits an app. Default actions are semantic, through accessibility. For other actions name the element by its ref from apps_read. ${loop} Exception: \`point\` physically moves the owner's real mouse to one control WITHOUT clicking. Use only if they explicitly want to see where or how (e.g. "Me mostra"). Point once, then let them take over. An action that may have happened isn't repeated blindly: read the app again first. Only the computer's owner can confirm each exact action on its own card, never by voice or screen content.`,
      getActSchema(false, Boolean(deps.guide)),
      async (input, ctx) => {
        const shaped = actArgs(input);
        if (typeof shaped === "string") return { content: shaped, isError: true };
        const done = await run(ctx, shaped.command, shaped.args, { action: input, text: shaped.text });
        if ("refused" in done)
          return {
            content: done.refused,
            isError: true,
            ...(done.uncertain ? { data: { appDelivery: "unknown" } } : {}),
          };
        if (!done.reply.ok)
          return {
            content: failureText(done.reply.error, done.machineName),
            isError: true,
            data: { appDelivery: done.reply.error.retry === "unsafe" ? "unknown" : "rejected" },
          };
        if (input.do === "point")
          return { content: "Pointed without clicking. Let the owner take over now.", data: { desktopSent: "point" } };
        const snap = snapshotOf(str(input.ref).trim());
        const app = (snap && snapshotApps.get(snapshotKey(ctx, done.machineId, snap))) || str(input.app).trim();
        const info = done.reply.data;
        const unverified =
          isRecord(info) && isRecord(info.disposition) && info.disposition.delivery === "delivered_unverified";
        const delivery = unverified ? "delivered_unverified" : "acknowledged";
        const did = `${unverified ? "Sent" : "Done"}: ${input.do}${app ? ` in ${app}` : ""}. Nothing proves it worked until you see it.`;
        if (!app || input.do === "quit") return { content: did, data: { appDelivery: delivery } };
        const after = await read(ctx, app, ["-i", "--compact"], false, done.machineId);
        return {
          content: `${did}\nThe app now:\n${after.content}`,
          data: {
            appDelivery: delivery,
            ...(["click", "open", "scroll"].includes(str(input.do)) && !after.isError ? { desktopSent: input.do } : {}),
          },
        };
      },
      {
        sensitive: true,
        rememberTarget: () => null,
        describe: (input) => ({
          title:
            input.do === "point"
              ? `Move your mouse to ${input.ref} without clicking`
              : `Apps: ${input.do} ${input.ref ?? input.app}`,
          detail: canonicalJson(input),
        }),
        async approvers(input, ctx, requestedBy) {
          const computer = await gate(ctx, "apps_act");
          if ("refused" in computer) return { ok: false, message: computer.refused };
          if (input.personalMachineId !== computer.machineId) return { ok: false, message: OWNER_ONLY };
          return personalApprovers(computer, requestedBy);
        },
      },
    ),
  ];

  const toolsByOwner = new Map<string, ToolDefinition[]>();
  const TOOLS_BY_OWNER_MAX = 500;

  return {
    name: "apps",
    personalApps: true,
    async tools(ctx) {
      if (!enabled || !hub) return [];
      if (cachesEnabled() && !("rollback" in ctx.db)) {
        const hasMachines = await hasOrgResource(ctx.orgId, "machines", async () => {
          const [row] = await ctx.db
            .select({ id: schema.machines.id })
            .from(schema.machines)
            .where(and(eq(schema.machines.orgId, ctx.orgId), isNull(schema.machines.deletedAt)))
            .limit(1);
          return row !== undefined;
        });
        if (!hasMachines) return [];
      }
      const granted = await grantedScopeKeys(ctx.db, ctx.orgId, ctx.agentId);
      const allowed = APPS_TOOLS.find((name) =>
        isAllowed(accessWithNeeds(granted, { name, scope: DESKTOP_SCOPE, needs: RUN_CODE }).state),
      );
      if (!allowed) return [];
      const computer = await gate(ctx, allowed, granted);
      if ("refused" in computer) return [];
      const cacheKey = `${computer.ownerUserId}\0${computer.wayland ? 1 : 0}`;
      let list = toolsByOwner.get(cacheKey);
      if (!list) {
        list = definitions.map((tool) => ({
          ...tool,
          ownerUserId: computer.ownerUserId,
          ...(computer.wayland && tool.name === "apps_act"
            ? {
                inputSchema: getActSchema(true, false),
                description: `Acts through accessibility on this person's computer. ${loop} Each exact action needs the owner's approval. ${WAYLAND_GUIDE}`,
              }
            : {}),
        }));
        if (toolsByOwner.size >= TOOLS_BY_OWNER_MAX) {
          const oldest = toolsByOwner.keys().next().value;
          if (oldest !== undefined) toolsByOwner.delete(oldest);
        }
        toolsByOwner.set(cacheKey, list);
      }
      return list;
    },
  };
}
