import { useChannels, usePortalOverview } from "@dougbot/client";
import { useDms, useSidebarView } from "@dougbot/client/core-queries";
import { hiddenAgentIds } from "@dougbot/client/lib/audience";
import { channelTitle } from "@dougbot/client/lib/channel-name";
import { frontRow } from "@dougbot/client/lib/dm-tabs";
import { rowTime } from "@dougbot/client/lib/format";
import { GROUP_MARK } from "@dougbot/client/lib/group-faces";
import { previewBody } from "@dougbot/client/lib/message-body";
import { clientRoomOf } from "@dougbot/client/lib/portal";
import { recentDms } from "@dougbot/client/lib/recent";
import { isRightHand } from "@dougbot/client/lib/right-hand";
import { shownName } from "@dougbot/client/lib/shown-name";
import { badgeCount, looksUnread } from "@dougbot/client/lib/unread";
import { Avatar, Button } from "@dougbot/ui";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { AgentAvatar } from "@/components/AgentAvatar";
import { AgentDoingLine } from "@/components/AgentDoingLine";
import { useNavDrawer } from "@/components/NavDrawer";
import { useOrg } from "@/components/org-context";
import { ChannelPhoto } from "@/components/ProfilePhotoView";
import { ClientFaces } from "@/components/sidebar-helpers";
import { usePortalOn, useTeamFirst } from "@/components/sidebar-setup-hooks";
import { useDirectory } from "@/hooks/useDirectory";
import { useAgentPresence } from "@/hooks/usePresence";

/** How many clients the home lists (the rest are in the sidebar). */
const CLIENTS = 6;

/**
 * Conversas at a narrow width (docs/adr/doug-0055-redesign-vidro.md, phone.html's list): under the widgets, Fixado (the
 * Doug), Mensagens diretas (each agent and person I talked to, latest first) and Clientes (the groups with something
 * said, latest first), each with who spoke last and what they said. On a
 * wide window the sidebar holds them, so this shows nothing there.
 */
export function HomeRoster() {
  const drawer = useNavDrawer();
  if (!drawer?.compact) return null;
  return <CompactHomeRoster />;
}

function CompactHomeRoster() {
  const { t, i18n } = useTranslation();
  const { org, me } = useOrg();
  const dir = useDirectory(org.id);
  const channels = useChannels(org.id).data ?? [];
  const doug = dir.agents.find((a) => isRightHand(a));
  // Lime only while it works (the mock's "··· Montando o relatório semanal"); otherwise its role, muted.
  const working = useAgentPresence(doug?.id)?.work?.state === "working";
  // Clientes holds the clients' rooms (a group matched to one of this workspace's portal clients, `clientRoomOf`); the
  // other groups (#general, a team's HQs) are Grupos, as the sidebar's.
  const portalOn = usePortalOn();
  const overview = usePortalOverview(org.id, portalOn);
  const portalClients = overview.data?.clients;
  // The team, one row with its faces (the sidebar's Time on a phone): before the groups where there is no client yet (a
  // new workspace sees the team it just made on its first screen), after the clients' rooms otherwise.
  const teamFirst = useTeamFirst(org.id, false);
  const team = dir.agents.filter((a) => !isRightHand(a));
  const talked = channels
    .filter((c) => c.isMember && c.lastMessage)
    .sort((a, b) => (b.lastMessage?.createdAt ?? "").localeCompare(a.lastMessage?.createdAt ?? ""));
  const recent = talked.length > 0 ? talked : channels.filter((c) => c.isMember);
  // While the clients load, one list under a quiet bar (the sidebar's `pending`): the title never flips. A read that
  // failed is known too (no clients until a later read brings them): the bar never stays.
  const clientsKnown = !portalOn || portalClients !== undefined || overview.isError;
  const clients: typeof recent = [];
  const groups: typeof recent = [];
  if (!clientsKnown) {
    for (let i = 0; i < recent.length && clients.length < CLIENTS; i++) {
      clients.push(recent[i] as (typeof recent)[number]);
    }
  } else {
    for (const c of recent) {
      if (portalClients && clientRoomOf(c, portalClients)) {
        if (clients.length < CLIENTS) clients.push(c);
      } else if (groups.length < CLIENTS) {
        groups.push(c);
      }
      if (clients.length >= CLIENTS && groups.length >= CLIENTS) break;
    }
  }
  const time = (iso: string) => rowTime(i18n.language, iso);
  return (
    <div className="vd-roster">
      {doug && (
        <section aria-label={t("places.fixed")}>
          <h2 className="vd-roster__title">{t("places.fixed")}</h2>
          <Link
            to="/org/$orgId/dm/agent/$agentId"
            params={{ orgId: org.id, agentId: doug.id }}
            className="vd-roster__row vd-roster__row--doug"
          >
            <AgentAvatar agentId={doug.id} name={shownName(doug.name)} size="md" />
            <span className="vd-roster__text">
              <b>{shownName(doug.name)}</b>
              {working ? (
                <AgentDoingLine agentId={doug.id} className="vd-roster__doing" askStep />
              ) : (
                <small>{doug.role}</small>
              )}
            </span>
          </Link>
        </section>
      )}
      <DirectRows />
      {teamFirst && <TeamRow agents={team} />}
      {[
        { key: "clients", title: clientsKnown ? t("places.clients") : null, list: clients },
        { key: "groups", title: t("shell.channels"), list: groups },
      ].map(
        ({ key, title, list }) =>
          list.length > 0 && (
            <section key={key} aria-label={title ?? t("common.loadingList")}>
              {title ? (
                <h2 className="vd-roster__title">{title}</h2>
              ) : (
                <span className="vd-roster__title sidebar__label--wait" aria-hidden="true" />
              )}
              {list.map((c) => {
                const last = c.lastMessage;
                const body = last ? previewBody(t, last.preview, last.meta ?? null, last.mediaKind) : (c.topic ?? "");
                const unread = looksUnread(c) ? (c.unreadCount ?? 0) : 0;
                const title = channelTitle(c);
                return (
                  <Link
                    key={c.id}
                    to="/org/$orgId/c/$channelId"
                    params={{ orgId: org.id, channelId: c.id }}
                    className="vd-roster__row"
                  >
                    {/* Who spoke last stands for a client's room only: any other group is its photo or a round "#",
                        never a person's face nor its name's first letter (`groupFaces`). */}
                    {last && key === "clients" && clientsKnown ? (
                      <ClientFaces last={last} rightHandId={doug?.id ?? null} />
                    ) : c.icon ? (
                      <ChannelPhoto icon={c.icon} size={36} />
                    ) : (
                      <Avatar name={title} initials={GROUP_MARK} size="md" />
                    )}
                    <span className="vd-roster__text">
                      <b>{title}</b>
                      {body && (
                        <small>
                          {last?.authorType === "person" && last.authorId === me.user.id
                            ? `${t("shell.you")}: ${body}`
                            : last?.authorName
                              ? `${shownName(last.authorName)}: ${body}`
                              : body}
                        </small>
                      )}
                    </span>
                    <span className="vd-roster__end">
                      {last && <small>{time(last.createdAt)}</small>}
                      {unread > 0 && <span className="vd-roster__count">{badgeCount(unread)}</span>}
                    </span>
                  </Link>
                );
              })}
            </section>
          ),
      )}
      {!teamFirst && <TeamRow agents={team} />}
    </div>
  );
}

