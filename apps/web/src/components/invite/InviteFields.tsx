import type { Channel, OrgRole } from "@dougbot/client";
import { channelMembersQuery, useApi, useChannelCategories, useChannels, useRoles } from "@dougbot/client";
import { listsAgent } from "@dougbot/client/lib/audience";
import { joinNames } from "@dougbot/client/lib/format";
import { agentGrammar } from "@dougbot/client/lib/grammar";
import {
  changedLists,
  type InviteLists,
  type InviteRefusal,
  type InviteStart,
  invitableChannels,
  inviteReach,
  inviteRefusalText,
  inviteStart,
} from "@dougbot/client/lib/invite-start";
import { personalHelperRole } from "@dougbot/client/lib/personal-view";
import { isRightHand } from "@dougbot/client/lib/right-hand";
import { everyoneOf, isEveryone, sortRoles } from "@dougbot/client/lib/roles";
import { shownName } from "@dougbot/client/lib/shown-name";
import { isPersonal } from "@dougbot/client/lib/workspace-mode";
import {
  ChipField,
  type ChipFieldOption,
  type ChipFieldToken,
  Field,
  Icon,
  type IconName,
  Menu,
  MenuHeading,
  RoleMark,
  Select,
} from "@dougbot/ui";
import { useQueries } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { useTranslation } from "react-i18next";
import { AgentAvatar } from "@/components/AgentAvatar";
import { useOrg } from "@/components/org-context";
import { RoleChoices } from "@/components/roles/RolesPicker";
import { useDirectory } from "@/hooks/useDirectory";
import { lookOf } from "@/lib/look";

/*
 * What an invitation or a link gives (ADR 0184), as the invite dialog, Editar link and Editar convite ask it: Cargo,
 * Canais and Agentes, each a kit Field with its label and ⓘ on top and the control at the field's width.
 */

const NONE: InviteStart = { channelIds: [], agentIds: [] };

/** The role picker's value for no cargo in a personal workspace: a member, who uses the agents. */
export const MEMBER = "member";

/**
 * The fields' state. A picked cargo brings its own channels and agents (`inviteStart`); what the person takes out
 * stays out, and what they add stays in, whatever cargo comes or goes. `exact`: the lists are what an existing link or
 * invitation gives, so a cargo's own channel it left out starts out.
 */
export function useInviteChoices(start: InviteLists, { exact = false }: { exact?: boolean } = {}) {
  const { org } = useOrg();
  const roles = useRoles(org.id).data?.roles ?? [];
  const [roleIds, setRoleIds] = useState(start.roleIds);
  const [added, setAdded] = useState<InviteStart>({ channelIds: start.channelIds, agentIds: start.agentIds });
  const [taken, setTaken] = useState<InviteStart | null>(exact ? null : NONE);
  // While the roles load, the cargos stay as given; then only ones still there count.
  const validRoleIds = new Set<string>();
  for (const r of roles) {
    if (!isEveryone(r)) validRoleIds.add(r.id);
  }
  const picked = roles.length ? roleIds.filter((id) => validRoleIds.has(id)) : roleIds;
  const own = inviteStart(roles, picked, NONE, NONE);
  const first = inviteStart(roles, start.roleIds, NONE, NONE);
  const startChannelSet = new Set(start.channelIds);
  const startAgentSet = new Set(start.agentIds);
  const removed = taken ?? {
    channelIds: first.channelIds.filter((id) => !startChannelSet.has(id)),
    agentIds: first.agentIds.filter((id) => !startAgentSet.has(id)),
  };
  const pickedSet = new Set(picked);
  const sortedPickedRoles = sortRoles(roles.filter((r) => pickedSet.has(r.id)));
  const roleByTarget = new Map<string, OrgRole>();
  for (const r of sortedPickedRoles) {
    for (const cid of r.channelIds ?? []) {
      if (!roleByTarget.has(cid)) roleByTarget.set(cid, r);
    }
    for (const aid of r.agentIds ?? []) {
      if (!roleByTarget.has(aid)) roleByTarget.set(aid, r);
    }
  }
  const set = (kind: keyof InviteStart, id: string, on: boolean) => {
    const without = (list: string[]) => list.filter((x) => x !== id);
    setAdded((a) => ({ ...a, [kind]: on ? [...without(a[kind]), id] : without(a[kind]) }));
    setTaken({ ...removed, [kind]: on ? without(removed[kind]) : [...without(removed[kind]), id] });
  };
  return {
    roles,
    roleIds: picked,
    setRoleIds: (ids: string[]) => {
      setTaken(removed);
      setRoleIds(ids);
    },
    start: inviteStart(roles, picked, added, removed),
    /** The picked cargos' own channels and agents. */
    own,
    /** The first picked cargo that brings a channel or an agent, for its token's tip and its row. */
    roleOf: (id: string) => roleByTarget.get(id),
    set,
  };
}

