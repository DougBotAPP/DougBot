import { randomUUID } from "node:crypto";
import { type PubSub, userTopic } from "@dougbot/adapters";
import { and, type Database, desc, eq, gt, inArray, like, lt, or, schema } from "@dougbot/db";
import { cachesEnabled, hasOrgResource, markOrgResource } from "../cache";
import type { ScreenAction } from "../screen";

/**
 * The person's own browser for their agents (docs/adr/doug-0079-person-browser.md): the DougBot extension's side panel
 * tells the server, through the app in its frame, that it is open in a window of that person's Chrome (`setTabLink`,
 * kept alive every `TAB_LINK_BEAT_MS` while open), and whether the person lets agents act there now. An agent's call is
 * kept as a short-lived row and announced to the person as the user event `tab.call`; the app hands it to the panel,
 * the panel does it in the tab with Chrome's debugger and the app posts the answer back (`answerTabCall`), which wakes
 * the waiting call on whichever server it runs (`tabReplyTopic`, ids only on the pub/sub).
 *
 * The rows live in Better Auth's short-lived `verifications` table, as the realtime tickets do (doug-0078): nothing to
 * migrate, every replica reads them, and they expire on their own. Only the person a link or a call belongs to reads
 * or answers it: the user id is in the row and checked against the session.
 */

/**
 * How long a panel's link lives after its last beat (the panel beats every `TAB_LINK_BEAT_MS`). Room for two missed
 * beats: Chrome may slow a hidden panel's timers to one a minute.
 */
export const TAB_LINK_MS = 150_000;
export const TAB_LINK_BEAT_MS = 30_000;
/** How long an agent waits for the person to answer "may Ana use your tabs?". */
export const TAB_ASK_MS = 120_000;
/**
 * One action with its settling and the look after it; a page load may take most of it, and in "Aprovar envios" the
 * person's answer to the step that can't be undone (the panel waits 170 seconds for it).
 */
export const TAB_ACT_MS = 180_000;
export const TAB_LOOK_MS = 25_000;
/** One sound of the page: the click, the page asking for it (it may download it first) and its bytes coming back. */
export const TAB_LISTEN_MS = 45_000;

const LINK = "tab-link:";
const CALL = "tab-call:";

/** Server-side: the answer to one call is stored. Never forwarded to clients. */
export const tabReplyTopic = (callId: string) => `tab-reply:${callId}`;

export interface TabLink {
  /** The panel's own id for this opening (a person with two windows has two panels; the newest one is linked). */
  linkId: string;
  /** The person lets agents act in this window now (asked on the first call, ended by Parar). */
  allowed: boolean;
  /**
   * `approve` (the default): the panel stops at the step that can't be undone (a form's submit, send, pay, delete,
   * publish…) and asks the person; `auto`: agents do it all. The person's choice in the panel.
   */
  mode: TabMode;
  /**
   * Who drives the tab: `doug` (the default, absent) offers the navigator with Jev first, the panel's "Doug
   * Automático"; `agent` is a model the person picked in the panel, which drives with its own steps.
   */
  driver?: TabDriver;
  /** Its tab is the one in front in its window (addendum 2026-12-11): a run with no panel of its own takes this one. */
  front?: boolean;
}

export type TabMode = "approve" | "auto";
export type TabDriver = "doug" | "agent";

/** What an agent asks of the panel. `agent` names who acts, for the panel's bar and the tab's group. */
export type TabCall = { agent: { id: string; name: string } } & (
  | { op: "ask" }
  | { op: "look" }
  | { op: "act"; action: ScreenAction; settle: boolean }
  | { op: "capture" }
  /** The tab's console and requests as DevTools shows them (QA, doug-0079 addendum 2026-12-09). */
  | { op: "devtools"; filter?: string; bodies?: boolean }
  /** The sound behind a control of the page (a voice message's play button), not played (addendum 2026-12-22). */
  | { op: "listen"; ref: string }
  /** The tab handed to the person (a sign-in, a code, a captcha) until they tap Continuar (doug-0079, 2026-12-07). */
  | { op: "handoff"; message: string }
  /**
   * New sessions in new tabs, opened when the person taps Abrir in the panel (addendum 2026-12-11): each with its
   * one-use token (`offerOpenedSessions`), what to do, where, and which agent does it.
   */
  | { op: "open_sessions"; sessions: OpenSession[] }
);

/** One session an agent offers to open in a new tab. */
export interface OpenSession {
  token: string;
  task: string;
  url?: string;
  agent: { id: string; name: string };
}

