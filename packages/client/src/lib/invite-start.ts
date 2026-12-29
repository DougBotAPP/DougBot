import type { TFunction } from "i18next";
import { ApiError } from "../api/http";
import type { Channel, InviteLink, InviteLinkTtl, OrgRole } from "../api/types";
import { sameList } from "./agent-edit";
import { agentGrammar } from "./grammar";
import { grants, isEveryone, sortRoles } from "./roles";
import { rowLookup } from "./row-lookup";

/** Look up the selected channels or agents in the order of the invitation. */
export const inviteItem = rowLookup<Pick<Channel, "id" | "name"> & Partial<Pick<Channel, "visibility">>>(
  (item) => item.id,
  "first",
);

/** What an invitation starts someone with besides #general and the right hand (ADR 0184), as its chips show it. */
export interface InviteStart {
  channelIds: string[];
  agentIds: string[];
}

/**
 * What the invite dialog sends: the picked cargos' own channels and agents (their reach on the roles read), then the
 * ones added by hand, less the ones taken out. Picking another cargo brings its own in; the ones taken out stay out.
 */
export function inviteStart(
  roles: readonly Pick<OrgRole, "id" | "channelIds" | "agentIds">[],
  picked: readonly string[],
  added: InviteStart,
  removed: InviteStart,
): InviteStart {
  const ids = new Set(picked);
  const mine = roles.filter((r) => ids.has(r.id));
  const pick = (kind: keyof InviteStart) => {
    const selected = new Set<string>();
    for (const role of mine) for (const id of role[kind] ?? []) selected.add(id);
    for (const id of added[kind]) selected.add(id);
    for (const id of removed[kind]) selected.delete(id);
    return [...selected];
  };
  return { channelIds: pick("channelIds"), agentIds: pick("agentIds") };
}

/** The items in one selection missing from the other, in their original order. */
export function missingPicks(
  a: { channelIds?: readonly string[]; agentIds?: readonly string[] },
  b: { channelIds?: readonly string[]; agentIds?: readonly string[] },
): InviteStart {
  const missing = (kind: keyof InviteStart) => {
    const excluded = new Set(b[kind]);
    return (a[kind] ?? []).filter((id) => !excluded.has(id));
  };
  return { channelIds: missing("channelIds"), agentIds: missing("agentIds") };
}

/** First selected role in display order for each item in a picker. */
export function inviteSources(roles: readonly OrgRole[], picked: readonly string[], kind: keyof InviteStart) {
  const sources = new Map<string, OrgRole>();
  const ids = new Set(picked);
  for (const role of sortRoles(roles.filter((r) => ids.has(r.id)))) {
    for (const id of role[kind] ?? []) if (!sources.has(id)) sources.set(id, role);
  }
  return sources;
}

/** What the picked cargos give with Todos: whether the person may talk to agents, and whether one is Administrador. */
export function inviteReach(roles: readonly Pick<OrgRole, "id" | "kind" | "permissions">[], picked: readonly string[]) {
  const held = roles.filter((r) => r.kind === "everyone" || picked.includes(r.id));
  const keys = grants(held.flatMap((r) => r.permissions));
  return {
    talks: keys.has("talk_to_agents"),
    admin: roles.some((r) => picked.includes(r.id) && r.permissions.includes("administrator")),
  };
}

/**
 * The channels an invitation may start someone in besides #general, the server's rule (`channelVerdicts`,
 * packages/engine/src/invite-choices.ts): a public one, one the viewer is in, or a private one limited to a picked
 * cargo. One an administrator only sees (ADR 0151) is none of these.
 */
export function invitableChannels<
  C extends Pick<Channel, "id" | "name" | "visibility" | "isMember" | "audienceRoleIds">,
>(channels: readonly C[], picked: readonly string[]): C[] {
  return channels.filter(
    (c) =>
      c.name !== "general" &&
      (c.visibility === "public" || c.isMember || (c.audienceRoleIds ?? []).some((r) => picked.includes(r))),
  );
}

/** How long a link works (ADR 0184), shortest first: the dialog's Validade, 30 days to start. */
export const INVITE_LINK_TTLS: readonly InviteLinkTtl[] = ["30m", "1h", "1d", "7d", "30d", "never"];
export const INVITE_LINK_TTL = "30d" satisfies InviteLinkTtl;
/** How many people a link takes (ADR 0184): the dialog's Máximo de pessoas; null, no limit (to start). */
export const INVITE_LINK_MAX_USES: readonly (number | null)[] = [1, 5, 10, 25, 50, 100, null];

/** A link's choices in the dialog. */
export interface LinkChoices {
  roleIds: string[];
  channelIds: string[];
  agentIds: string[];
  expiresIn: InviteLinkTtl;
  maxUses: number | null;
}

/**
 * The choices that make the workspace's own link (`plainLink`). Sent as Link opens, they renew it to 30 days at the
 * same address; an empty body only returns it as it is.
 */
export const INVITE_LINK_DEFAULTS: LinkChoices = {
  roleIds: [],
  channelIds: [],
  agentIds: [],
  expiresIn: INVITE_LINK_TTL,
  maxUses: null,
};

/**
 * Whether a link's choices are the workspace's own link (no cargo, no channel or agent besides #general and the right
 * hand, 30 days, no limit): the server answers those with that link, renewed (`createInviteLink`'s `atDefaults`).
 */
