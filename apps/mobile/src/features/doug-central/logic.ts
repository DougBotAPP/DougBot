import type { Me } from "@dougbot/client";
import {
  DOUG_CENTRAL_MIN_WORKSPACES,
  type DougCentralDecision,
  type DougCentralTask,
  type DougCentralWorkspace,
  talkableWorkspaces,
} from "@dougbot/client/lib/doug-central";
import {
  centralWorkspaces,
  type DougCentralPlace,
  type DougCentralTarget,
  startsInDougCentral,
} from "@dougbot/client/lib/doug-central-view";
import { DOUG_COLORS, type DougColor } from "@dougbot/ui/brand/doug-colors";
import type { Initiative } from "@dougbot/ui/proactivity";
import { ICON_HEX, iconSvg } from "../../brand/doug-icons.js";
import { chatHref } from "../links/logic";
import { isSafeId } from "../shared/logic";

/**
 * Doug Central on the phone and the tablet (docs/adr/doug-0212-doug-central.md, addendum of the phone): where its
 * screens lead and what they draw, pure so they are unit-tested. Every rule of what Doug Central shows is
 * `@dougbot/client/lib/doug-central-view`'s, the same the web reads; these are only the phone's own ways in and out.
 */

/** The route. */
export const CENTRAL_PATH = "/central";

/** Doug Central's address, opened on one Doug's conversation with `ws`. */
export const centralHref = (ws?: string | null) =>
  isSafeId(ws) ? `${CENTRAL_PATH}?ws=${encodeURIComponent(ws)}` : CENTRAL_PATH;

/** The `ws` a route was opened with, when it is an id (never a path or words from a link). */
export const centralWs = (raw: unknown): string | null => (isSafeId(raw) ? raw : null);

/**
 * A link that opens Doug Central (`dougbot://central?ws=…`, the website's `/central?ws=…`, or the bare path): its
 * screen, with `ws` only when it is an id; null for any other address.
 */