/** A page as the panel reads it: text in the screen layer's form (`button "Save" [ref=e3]`). */
export interface TabLook {
  snapshot: string;
  url: string | null;
  title: string;
}

export type TabReply =
  | {
      ok: true;
      allowed?: boolean;
      look?: TabLook;
      image?: { data: string; width: number; height: number };
      /** `handoff`: true when they tapped Continuar, false when they said they can't now. */
      done?: boolean;
      /** `open_sessions`: how many tabs opened (0: they said not now). */
      opened?: number;
      /** `open_sessions`: which of the asked sessions opened, by their place in the list. */
      openedAt?: number[];
      devtools?: TabDevtools;
      /** `listen`: the recording, in base64, with the type the page gave it. */
      sound?: { data: string; type: string };
    }
  | { ok: false; error: string; code?: "stopped" | "refused" | "no_tab" | "busy" | "declined" };

/** What the tab's DevTools shows, since an agent began to work in it (times in ms from then). */
export interface TabDevtools {
  watchedMs: number;
  console: { level: string; text: string; source?: string; at: number }[];
  requests: {
    method: string;
    url: string;
    type: string;
    status: number | null;
    failed?: string;
    ms?: number;
    bytes?: number;
    sent?: string;
    body?: string;
    at: number;
  }[];
}

/** The call couldn't reach the panel or wasn't answered in time: the agent reads `message`. */
export class TabLinkError extends Error {
  constructor(
    message: string,
    readonly code: "closed" | "timeout" | "stopped" | "refused",
  ) {
    super(message);
  }
}

/**
 * One row per open panel (addendum 2026-12-11): a person with panels on several tabs has several links alive, and a
 * run acts in the one its message was typed in (`meta.tabLink`). The bare key is the form before it, cleared on a beat.
 */
const linksPrefix = (orgId: string, userId: string) => `${LINK}${orgId}:${userId}`;
const linkKey = (orgId: string, userId: string, linkId: string) => `${linksPrefix(orgId, userId)}:${linkId}`;

/** The panel is open (and whether the person lets agents act there); replaces that panel's own link. */
export async function setTabLink(
  db: Database,
  input: { orgId: string; userId: string; link: TabLink },
  now = Date.now(),
): Promise<void> {
  const identifier = linkKey(input.orgId, input.userId, input.link.linkId);
  await db.transaction(async (tx) => {
    await tx
      .delete(schema.verifications)
      .where(inArray(schema.verifications.identifier, [identifier, linksPrefix(input.orgId, input.userId)]));
    await tx.insert(schema.verifications).values({
      id: randomUUID(),
      identifier,
      value: JSON.stringify({
        linkId: input.link.linkId,
        allowed: input.link.allowed,
        mode: input.link.mode,
        ...(input.link.driver === "agent" ? { driver: "agent" } : {}),
        ...(input.link.front ? { front: true } : {}),
      }),
      expiresAt: new Date(now + TAB_LINK_MS),
    });
  });
  markOrgResource(input.orgId, "tabLinks");
}

/** The panel closed: its link goes (the person's other panels keep theirs). */
export async function dropTabLink(db: Database, input: { orgId: string; userId: string; linkId: string }) {
  await db
    .delete(schema.verifications)
    .where(eq(schema.verifications.identifier, linkKey(input.orgId, input.userId, input.linkId)));
}

function linkOf(value: string): TabLink | null {
  try {
    const v = JSON.parse(value) as {
      linkId?: unknown;
      allowed?: unknown;
      mode?: unknown;
      driver?: unknown;
      front?: unknown;
    };
    return typeof v.linkId === "string"
      ? {
          linkId: v.linkId,
          allowed: v.allowed === true,
          mode: v.mode === "auto" ? "auto" : "approve",
          ...(v.driver === "agent" ? { driver: "agent" as const } : {}),
          ...(v.front === true ? { front: true } : {}),
        }
      : null;
  } catch {
    return null;
  }
}