/** How many conversations show before "Ver tudo"; one with something unread shows wherever it falls. */
const DIRECTS = 8;

/**
 * "Mensagens diretas": one row per agent and person I talked to, latest first, whose line, time and address are the
 * conversation's in front (an agent's "+" tab too, `frontRow`). The Doug is Fixado, never listed twice.
 */
function DirectRows() {
  const { t, i18n } = useTranslation();
  const { org, me } = useOrg();
  const dir = useDirectory(org.id);
  const dms = useDms(org.id).data ?? [];
  const view = useSidebarView(org.id);
  const [all, setAll] = useState(false);
  const hidden = hiddenAgentIds(org, dir.agents);
  for (const id of view.hiddenAgents ?? []) hidden.add(id);
  const rows = recentDms(dms.map(frontRow), hidden).flatMap((d) => {
    const agent = d.with.type === "agent" ? dir.agentById.get(d.with.id) : undefined;
    const member = d.with.type === "person" ? dir.memberById.get(d.with.id) : undefined;
    if (agent ? isRightHand(agent) : !member || member.userId === me.user.id) return [];
    return [{ d, agent, member, name: agent ? shownName(agent.name) : (member?.name ?? d.with.name) }];
  });
  if (rows.length === 0) return null;
  const shown = all ? rows : rows.filter(({ d }, i) => i < DIRECTS || d.unread > 0);
  return (
    <section aria-label={t("shell.directMessages")}>
      <h2 className="vd-roster__title">{t("shell.directMessages")}</h2>
      {shown.map(({ d, agent, member, name }) => {
        const last = d.lastMessage;
        const body = last ? previewBody(t, last.body, last.meta ?? null, last.mediaKind) : null;
        // In a DM with an agent, what a person wrote is mine.
        const said = body && agent && last?.authorType === "person" ? `${t("shell.you")}: ${body}` : body;
        const line = said || agent?.role;
        return (
          <Link
            key={d.base}
            to="/org/$orgId/c/$channelId"
            params={{ orgId: org.id, channelId: d.channelId }}
            className="vd-roster__row"
          >
            {agent ? (
              <AgentAvatar agentId={agent.id} name={name} size="md" />
            ) : (
              <Avatar name={name} imageUrl={member?.image} size="md" />
            )}
            <span className="vd-roster__text">
              <b>{name}</b>
              {line && <small>{line}</small>}
            </span>
            <span className="vd-roster__end">
              {last && <small>{rowTime(i18n.language, last.createdAt)}</small>}
              {d.unread > 0 && <span className="vd-roster__count">{badgeCount(d.unread)}</span>}
            </span>
          </Link>
        );
      })}
      {shown.length < rows.length && (
        <Button variant="ghost" size="sm" onClick={() => setAll(true)}>
          {t("home.seeAll")}
        </Button>
      )}
    </section>
  );
}

/** How many faces the team's row shows before its count says the rest. */
const TEAM_FACES = 4;

/** "Seu time": the agents' first faces and how many they are; Equipe opens on a press. */
function TeamRow({ agents }: { agents: { id: string; name: string }[] }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  if (agents.length === 0) return null;
  return (
    <section aria-label={t("places.yourTeam")}>
      <h2 className="vd-roster__title">{t("places.yourTeam")}</h2>
      <Link to="/org/$orgId/team" params={{ orgId: org.id }} className="vd-roster__row vd-roster__row--team">
        <span className="vd-roster__faces" aria-hidden="true">
          {agents.slice(0, TEAM_FACES).map((a) => (
            <AgentAvatar key={a.id} agentId={a.id} name={shownName(a.name)} size="sm" />
          ))}
        </span>
        <span className="vd-roster__text">
          <b>
            {agents
              .slice(0, 3)
              .map((a) => shownName(a.name))
              .join(", ")}
          </b>
          <small>{t("sidebarAgents.count", { count: agents.length })}</small>
        </span>
      </Link>
    </section>
  );
}