export type InviteChoices = ReturnType<typeof useInviteChoices>;

/** A line under a field: a muted note, or what to fix in the danger tone. */
export function FieldLine({
  id,
  tone,
  icon,
  children,
}: {
  id?: string;
  tone?: "danger";
  icon?: IconName;
  children: ReactNode;
}) {
  return (
    <p
      id={id}
      className={`${tone === "danger" ? "ac-field__error" : "ac-field__example"} invite-line ac-iconline`}
      role={tone === "danger" ? "alert" : undefined}
    >
      <Icon name={icon ?? (tone === "danger" ? "alert" : "info")} size={14} />
      <span>{children}</span>
    </p>
  );
}

/**
 * Cargo: each picked cargo's mark and name, or Todos' and "Membro" with none; a menu that stays open while ticking,
 * of the cargos the person may give, and a picked one they can't, to take out. A personal workspace says it in its
 * plain words (ADR 0159): "Pode", one choice.
 */
export function RoleField({ choices, id }: { choices: InviteChoices; id: string }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const roles = choices.roles;
  if (isPersonal(org)) {
    const helper = personalHelperRole(roles);
    const label = t("invites.rolePersonal");
    const options = [
      { value: MEMBER, label: t("members.dialog.role.uses"), hint: t("members.dialog.role.usesText") },
      ...(helper
        ? [{ value: helper.id, label: t("members.dialog.role.helps"), hint: t("members.dialog.role.helpsText") }]
        : []),
      ...sortRoles(roles.filter((r) => !isEveryone(r) && r.givable && r.id !== helper?.id)).map((r) => ({
        value: r.id,
        label: r.name,
      })),
    ];
    const value = choices.roleIds.find((r) => options.some((o) => o.value === r)) ?? MEMBER;
    return (
      <Field label={label} id={id}>
        <Select value={value} options={options} onValueChange={(v) => choices.setRoleIds(v === MEMBER ? [] : [v])} />
      </Field>
    );
  }
  const label = t("invites.role");
  const everyone = everyoneOf(roles);
  const picked = sortRoles(roles.filter((r) => choices.roleIds.includes(r.id)));
  return (
    <Field label={label} id={id} hint={{ name: t("common.about", { label }), text: t("invites.roleHint") }}>
      <Menu
        label={label}
        align="start"
        className="invite-rolemenu"
        trigger={
          <button type="button" id={id} className="ac-select__trigger invite-role">
            <span className="ac-select__value invite-role__value">
              {picked.length ? (
                picked.map((r) => (
                  <span key={r.id} className="invite-role__item ac-iconline">
                    <RoleMark color={r.color} icon={r.icon} size={18} />
                    <span>{r.name}</span>
                  </span>
                ))
              ) : (
                <span className="invite-role__item ac-iconline">
                  {everyone && <RoleMark color={everyone.color} icon={everyone.icon} size={18} />}
                  <span>{t("roles.member")}</span>
                </span>
              )}
            </span>
            <svg className="ac-select__chev" viewBox="0 0 20 20" aria-hidden="true">
              <path d="m6 8 4 4 4-4" />
            </svg>
          </button>
        }
      >
        <MenuHeading>{t("rolesPage.rolesCta")}</MenuHeading>
        <RoleChoices roles={roles} value={choices.roleIds} onChange={choices.setRoleIds} invite />
      </Menu>
    </Field>
  );
}