/** Explicitly asks for the agent's own separate browser rather than the person's personal browser. */
const AGENT_BROWSER_RE =
  /\b(seu navegador|teu navegador|navegador do agente|navegador do bot|your browser|your own browser|agent'?s? browser)\b/i;

/** Explicitly asks to read or act in the person's own personal browser / open Chrome tab. */
const PERSONAL_BROWSER_RE =
  /\b(meu navegador|minha aba(?:\s+(?:aberta|atual|do\s+\w+))?|aba\s+(?:aberta\s+)?no\s+meu\s+(?:navegador|chrome|edge|pc|computador)|meu\s+(?:chrome|google\s+chrome|edge|browser)|navegador\s+pessoal|minha\s+janela\s+do\s+(?:navegador|chrome|edge)|my\s+(?:personal\s+)?(?:browser|chrome|google\s+chrome|edge)|my\s+(?:open|current|active)\s+(?:browser\s+)?tab|tab\s+i\s+have\s+open|open\s+tab\s+in\s+my\s+(?:browser|chrome|edge))\b/i;

/** True when the person explicitly asked to read or operate their own personal browser / open tab. */
export function explicitPersonalBrowserRequest(text: string | null | undefined): boolean {
  if (!text) return false;
  if (AGENT_BROWSER_RE.test(text)) return false;
  return PERSONAL_BROWSER_RE.test(text);
}

/** Guidance when the person's Chrome extension side panel is disconnected. */
export const PERSON_BROWSER_DISCONNECTED_TEXT =
  "The person's DougBot Chrome extension side panel isn't connected right now. Because they asked about their personal browser tab, do NOT open your own separate browser profile (browser_*) or call desktop_read as a fallback. Tell them clearly that the Chrome extension side panel is disconnected and guide them to open/connect the DougBot side panel in Chrome (click the DougBot icon in Chrome's toolbar beside the tab they want you to use) and confirm.";

/** Guidance when the person's Chrome extension side panel IS connected and they asked about their personal browser. */
export const PERSON_BROWSER_PREFER_TEXT =
  "The person explicitly asked about their personal browser tab and their DougBot Chrome extension side panel is connected. Use person_browser_read, person_browser_do, or person_browser_task instead of your separate agent browser (browser_*).";

export type PersonBrowserStatus =
  | { connected: true; link: TabLink }
  | { connected: false; reason: "panel_disconnected"; message: string };

/** Whether the person's Chrome extension side panel is currently connected in this workspace. */
export async function personBrowserStatus(
  db: Database,
  orgId: string,
  userId: string,
  now = Date.now(),
  linkId?: string,
): Promise<PersonBrowserStatus> {
  const link = await tabLinkOf(db, orgId, userId, now, linkId);
  if (link) return { connected: true, link };
  return { connected: false, reason: "panel_disconnected", message: PERSON_BROWSER_DISCONNECTED_TEXT };
}

/**
 * The person's live link in this workspace, or null when no panel of theirs is open. With `linkId` (the panel a run's
 * message was typed in) only that panel's link: a session never acts in another session's tab. Without it, a panel
 * whose tab is in front, else the one that beat last.
 */
export async function tabLinkOf(
  db: Database,
  orgId: string,
  userId: string,
  now = Date.now(),
  linkId?: string,
): Promise<TabLink | null> {
  if (cachesEnabled()) {
    const any = await hasOrgResource(orgId, "tabLinks", async () => {
      const [row] = await db
        .select({ identifier: schema.verifications.identifier })
        .from(schema.verifications)
        .where(
          and(
            like(schema.verifications.identifier, `${LINK}${orgId}:%`),
            gt(schema.verifications.expiresAt, new Date(now)),
          ),
        )
        .limit(1);
      return Boolean(row);
    });
    if (!any) return null;
  }
  const prefix = linksPrefix(orgId, userId);
  const rows = await db
    .select({ identifier: schema.verifications.identifier, value: schema.verifications.value })
    .from(schema.verifications)
    .where(
      and(
        linkId
          ? eq(schema.verifications.identifier, linkKey(orgId, userId, linkId))
          : or(eq(schema.verifications.identifier, prefix), like(schema.verifications.identifier, `${prefix}:%`)),
        gt(schema.verifications.expiresAt, new Date(now)),
      ),
    )
    .orderBy(desc(schema.verifications.expiresAt))
    .limit(linkId ? 1 : 20);
  const links: TabLink[] = [];
  for (const row of rows) {
    // `like` reads `_` as any character: only this person's own keys count.
    if (row.identifier !== prefix && !row.identifier.startsWith(`${prefix}:`)) continue;
    const link = linkOf(row.value);
    if (link) links.push(link);
  }
  return links.find((l) => l.front) ?? links[0] ?? null;
}

interface StoredCall {
  orgId: string;
  userId: string;
  linkId: string;
  call: TabCall;
  reply?: TabReply;
}

const callKey = (id: string) => `${CALL}${id}`;

async function readCall(db: Database, id: string, now = Date.now()): Promise<StoredCall | null> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  const [row] = await db
    .select({ value: schema.verifications.value })
    .from(schema.verifications)
    .where(and(eq(schema.verifications.identifier, callKey(id)), gt(schema.verifications.expiresAt, new Date(now))))
    .limit(1);
  if (!row) return null;
  try {
    return JSON.parse(row.value) as StoredCall;
  } catch {
    return null;
  }
}

