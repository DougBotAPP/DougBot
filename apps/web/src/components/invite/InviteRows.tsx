import type { Channel, OrgRole } from "@dougbot/client";
import { daysBetween, formatShortDate, heldWhole, joinNames, relativeTime } from "@dougbot/client/lib/format";
import { sortRoles } from "@dougbot/client/lib/roles";
import { Icon, type IconName } from "@dougbot/ui";
import type { TFunction } from "i18next";
import type { ReactNode } from "react";

/** "agora", "há 2 h", "ontem", "em 22 out": when something happened, to follow a verb. */
export function whenWords(t: TFunction, locale: string, iso: string, now = new Date()) {
  if (daysBetween(iso, now) > 1) return t("members.when.on", { date: formatShortDate(locale, iso) });
  return relativeTime(t, locale, iso, now);
}

/**
 * A request, an invitation, a link or a suggestion as a MediaRow: the face and who or what it is on one line, its
 * actions at that line's end (under everything where the list is narrow), and what it is and its state under them at
 * the row's width.
 */
export function Who({
  face,
  name,
  sub,
  children,
}: {
  face: ReactNode;
  name: string;
  sub: ReactNode;
  children?: ReactNode;
}) {
  return (
    <>
      <span className="ac-mediarow__face">{face}</span>
      <span className="ac-mediarow__head">
        <b className="members-row__name">{name}</b>
      </span>
      <span className="ac-mediarow__body">
        <span className="members-row__line">
          {sub && <span className="small muted members-row__sub">{sub}</span>}
          {children}
        </span>
      </span>
    </>
  );
}

/** A row's state, as an icon and words ("Expira em 5 dias", "Pediu pelo link há 3 h"). */
export function State({ icon, tone, children }: { icon: IconName; tone?: "soon" | "ok" | "bad"; children: ReactNode }) {
  return (
    <span className="members-row__state ac-iconline" data-tone={tone}>
      <Icon name={icon} size={14} />
      <span>{children}</span>
    </span>
  );
}

/** What an invitation or a link gives, by name: its cargos, its channels (#general first when said) and its agents. */
export interface Gives {
  roleIds?: readonly string[];
  channelIds: readonly string[];
  agentIds: readonly string[];
}

type ChannelEntry = Pick<Channel, "id" | "name">;
type ChannelIndex = { byId: Map<string, ChannelEntry>; general: ChannelEntry | undefined };

const channelIndexCache = new WeakMap<readonly ChannelEntry[], ChannelIndex>();
const roleByIdCache = new WeakMap<readonly OrgRole[], Map<string, OrgRole>>();

function indexChannels(channels: readonly ChannelEntry[]): ChannelIndex {
  const cached = channelIndexCache.get(channels);
  if (cached) return cached;
  const byId = new Map<string, ChannelEntry>();
  let general: ChannelEntry | undefined;
  for (const c of channels) {
    if (!byId.has(c.id)) byId.set(c.id, c);
    if (!general && c.name === "general") general = c;
  }
  const index: ChannelIndex = { byId, general };
  channelIndexCache.set(channels, index);
  return index;
}

function indexRoles(roles: readonly OrgRole[]): Map<string, OrgRole> {
  const cached = roleByIdCache.get(roles);
  if (cached) return cached;
  const byId = new Map<string, OrgRole>();
  for (const r of roles) {
    if (!byId.has(r.id)) byId.set(r.id, r);
  }
  roleByIdCache.set(roles, byId);
  return byId;
}

/**
 * "Suporte · #general e #suporte · Max": the cargos (when `roles`), the channels and the agents an invitation, a link
 * or a request's link gives, each part's names joined, the parts by "·". `general`: #general said first. A channel or
 * an agent no longer there is left out.
 */
export function givesText(
  t: TFunction,
  gives: Gives,
  look: {
    roles: readonly OrgRole[];
    channels: readonly ChannelEntry[];
    agentName: (id: string) => string | undefined;
    general?: boolean;
    member?: boolean;
  },
) {
  let cargos: string[] = [];
  if (gives.roleIds && gives.roleIds.length > 0) {
    const roleById = indexRoles(look.roles);
    const matched: OrgRole[] = [];
    for (const id of new Set(gives.roleIds)) {
      const role = roleById.get(id);
      if (role) matched.push(role);
    }
    cargos = sortRoles(matched).map((r) => r.name);
  }
  const { byId: channelById, general: generalChannel } = indexChannels(look.channels);
  const general = look.general ? generalChannel : undefined;
  const channels: string[] = [];
  if (general) channels.push(`#${general.name}`);
  for (const id of gives.channelIds) {
    const c = channelById.get(id);
    if (c && c.id !== general?.id) channels.push(heldWhole(`#${c.name}`));
  }
  const agents = gives.agentIds.flatMap((id) => look.agentName(id) ?? []);
  return [
    gives.roleIds ? (cargos.length ? joinNames(cargos, t) : look.member ? t("roles.member") : null) : null,
    channels.length ? joinNames(channels, t) : null,
    agents.length ? joinNames(agents, t) : null,
  ]
    .filter(Boolean)
    .join(" · ");
}