/** A channel refused when sending (`inviteRefusal`): its token turns invalid and its line says why. */
type RefusedChannel = Extract<InviteRefusal, { kind: "channel" }>;

/**
 * Canais: #general first, fixed; then the cargo's channels and the ones added. The list floats under the field: the
 * cargo's channels, then the sidebar's categories, each row with how many people are there and the agents by name.
 */
export function ChannelsField({
  choices,
  id,
  fromChannelId,
  refused,
}: {
  choices: InviteChoices;
  id: string;
  /** Inviting from a channel's "Adicionar pessoa ou agente": that channel says so. */
  fromChannelId?: string;
  refused?: RefusedChannel | null;
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const api = useApi();
  const dir = useDirectory(org.id);
  const channels = useChannels(org.id).data ?? [];
  const categories = useChannelCategories(org.id).data ?? [];
  const [listed, setListed] = useState(false);
  const personal = isPersonal(org);
  const general = channels.find((c) => c.name === "general");
  const offered = invitableChannels(channels, choices.roleIds);
  // Who is in each channel, read once the list first opens.
  const rosters = useQueries({
    queries: offered.map((c) => ({ ...channelMembersQuery(api, org.id, c.id), enabled: listed })),
  });
  const byId = new Map<string, Channel>(offered.map((c) => [c.id, c]));
  const fromRole = new Set(choices.own.channelIds);
  const icon = (c: Channel) => (c.visibility === "private" ? "lock" : "channel");
  const tokens: ChipFieldToken[] = [
    ...(general
      ? [
          {
            key: general.id,
            label: general.name,
            leading: <Icon name="channel" size={14} />,
            fixed: true,
            tip: t("invites.general", { channel: general.name }),
          },
        ]
      : []),
    ...choices.start.channelIds.flatMap((cid) => {
      const c = byId.get(cid) ?? (refused?.id === cid ? channels.find((x) => x.id === cid) : undefined);
      if (!c && refused?.id !== cid) return [];
      const name = c?.name ?? refused?.name ?? "?";
      const role = choices.roleOf(cid);
      const tip = role
        ? t("invites.fromRole", { role: role.name })
        : cid === fromChannelId
          ? t("invites.fromChannel")
          : undefined;
      return [
        {
          key: cid,
          label: name,
          leading: <Icon name={c ? icon(c) : "channel"} size={14} />,
          removeLabel: t("common.removeName", { name: `#${name}` }),
          tip,
          fresh: fromRole.has(cid),
          state: refused?.id === cid ? ("invalid" as const) : undefined,
        },
      ];
    }),
  ];
  const order = (list: Channel[]) =>
    list.sort((a, b) => {
      const diff = (a.position ?? 0) - (b.position ?? 0);
      return diff !== 0 ? diff : a.name.localeCompare(b.name);
    });
  const pickedRoleIds = new Set(choices.roleIds);
  const cargoNames = sortRoles(choices.roles.filter((r) => pickedRoleIds.has(r.id))).map((r) => r.name);
  const roleChannels: Channel[] = [];
  const looseChannels: Channel[] = [];
  const byCategory = new Map<string, Channel[]>();
  for (const g of categories) byCategory.set(g.id, []);
  for (const c of offered) {
    if (fromRole.has(c.id)) roleChannels.push(c);
    else if (c.categoryId && byCategory.has(c.categoryId)) byCategory.get(c.categoryId)?.push(c);
    else looseChannels.push(c);
  }
  const groups = [
    {
      name: t("invites.groupRole", { count: cargoNames.length, roles: joinNames(cargoNames, t) }),
      list: order(roleChannels),
    },
    {
      name: personal ? t("invites.channelsPersonal") : t("shell.channels"),
      list: order(looseChannels),
    },
    ...[...categories]
      .sort((a, b) => a.position - b.position)
      .map((g) => ({ name: g.name, list: order(byCategory.get(g.id) ?? []) })),
  ].filter((g) => g.list.length > 0);
  const rosterById = new Map<string, (typeof rosters)[number]["data"]>();
  for (let i = 0; i < offered.length; i++) {
    const ch = offered[i];
    if (ch) rosterById.set(ch.id, rosters[i]?.data);
  }
  const said = (c: Channel) => {
    if (c.visibility === "private" && c.isMember) return t("members.dialog.where.private");
    const roster = rosterById.get(c.id);
    if (!roster) return " ";
    const agents = roster.filter((m) => m.type === "agent").flatMap((m) => dir.agentById.get(m.id) ?? []);
    const people = roster.filter((m) => m.type === "person").length;
    return [
      t("members.dialog.where.people", { count: people }),
      agents.length
        ? joinNames(
            agents.slice(0, 2).map((a) => a.name),
            t,
          )
        : null,
    ]
      .filter(Boolean)
      .join(" · ");
  };
  const startChannelIds = new Set(choices.start.channelIds);
  const rows: ChipFieldOption[] = groups.flatMap((g) =>
    g.list.map((c) => ({
      value: c.id,
      label: `#${c.name}`,
      leading: <Icon name={icon(c)} size={16} />,
      description: said(c),
      group: g.name,
      picked: startChannelIds.has(c.id),
    })),
  );
  const label = personal ? t("invites.channelsPersonal") : t("invites.channels");
  const lineId = `${id}-line`;
  return (
    <Field
      label={label}
      id={id}
      hint={{
        name: t("common.about", { label }),
        text: t(personal ? "invites.channelsHintPersonal" : "invites.channelsHint"),
      }}
    >
      <ChipField
        tokens={tokens}
        onRemove={(cid) => choices.set("channelIds", cid, false)}
        placeholder={t(personal ? "invites.addChannelPersonal" : "invites.addChannel")}
        options={rows}
        onPick={(o) => choices.set("channelIds", o.value, !o.picked)}
        onOpenChange={(open) => {
          if (open) setListed(true);
        }}
        listLabel={label}
        empty={(query) => (query ? t("invites.noChannel", { query }) : t("invites.noChannels"))}
        aria-describedby={refused ? lineId : undefined}
      />
      {refused && (
        <FieldLine id={lineId} tone="danger">
          {inviteRefusalText(t, refused)}
        </FieldLine>
      )}
    </Field>
  );
}

/** An agent refused when sending (`inviteRefusal`): it left the team. */
type RefusedAgent = Extract<InviteRefusal, { kind: "agent" }>;

/**
 * Agentes: the right hand first, fixed (everyone has it); then the ones added: who the person starts with (pinned on
 * top of their list, named in the e-mail). Every agent answers whoever joins
 * (docs/adr/doug-0201-agents-answer-the-whole-team.md), so any of them may go.
 */
export function AgentsField({
  choices,
  id,
  refused,
}: {
  choices: InviteChoices;
  id: string;
  refused?: RefusedAgent | null;
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const dir = useDirectory(org.id);
  const right = dir.agents.find(isRightHand);
  const listed = dir.agents.filter((a) => !isRightHand(a) && listsAgent(org, a));
  const reach = inviteReach(choices.roles, choices.roleIds);
  const byId = new Map(listed.map((a) => [a.id, a]));
  const shown = choices.start.agentIds.filter((aid) => byId.has(aid) || refused?.id === aid);
  const tokens: ChipFieldToken[] = [
    ...(right
      ? [
          {
            key: right.id,
            label: right.name,
            leading: <AgentAvatar name={right.name} appearance={lookOf(right)} size="xs" />,
            fixed: true,
            tip: t("invites.rightHand", agentGrammar(right.name)),
          },
        ]
      : []),
    ...shown.map((aid) => {
      const a = byId.get(aid);
      const name = a?.name ?? refused?.name ?? "?";
      return {
        key: aid,
        label: name,
        leading: a ? <AgentAvatar name={a.name} appearance={lookOf(a)} size="xs" /> : undefined,
        removeLabel: t("common.removeName", { name }),
        state: refused?.id === aid ? ("invalid" as const) : undefined,
      };
    }),
  ];
  const agentsGroup = t("invites.agents");
  const startAgentIds = new Set(choices.start.agentIds);
  const rows: ChipFieldOption[] = [
    ...(right
      ? [
          {
            value: right.id,
            label: right.name,
            leading: <AgentAvatar name={right.name} appearance={lookOf(right)} size="sm" />,
            description: t("invites.agent.rightHand", agentGrammar(right.name)),
            group: agentsGroup,
            disabled: true,
            picked: true,
          },
        ]
      : []),
    ...[...listed]
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((a) => ({
        value: a.id,
        label: shownName(a.name),
        leading: <AgentAvatar name={a.name} appearance={lookOf(a)} size="sm" />,
        description: a.role ?? "",
        group: agentsGroup,
        picked: startAgentIds.has(a.id),
      })),
  ];
  const label = t("invites.agents");
  const lineId = `${id}-line`;
  const pickedRoleIds = new Set(choices.roleIds);
  const admin = sortRoles(
    choices.roles.filter((r) => pickedRoleIds.has(r.id) && r.permissions.includes("administrator")),
  )[0];
  return (
    <Field label={label} id={id} hint={{ name: t("common.about", { label }), text: t("invites.agentsHint") }}>
      <ChipField
        tokens={reach.talks ? tokens : tokens.slice(0, right ? 1 : 0)}
        onRemove={(aid) => choices.set("agentIds", aid, false)}
        placeholder={t("invites.addAgent")}
        options={rows}
        onPick={(o) => choices.set("agentIds", o.value, !o.picked)}
        listLabel={label}
        empty={(query) => (query ? t("invites.noAgent", { query }) : t("invites.noAgents"))}
        disabled={!reach.talks}
        aria-describedby={refused || !reach.talks || admin ? lineId : undefined}
      />
      {refused ? (
        <FieldLine id={lineId} tone="danger">
          {inviteRefusalText(t, refused)}
        </FieldLine>
      ) : !reach.talks ? (
        <FieldLine id={lineId}>{t("invites.noTalk")}</FieldLine>
      ) : (
        admin && <FieldLine id={lineId}>{t("invites.admin", { role: admin.name })}</FieldLine>
      )}
    </Field>
  );
}

/** The agents an invitation sends: none when the person can't talk to agents. */
export const agentsToSend = (choices: InviteChoices) =>
  inviteReach(choices.roles, choices.roleIds).talks ? choices.start.agentIds : [];

/** The cargos as the server takes them: a personal workspace's "member" is none. */
export const rolesToSend = (choices: InviteChoices) => choices.roleIds.filter((id) => id !== MEMBER);

/** The channels an invitation sends: the ones the viewer may still name, besides #general. */
export function channelsToSend(choices: InviteChoices, channels: readonly Channel[]) {
  const offered = new Set(invitableChannels(channels, choices.roleIds).map((c) => c.id));
  return choices.start.channelIds.filter((cid) => offered.has(cid));
}

/**
 * What Editar sends of a link's or an invitation's choices: only the lists changed from `was` (`changedLists`). The
 * agents compare as sent (none when the person won't talk to agents) and stay as they are while the cargos load. The
 * channels compare as the fields hold them, so one the editor can't see never counts as a change.
 */
export function changedChoices(choices: InviteChoices, channels: readonly Channel[], was: InviteLists) {
  const changed = changedLists(was, {
    roleIds: rolesToSend(choices),
    channelIds: choices.start.channelIds,
    agentIds: choices.roles.length ? agentsToSend(choices) : was.agentIds,
  });
  return changed.channelIds ? { ...changed, channelIds: channelsToSend(choices, channels) } : changed;
}

/** A role's mark for a row or a link: the first cargo's, or Todos' for a member. */
export function MarkOf({ roles, ids, size }: { roles: readonly OrgRole[]; ids: readonly string[]; size: number }) {
  const idSet = new Set(ids);
  const first = sortRoles(roles.filter((r) => idSet.has(r.id)))[0] ?? everyoneOf(roles);
  return first ? <RoleMark color={first.color} icon={first.icon} size={size} /> : null;
}
