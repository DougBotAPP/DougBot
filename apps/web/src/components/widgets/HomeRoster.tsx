import { useChannels, usePortalOverview } from "@dougbot/client";
import { channelTitle } from "@dougbot/client/lib/channel-name";
import { previewBody } from "@dougbot/client/lib/message-body";
import { clientRoomOf } from "@dougbot/client/lib/portal";
import { isRightHand } from "@dougbot/client/lib/right-hand";
import { shownName } from "@dougbot/client/lib/shown-name";
import { badgeCount, looksUnread } from "@dougbot/client/lib/unread";
import { Link } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { AgentAvatar } from "@/components/AgentAvatar";
import { AgentDoingLine } from "@/components/AgentDoingLine";
import { useNavDrawer } from "@/components/NavDrawer";
import { useOrg } from "@/components/org-context";
import { ClientFaces } from "@/components/Sidebar";
import { usePortalOn } from "@/components/SidebarSetup";
import { useDirectory } from "@/hooks/useDirectory";
import { useAgentPresence } from "@/hooks/usePresence";

/** How many clients the home lists (the rest are in the sidebar). */
const CLIENTS = 6;

/**
 * Conversas at a narrow width (docs/adr/doug-0055-redesign-vidro.md, phone.html's list): under the widgets, Fixado (the
 * Doug) and Clientes (the groups with something said, latest first), each with who spoke last and what they said. On a
 * wide window the sidebar holds them, so this shows nothing there.
 */
export function HomeRoster() {
  const { t, i18n } = useTranslation();
  const { org, me } = useOrg();
  const drawer = useNavDrawer();
  const dir = useDirectory(org.id);
  const channels = useChannels(org.id).data ?? [];
  const doug = dir.agents.find((a) => isRightHand(a));
  // Lime only while it works (the mock's "··· Montando o relatório semanal"); otherwise its role, muted.
  const working = useAgentPresence(doug?.id)?.work?.state === "working";
  // Clientes holds the clients' rooms (a group matched to one of this workspace's portal clients, `clientRoomOf`); the
  // other groups (#general, a team's HQs) are Grupos, as the sidebar's.
  const portalOn = usePortalOn();
  const portalClients = usePortalOverview(org.id, portalOn && Boolean(drawer?.compact)).data?.clients;
  if (!drawer?.compact) return null;
  const recent = channels
    .filter((c) => c.isMember && c.lastMessage)
    .sort((a, b) => (b.lastMessage?.createdAt ?? "").localeCompare(a.lastMessage?.createdAt ?? ""));
  const isClientRoom = (c: (typeof recent)[number]) => Boolean(portalClients && clientRoomOf(c, portalClients));
  // While the clients load, one list under a quiet bar (the sidebar's `pending`): the title never flips.
  const clientsKnown = !portalOn || portalClients !== undefined;
  const clients = clientsKnown ? recent.filter(isClientRoom).slice(0, CLIENTS) : recent.slice(0, CLIENTS);
  const groups = clientsKnown ? recent.filter((c) => !isClientRoom(c)).slice(0, CLIENTS) : [];
  const time = (iso: string) =>
    new Intl.DateTimeFormat(i18n.language, { hour: "2-digit", minute: "2-digit" }).format(new Date(iso));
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
                if (!last) return null;
                const body = previewBody(t, last.preview, last.meta ?? null, last.mediaKind);
                const unread = looksUnread(c) ? (c.unreadCount ?? 0) : 0;
                return (
                  <Link
                    key={c.id}
                    to="/org/$orgId/c/$channelId"
                    params={{ orgId: org.id, channelId: c.id }}
                    className="vd-roster__row"
                  >
                    <ClientFaces last={last} rightHandId={doug?.id ?? null} />
                    <span className="vd-roster__text">
                      <b>{channelTitle(c)}</b>
                      <small>
                        {last.authorType === "person" && last.authorId === me.user.id
                          ? `${t("shell.you")}: ${body}`
                          : last.authorName
                            ? `${shownName(last.authorName)}: ${body}`
                            : body}
                      </small>
                    </span>
                    <span className="vd-roster__end">
                      <small>{time(last.createdAt)}</small>
                      {unread > 0 && <span className="vd-roster__count">{badgeCount(unread)}</span>}
                    </span>
                  </Link>
                );
              })}
            </section>
          ),
      )}
    </div>
  );
}