/** A call's announcement carries it whole when it fits the pub/sub's payload; else the app reads it (`tabCallFor`). */
const INLINE_BYTES = 6000;
/** Expired `tab-call:*` rows are swept at most once a minute per DB, off the RPC critical path. */
const CALL_CLEANUP_INTERVAL_MS = 60_000;
const lastCallCleanupAt = new WeakMap<Database, number>();

export interface TabCallDeps {
  db: Database;
  pubsub: PubSub;
  now?: () => number;
}

/**
 * Sends one call to the person's panel and waits for its answer. Throws `TabLinkError` when no panel of theirs is
 * open, when it doesn't answer in `timeoutMs`, or when the person stopped the agents there.
 */
export async function callTab(
  deps: TabCallDeps,
  input: { orgId: string; userId: string; link: TabLink; call: TabCall; timeoutMs: number; signal?: AbortSignal },
): Promise<Extract<TabReply, { ok: true }>> {
  const now = deps.now ?? Date.now;
  const ts = now();
  const id = randomUUID();
  const stored: StoredCall = { orgId: input.orgId, userId: input.userId, linkId: input.link.linkId, call: input.call };
  // Old calls go periodically in the background: never block every RPC on a prefix-scan DELETE.
  const prevCleanup = lastCallCleanupAt.get(deps.db) ?? Number.NEGATIVE_INFINITY;
  if (ts - prevCleanup >= CALL_CLEANUP_INTERVAL_MS || ts < prevCleanup) {
    lastCallCleanupAt.set(deps.db, ts);
    void deps.db
      .delete(schema.verifications)
      .where(and(like(schema.verifications.identifier, `${CALL}%`), lt(schema.verifications.expiresAt, new Date(ts))))
      .catch(() => undefined);
  }
  await deps.db.insert(schema.verifications).values({
    id: randomUUID(),
    identifier: callKey(id),
    value: JSON.stringify(stored),
    expiresAt: new Date(ts + input.timeoutMs + 30_000),
  });
  const reply = await new Promise<TabReply | null>((resolve) => {
    let done = false;
    const finish = (r: TabReply | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      off();
      input.signal?.removeEventListener("abort", aborted);
      resolve(r);
    };
    const aborted = () => finish({ ok: false, error: "the run was stopped", code: "stopped" });
    const off = deps.pubsub.subscribe(tabReplyTopic(id), () => {
      void readCall(deps.db, id).then((c) => {
        if (c?.reply) finish(c.reply);
      });
    });
    const timer = setTimeout(() => finish(null), input.timeoutMs);
    input.signal?.addEventListener("abort", aborted, { once: true });
    const inline = JSON.stringify(input.call).length <= INLINE_BYTES;
    void deps.pubsub
      .publish(userTopic(input.orgId, input.userId), {
        type: "tab.call",
        id,
        linkId: input.link.linkId,
        ...(inline ? { call: input.call } : {}),
      })
      .catch(() => finish(null));
  });
  await deps.db.delete(schema.verifications).where(eq(schema.verifications.identifier, callKey(id)));
  if (!reply) {
    throw new TabLinkError(
      "The person's DougBot panel didn't answer in time: it may have closed, or the page is still loading. Read the page again (person_browser_read) before going on.",
      "timeout",
    );
  }
  if (!reply.ok) {
    if (reply.code === "stopped") {
      throw new TabLinkError(
        "The person stopped you in their browser (Parar in the DougBot panel). Don't act there again unless they ask you to.",
        "stopped",
      );
    }
    if (reply.code === "refused") {
      throw new TabLinkError(
        "The person didn't let you use their browser now. Do it another way, or ask them.",
        "refused",
      );
    }
    throw new Error(reply.error);
  }
  return reply;
}

/** A call for the app to hand to the panel: only the person it is for reads it. */
export async function tabCallFor(db: Database, input: { orgId: string; userId: string; id: string }) {
  const c = await readCall(db, input.id);
  if (!c || c.orgId !== input.orgId || c.userId !== input.userId || c.reply) return null;
  return { linkId: c.linkId, call: c.call };
}

const REPLY_BYTES = 4_000_000;
/** A recording's base64, at most: what the panel sends (`SOUND_MAX_BYTES` in `tab-driver.ts`). */
const SOUND_CHARS = 3_800_000;