export function centralFromUrl(url: string): string | null {
  const m = /^(?:[a-z][a-z0-9+.-]*:\/\/(?:[^/?#]*))?\/?central\/?(?:\?([^#]*))?(?:#.*)?$/i.exec(url.trim());
  if (!m) return null;
  const ws = /(?:^|&)ws=([^&]*)/.exec(m[1] ?? "")?.[1];
  let decoded: string | null = null;
  try {
    decoded = ws ? decodeURIComponent(ws) : null;
  } catch {
    decoded = null;
  }
  return centralHref(decoded);
}

/** `/link?org=…&to=…`: a screen of another workspace, opened after switching to it (`app/(app)/link.tsx`). */
export function workspaceHref(orgId: string, to: string): string {
  const path = to.startsWith("/") && !to.startsWith("//") ? to : "/";
  return `/link?org=${encodeURIComponent(orgId)}&to=${encodeURIComponent(path)}`;
}

/** Where a decision opens in its own workspace, as a screen of the app, or the Portal's page on the web. */
export function placeTarget(place: DougCentralPlace): { href: string } | { web: string } {
  if (place.kind === "channel")
    return {
      href: workspaceHref(
        place.orgId,
        chatHref(place.channelId, place.threadId, place.threadId ? null : place.messageId),
      ),
    };
  if (place.kind === "proposals") {
    const path = place.proposalId ? `/proposals?proposal=${encodeURIComponent(place.proposalId)}` : "/proposals";
    return { href: workspaceHref(place.orgId, path) };
  }
  if (place.kind === "portal") {
    if (place.link && /^https?:\/\//i.test(place.link)) return { web: place.link };
    return { href: workspaceHref(place.orgId, "/portal") };
  }
  return { href: workspaceHref(place.orgId, "/") };
}

/** A digest can have no message yet. Never create a new conversation just to show a follow-up. */
export function initiativeHref(orgId: string, { channelId, messageId }: Pick<Initiative, "channelId" | "messageId">) {
  return isSafeId(channelId)
    ? workspaceHref(orgId, chatHref(channelId, null, isSafeId(messageId) ? messageId : null))
    : null;
}

/** A task of "Em andamento" or "Concluídas": its conversation in its own workspace. */
export const taskHref = (task: Pick<DougCentralTask, "orgId" | "channelId" | "threadId">) =>
  workspaceHref(task.orgId, chatHref(task.channelId, task.threadId));

const DOUG_COLOR_SET: ReadonlySet<string> = new Set(DOUG_COLORS);
const dougLogoXmlCache = new Map<DougColor, string>();

/** A color the app's drawer knows: the server's, else the brand's green. */
export const dougColorOf = (color: unknown): DougColor =>
  typeof color === "string" && DOUG_COLOR_SET.has(color) ? (color as DougColor) : "green";

/** The Doug's peeking logo in a workspace's color: the app icon's own drawing (`iconSvg`), cached across the 8 colors. */
export function dougLogoXml(color: unknown): string {
  const c = dougColorOf(color);
  let xml = dougLogoXmlCache.get(c);
  if (xml === undefined) {
    xml = iconSvg({ ground: "day", color: c, face: "normal", pose: "peek" });
    dougLogoXmlCache.set(c, xml);
  }
  return xml;
}

/** The color's own hex, for a swatch and a card's edge. */
export const dougHex = (color: unknown) => ICON_HEX[dougColorOf(color)];

/** No two Dougs on screen wear one color while there are eight to go round (the server's `assignDougColors` rule). */
export const colorsApart = (workspaces: readonly Pick<DougCentralWorkspace, "color">[]) =>
  new Set(workspaces.map((w) => w.color)).size === Math.min(workspaces.length, DOUG_COLORS.length);

/** A horizontal swipe on the decision in front: 1 the next, -1 the one before, 0 not a swipe. */
export function swipeStep(dx: number, vx: number, width: number): -1 | 0 | 1 {
  if (!Number.isFinite(dx) || !Number.isFinite(vx)) return 0;
  const far = Math.abs(dx) >= Math.max(56, (Number.isFinite(width) ? width : 375) * 0.18);
  const flick = Math.abs(vx) >= 600 && Math.abs(dx) >= 16;
  if (!far && !flick) return 0;
  return dx < 0 ? 1 : -1;
}

/** The decision `step` away from the one at `index`, going round. */
export function stepDecision<T extends { key: string }>(
  decisions: readonly T[],
  index: number,
  step: number,
): T | null {
  if (decisions.length === 0) return null;
  const n = decisions.length;
  return decisions[(((index + step) % n) + n) % n] ?? null;
}

/** The decision in front: the one the person chose while it waits, else the first (the triage's order). */
export function heroIndex(decisions: readonly { key: string }[], key: string | null): number {
  if (!key) return 0;
  return Math.max(
    0,
    decisions.findIndex((d) => d.key === key),
  );
}

/** A batch's selection with `key` added or taken out. */
export function toggled(selected: ReadonlySet<string>, key: string): Set<string> {
  const next = new Set(selected);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  return next;
}

/** The selection with only what still waits (a decided or delegated decision leaves it). */
export function stillSelected(selected: ReadonlySet<string>, decisions: readonly { key: string }[]): Set<string> {
  const keys = new Set(decisions.map((d) => d.key));
  return new Set([...selected].filter((k) => keys.has(k)));
}

/** Every decision of the batch that can be handed to its Doug. */
export const delegableKeys = (decisions: readonly Pick<DougCentralDecision, "key" | "actions">[]) =>
  decisions.filter((d) => d.actions.includes("delegate")).map((d) => d.key);

/** Doug Central is worth offering here: the server says so and the person has two workspaces or more to gather. */
export function offerShown(me: Pick<Me, "organizations" | "dougCentral"> | undefined | null, skipped: boolean) {
  if (!me?.dougCentral || skipped) return false;
  return me.dougCentral.shouldOffer && centralWorkspaces(me).length >= DOUG_CENTRAL_MIN_WORKSPACES;
}

/** "Ao abrir o app" may be Doug Central: on a server that has it, with two workspaces or more to gather. */
export const startOffersCentral = (me: Pick<Me, "organizations" | "dougCentral"> | undefined | null) =>
  Boolean(me?.dougCentral) && centralWorkspaces(me as Pick<Me, "organizations">).length >= DOUG_CENTRAL_MIN_WORKSPACES;

/** Where the app opens on start: Doug Central when the person chose it (and it can gather), else the workspace's. */
export const startsInCentral = (me: Pick<Me, "organizations" | "dougCentral"> | undefined | null) =>
  Boolean(me && startsInDougCentral(me));

/** Who live voice speaks with: the one chosen Doug, else the only one open, else nobody (the person picks). */
export function voiceOrg(target: DougCentralTarget, workspaces: readonly DougCentralWorkspace[]): string | null {
  if (target.mode === "one") return target.orgId;
  const open = talkableWorkspaces(workspaces);
  return open.length === 1 ? (open[0]?.orgId ?? null) : null;
}

/** A Doug's conversation can open here: it has its DM and its workspace answered. */
export const chatOpens = (w: Pick<DougCentralWorkspace, "doug" | "state" | "standing">) =>
  Boolean(w.doug) && w.state === "ok" && w.standing !== "suspended";

/** What the conversation shows: main messages with words, never a run's quiet first line (`meta.ack`) or a thread's. */
export const shownInCentralChat = (m: { threadId: string | null; body: string; meta?: unknown }) =>
  m.threadId === null && m.body.trim().length > 0 && !(m.meta as { ack?: unknown } | undefined)?.ack;