export const plainLink = (c: LinkChoices) =>
  c.roleIds.length === 0 &&
  c.channelIds.length === 0 &&
  c.agentIds.length === 0 &&
  c.maxUses === null &&
  c.expiresIn === INVITE_LINK_TTL;

/** Two links' choices alike: the one made still is what the fields say. */
export const sameChoices = (a: LinkChoices, b: LinkChoices) => {
  return (
    sameList(a.roleIds, b.roleIds) &&
    sameList(a.channelIds, b.channelIds) &&
    sameList(a.agentIds, b.agentIds) &&
    a.expiresIn === b.expiresIn &&
    a.maxUses === b.maxUses
  );
};

/**
 * The workspace's own link as listed, its address known: the one renewing it gives back (the newest), at the same
 * address, so Link mode shows it while it is renewed. One past its date since the list was read would come back as a
 * new address, so it isn't. A link from a server without `plain` is one.
 */
export const listedPlainLink = (links: readonly InviteLink[] | undefined, now = new Date()) =>
  links?.find(
    (l): l is InviteLink & { url: string } =>
      l.plain !== false && Boolean(l.url) && new Date(l.expiresAt).getTime() > now.getTime(),
  );

/** Whether a link took all its people: approving through it is refused until its maximum grows. */
export const linkFull = (link: Pick<InviteLink, "maxUses" | "uses">) =>
  link.maxUses !== null && link.maxUses !== undefined && (link.uses ?? 0) >= link.maxUses;

/**
 * A request's approval starts on its link's cargos the approver may give (ADR 0184 §8); the others, Todos aside, are
 * left out, and the request names them (`leftOut`, top first).
 */
export function approvalCargos(roles: readonly OrgRole[], linkRoleIds: readonly string[]) {
  return {
    given: linkRoleIds.filter((id) => roles.some((r) => r.id === id && r.givable)),
    leftOut: sortRoles(roles.filter((r) => linkRoleIds.includes(r.id) && !isEveryone(r) && !r.givable)).map(
      (r) => r.name,
    ),
  };
}

const DAY_MS = 86_400_000;

/** A link Convites shows in the attention tone: it took all its people, or it has less than a day left. */
export const linkNeedsAttention = (
  link: Pick<InviteLink, "maxUses" | "uses" | "expiresAt" | "neverExpires">,
  now = new Date(),
) => linkFull(link) || (!link.neverExpires && new Date(link.expiresAt).getTime() - now.getTime() < DAY_MS);

/** What a link or an invitation gives: its cargos, and the channels and agents past #general and the right hand. */
export interface InviteLists extends InviteStart {
  roleIds: string[];
}

/**
 * What Editar link or Editar convite saves: only the lists that changed from what it gives now, each compared as the
 * form would send it. The server checks every id it gets for whoever edits, so a list left as someone higher made it
 * (a cargo above theirs, a channel they aren't in) stays as it is instead of refusing the save.
 */
export function changedLists(
  was: { roleIds?: readonly string[]; channelIds?: readonly string[]; agentIds?: readonly string[] },
  now: InviteLists,
): Partial<InviteLists> {
  return {
    ...(sameList(now.roleIds, was.roleIds ?? []) ? {} : { roleIds: now.roleIds }),
    ...(sameList(now.channelIds, was.channelIds ?? []) ? {} : { channelIds: now.channelIds }),
    ...(sameList(now.agentIds, was.agentIds ?? []) ? {} : { agentIds: now.agentIds }),
  };
}

/**
 * Why the server refused a send, a link or an approval for one of its picks (ADR 0184): a channel or an agent gone or
 * no longer the sender's to give (`invitation.channel`, `invitation.agent`, naming it), or a cargo they may no longer
 * give.
 */
export type InviteRefusal =
  | { kind: "channel"; id: string; name: string | null; why: "archived" | "left" | "gone" }
  | { kind: "agent"; id: string; name: string | null; why: "gone" | "locked" }
  | { kind: "role" };

/** A refused channel or agent: its token is marked and `inviteRefusalText` says why. */
export type RefusedPick = Exclude<InviteRefusal, { kind: "role" }>;

const ROLE_REFUSALS = new Set(["role.unknown", "role.above_you", "role.grant_forbidden"]);

/** The pick an error refuses, from its code and params; null for any other error. */
export function inviteRefusal(error: unknown): InviteRefusal | null {
  if (!(error instanceof ApiError)) return null;
  const p = error.params ?? {};
  const name = typeof p.name === "string" && p.name ? p.name : null;
  if (error.code === "invitation.channel" && typeof p.channelId === "string")
    return { kind: "channel", id: p.channelId, name, why: p.why === "archived" || p.why === "left" ? p.why : "gone" };
  if (error.code === "invitation.agent" && typeof p.agentId === "string")
    return { kind: "agent", id: p.agentId, name, why: p.why === "locked" ? "locked" : "gone" };
  return ROLE_REFUSALS.has(error.code) ? { kind: "role" } : null;
}

/** A refused pick's line: what happened to it, and taking it out as the way on. */
export function inviteRefusalText(t: TFunction, r: RefusedPick): string {
  if (r.kind === "channel")
    return r.why === "gone" || !r.name
      ? t("invites.refused.channelGone")
      : t(r.why === "archived" ? "invites.refused.channelArchived" : "invites.refused.channelLeft", {
          channel: r.name,
        });
  if (!r.name) return t("invites.refused.agentUnnamed");
  return t(r.why === "gone" ? "invites.refused.agentGone" : "invites.refused.agentLocked", agentGrammar(r.name));
}