/** The panel's answer, through the app; false when there is no such call for this person (or it was answered). */
export async function answerTabCall(
  deps: TabCallDeps,
  input: { orgId: string; userId: string; id: string; reply: unknown },
): Promise<boolean> {
  const c = await readCall(deps.db, input.id);
  if (!c || c.orgId !== input.orgId || c.userId !== input.userId || c.reply) return false;
  const reply = tabReplyOf(input.reply);
  const replyJson = JSON.stringify(reply);
  if (replyJson.length > REPLY_BYTES) return false;
  // Embed the already-serialized `replyJson` directly so large (up to 4 MB) replies are only stringified once.
  const { reply: _existing, ...rest } = c;
  const envelope = JSON.stringify(rest);
  const value = `${envelope.slice(0, -1)},"reply":${replyJson}}`;
  await deps.db
    .update(schema.verifications)
    .set({ value, updatedAt: new Date() })
    .where(eq(schema.verifications.identifier, callKey(input.id)));
  await deps.pubsub.publish(tabReplyTopic(input.id), { type: "tab.reply" });
  return true;
}

const str = (v: unknown, max: number) => (typeof v === "string" ? v.slice(0, max) : null);

/** The panel's answer as the engine reads it: only known fields, cut to size; anything else is a failure. */
export function tabReplyOf(v: unknown): TabReply {
  if (!v || typeof v !== "object") return { ok: false, error: "the panel's answer was empty" };
  const r = v as Record<string, unknown>;
  if (r.ok !== true) {
    const code =
      r.code === "stopped" || r.code === "refused" || r.code === "no_tab" || r.code === "busy" || r.code === "declined"
        ? r.code
        : undefined;
    return { ok: false, error: str(r.error, 1000) || "the panel couldn't do it", ...(code ? { code } : {}) };
  }
  const out: Extract<TabReply, { ok: true }> = { ok: true };
  if (typeof r.allowed === "boolean") out.allowed = r.allowed;
  if (typeof r.done === "boolean") out.done = r.done;
  if (typeof r.opened === "number" && Number.isInteger(r.opened) && r.opened >= 0) out.opened = Math.min(r.opened, 4);
  if (Array.isArray(r.openedAt)) {
    out.openedAt = [...new Set(r.openedAt.filter((i): i is number => Number.isInteger(i) && i >= 0 && i < 4))];
  }
  const look = r.look as Record<string, unknown> | undefined;
  if (look && typeof look === "object" && typeof look.snapshot === "string") {
    const url = str(look.url, 2048);
    out.look = {
      snapshot: look.snapshot.slice(0, 400_000),
      url: url && /^https?:\/\//i.test(url) ? url : null,
      title: str(look.title, 300) ?? "",
    };
  }
  const image = r.image as Record<string, unknown> | undefined;
  if (
    image &&
    typeof image === "object" &&
    typeof image.data === "string" &&
    typeof image.width === "number" &&
    typeof image.height === "number"
  ) {
    out.image = { data: image.data.slice(0, 3_500_000), width: image.width, height: image.height };
  }
  const sound = r.sound as Record<string, unknown> | undefined;
  // Whole or not at all: a recording cut short would be heard as if it ended there.
  if (sound && typeof sound === "object" && typeof sound.data === "string" && sound.data.length <= SOUND_CHARS) {
    out.sound = { data: sound.data, type: str(sound.type, 100) ?? "" };
  }
  const dev = r.devtools as Record<string, unknown> | undefined;
  if (dev && typeof dev === "object" && Array.isArray(dev.console) && Array.isArray(dev.requests)) {
    const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? Math.round(v) : undefined);
    out.devtools = {
      watchedMs: num(dev.watchedMs) ?? 0,
      console: dev.console.slice(-80).flatMap((c) => {
        const e = c as Record<string, unknown>;
        const text = str(e.text, 700);
        if (!text) return [];
        const source = str(e.source, 600);
        return [{ level: str(e.level, 10) || "log", text, ...(source ? { source } : {}), at: num(e.at) ?? 0 }];
      }),
      requests: dev.requests.slice(-120).flatMap((q) => {
        const e = q as Record<string, unknown>;
        const url = str(e.url, 600);
        if (!url) return [];
        const failed = str(e.failed, 200);
        const sent = str(e.sent, 1200);
        const body = str(e.body, 2400);
        const ms = num(e.ms);
        const bytes = num(e.bytes);
        return [
          {
            method: str(e.method, 10) || "GET",
            url,
            type: str(e.type, 30) || "Other",
            status: num(e.status) ?? null,
            ...(failed ? { failed } : {}),
            ...(ms !== undefined ? { ms } : {}),
            ...(bytes !== undefined ? { bytes } : {}),
            ...(sent ? { sent } : {}),
            ...(body ? { body } : {}),
            at: num(e.at) ?? 0,
          },
        ];
      }),
    };
  }
  return out;
}
