/*
 * The lab's shape for the workspace (docs/adr/doug-0045-simple-mode.md, addendum 2026-11-26): on the left one list of
 * conversations (the workspace and its switcher, a search with a filter and "+", Todas and Não lidas, the Doug as a
 * pinned tile, then the groups and the people, agents and humans alike, each with its time and last line); on the right
 * a slim rail of pages, the person's face at its foot. Every person gets it by default; Modo Dev keeps the full sidebar
 * (`Sidebar.tsx`). Nothing here reads or changes anything new: it draws the lists the app already loads.
 */
import type { Agent, Channel, DirectMessage, Member } from "@dougbot/client";
import {
  useChannels,
  useDms,
  useNotificationCount,
  usePrefetchMessages,
  usePrefetchRecent,
  useVideoReviews,
  useWhatsApp,
} from "@dougbot/client";
import { canTalk, hiddenAgentIds } from "@dougbot/client/lib/audience";
import { channelTitle } from "@dougbot/client/lib/channel-name";
import { formatTime } from "@dougbot/client/lib/format";
import { previewBody } from "@dougbot/client/lib/message-body";
import { can, makesAgents } from "@dougbot/client/lib/permissions";
import { isRightHand } from "@dougbot/client/lib/right-hand";
import { badgeCount, looksUnread } from "@dougbot/client/lib/unread";
import {
  Avatar,
  Button,
  CountBadge,
  cx,
  Icon,
  type IconName,
  Menu,
  MenuItem,
  MenuRadioGroup,
  MenuSeparator,
} from "@dougbot/ui";
import { Link, useNavigate } from "@tanstack/react-router";
import { type ReactNode, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useDirectory } from "@/hooks/useDirectory";
import { useAgentPresence, usePersonPresence } from "@/hooks/usePresence";
import { useUnreadTitle } from "@/hooks/useUnreadTitle";
import { markOpen } from "@/lib/perf";
import { AgentAvatar } from "../AgentAvatar";
import { openPalette } from "../CommandMenu";
import { COMPACT_QUERY, useMediaQuery, useNavDrawer } from "../NavDrawer";
import { NewChannelDialog } from "../NewChannelDialog";
import { useNewAgent } from "../new-agent/NewAgentDialog";
import { useOrg } from "../org-context";
import { ChannelPhoto, OrgMark } from "../ProfilePhoto";
import { AccountMenu, MenuWorkspaces } from "../Sidebar";
import { useHiddenTools, useMediaOn, usePortalOn } from "../SidebarSetup";
import { useSidebarCollapsed } from "../shell-events";
import { useReviewWords } from "../video-review/words";

/** What the list shows: everything, or one kind. */
type Kind = "all" | "agents" | "people" | "groups";
const KINDS: readonly Kind[] = ["all", "agents", "people", "groups"];
type Order = "recent" | "name";

/** One conversation of the list: an agent, a person or a group, with where it opens and what it last said. */
interface Row {
  key: string;
  kind: "agent" | "person" | "group";
  name: string;
  at: string | null;
  line: string | null;
  unread: number;
  /** Mentions of me (a group's): the red count. A DM's unread messages are all for me. */
  calls: boolean;
  channelId: string | null;
  agent?: Agent;
  member?: Member;
  channel?: Channel;
}

/** "14:32" today, "26 nov" before. */
function when(language: string, iso: string) {
  const d = new Date(iso);
  const today = new Date();
  if (d.toDateString() === today.toDateString()) return formatTime(language, iso);
  return d.toLocaleDateString(language, { day: "numeric", month: "short" }).replace(".", "");
}

const sortRows = (rows: Row[], order: Order) =>
  [...rows].sort((a, b) =>
    order === "name"
      ? a.name.localeCompare(b.name)
      : (b.at ?? "").localeCompare(a.at ?? "") || a.name.localeCompare(b.name),
  );

/** The conversations, left of the page: the lab's sidebar. */
export function LabSidebar() {
  const { t, i18n } = useTranslation();
  const { org, me } = useOrg();
  const orgId = org.id;
  const navigate = useNavigate();
  const dir = useDirectory(orgId);
  const dms = useDms(orgId).data ?? [];
  const channels = useChannels(orgId).data ?? [];
  const prefetch = usePrefetchMessages(orgId);
  usePrefetchRecent(orgId);
  const hidden = useMemo(() => hiddenAgentIds(org, dir.agents), [org, dir.agents]);
  useUnreadTitle(orgId, hidden);
  const drawer = useNavDrawer();
  const compact = useMediaQuery(COMPACT_QUERY);
  const [collapsed, toggleCollapsed] = useSidebarCollapsed();
  const [query, setQuery] = useState("");
  const [kind, setKind] = useState<Kind>("all");
  const [unreadOnly, setUnreadOnly] = useState(false);
  const [order, setOrder] = useState<Order>("recent");
  const [creatingChannel, setCreatingChannel] = useState(false);
  const newAgent = useNewAgent();

  const dmOf = new Map(dms.map((d) => [d.with.id, d]));
  const dmChannels = new Set(dms.map((d) => d.channelId));
  const rightHand = dir.agents.find((a) => isRightHand(a) && a.canTalk !== false);
  const dmLine = (d: DirectMessage | undefined) =>
    d?.lastMessage ? previewBody(t, d.lastMessage.body, d.lastMessage.meta ?? null, d.lastMessage.mediaKind) : null;

  const agentRows: Row[] = dir.agents
    .filter((a) => a !== rightHand && canTalk(a) && !hidden.has(a.id))
    .map((a) => {
      const d = dmOf.get(a.id);
      return {
        key: `a:${a.id}`,
        kind: "agent",
        name: a.name,
        at: d?.lastMessage?.createdAt ?? null,
        line: dmLine(d) ?? a.role ?? null,
        unread: d?.unread ?? 0,
        calls: true,
        channelId: d?.channelId ?? null,
        agent: a,
      };
    });
  const personRows: Row[] = dms.flatMap((d) => {
    const member = d.with.type === "person" ? dir.memberById.get(d.with.id) : undefined;
    if (!member || member.userId === me.user.id) return [];
    return [
      {
        key: `p:${member.userId}`,
        kind: "person" as const,
        name: member.name,
        at: d.lastMessage?.createdAt ?? d.openedAt ?? null,
        line: dmLine(d),
        unread: d.unread,
        calls: true,
        channelId: d.channelId,
        member,
      },
    ];
  });
  const groupRows: Row[] = channels
    .filter((c) => c.isMember && !dmChannels.has(c.id))
    .map((c) => ({
      key: `c:${c.id}`,
      kind: "group",
      name: channelTitle(c),
      at: c.lastMessage?.createdAt ?? null,
      line: c.lastMessage
        ? [
            c.lastMessage.authorName,
            previewBody(t, c.lastMessage.preview, c.lastMessage.meta ?? null, c.lastMessage.mediaKind),
          ]
            .filter(Boolean)
            .join(": ")
        : c.topic || null,
      unread: looksUnread(c) ? (c.unreadCount ?? 0) : 0,
      calls: (c.mentionCount ?? 0) > 0,
      channelId: c.id,
      channel: c,
    }));

  const q = query.trim().toLocaleLowerCase(i18n.language);
  const keep = (r: Row) => (!q || r.name.toLocaleLowerCase(i18n.language).includes(q)) && (!unreadOnly || r.unread > 0);
  const groups = kind === "all" || kind === "groups" ? sortRows(groupRows.filter(keep), order) : [];
  const people = sortRows(
    [...(kind === "people" ? [] : agentRows), ...(kind === "agents" ? [] : personRows)].filter(keep),
    order,
  );
  const shown = kind === "groups" ? [] : people;
  const rightHandDm = rightHand ? dmOf.get(rightHand.id) : undefined;
  const dougShown =
    rightHand &&
    (kind === "all" || kind === "agents") &&
    (!q || rightHand.name.toLocaleLowerCase(i18n.language).includes(q)) &&
    (!unreadOnly || (rightHandDm?.unread ?? 0) > 0);

  if (!compact && collapsed) return null;

  const createItems = [
    <MenuItem key="message" icon="message" onSelect={openPalette}>
      {t("shell.sidebarMenu.newMessage")}
    </MenuItem>,
    ...(can(org, "create_channels")
      ? [
          <MenuItem key="group" icon="channel" onSelect={() => setCreatingChannel(true)}>
            {t("lab.newGroup")}
          </MenuItem>,
        ]
      : []),
    ...(makesAgents(org)
      ? [
          <MenuItem
            key="agent"
            icon="agent"
            onSelect={() =>
              newAgent ? newAgent.open() : void navigate({ to: "/org/$orgId/agents/new", params: { orgId } })
            }
          >
            {t("shell.createAgent")}
          </MenuItem>,
        ]
      : []),
  ];
  const nothing = !dougShown && groups.length === 0 && shown.length === 0;

  return (
    <nav className="sidebar lab-side" aria-label={t("shell.nav")} {...drawer?.navProps}>
      <div className="lab-side__top">
        <Menu
          align="start"
          className="profile-menu"
          trigger={
            <button type="button" className="lab-side__org" aria-label={t("shell.workspaceMenuOf", { name: org.name })}>
              <OrgMark logo={org.logo} name={org.name} size={22} />
              <span className="lab-side__org-name">{org.name}</span>
              <Icon name="chevronDown" size={16} />
            </button>
          }
        >
          <MenuWorkspaces />
        </Menu>
        <Button
          variant="ghost"
          iconOnly
          icon="sidebar"
          data-sidebar-toggle=""
          aria-label={compact ? t("shell.closeNav") : t("shell.collapseNav")}
          title={compact ? t("shell.closeNav") : t("shell.collapseNav")}
          onClick={compact ? () => drawer?.close({ restoreFocus: true }) : toggleCollapsed}
        />
      </div>

      <div className="lab-side__find">
        <label className="lab-side__search">
          <Icon name="search" size={16} />
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t("lab.search")}
            aria-label={t("lab.search")}
          />
          <Menu
            align="end"
            label={t("lab.filter")}
            trigger={
              <button
                type="button"
                className="lab-side__filter"
                aria-label={t("lab.filter")}
                title={t("lab.filter")}
                data-on={kind !== "all" || undefined}
              >
                <Icon name="filter" size={16} />
              </button>
            }
          >
            <MenuRadioGroup
              label={t("lab.filter")}
              value={kind}
              onValueChange={(v) => setKind(v as Kind)}
              options={KINDS.map((value) => ({ value, label: t(`lab.kinds.${value}`) }))}
            />
          </Menu>
        </label>
        <Menu
          align="end"
          label={t("lab.new")}
          trigger={
            <button type="button" className="lab-side__new" aria-label={t("lab.new")} title={t("lab.new")}>
              <Icon name="plus" size={18} />
            </button>
          }
        >
          {createItems}
        </Menu>
      </div>

      <div className="lab-side__tabs">
        <div role="tablist" aria-label={t("lab.show")} className="lab-side__tablist">
          <button type="button" role="tab" aria-selected={!unreadOnly} onClick={() => setUnreadOnly(false)}>
            {t("lab.all")}
          </button>
          <button type="button" role="tab" aria-selected={unreadOnly} onClick={() => setUnreadOnly(true)}>
            {t("lab.unread")}
          </button>
        </div>
        <Menu
          align="end"
          label={t("lab.order")}
          trigger={
            <Button
              variant="ghost"
              size="sm"
              iconOnly
              icon="settings"
              aria-label={t("lab.order")}
              title={t("lab.order")}
            />
          }
        >
          <MenuRadioGroup
            label={t("lab.order")}
            value={order}
            onValueChange={(v) => setOrder(v as Order)}
            options={[
              { value: "recent", label: t("lab.orders.recent") },
              { value: "name", label: t("lab.orders.name") },
            ]}
          />
          <MenuSeparator />
          <MenuItem icon="agent" onSelect={() => void navigate({ to: "/org/$orgId/team", params: { orgId } })}>
            {t("shell.team")}
          </MenuItem>
        </Menu>
      </div>

      <div className="lab-side__scroll">
        {dougShown && rightHand && (
          <DougTile
            agent={rightHand}
            unread={rightHandDm?.unread ?? 0}
            onPrefetch={() => rightHandDm && prefetch(rightHandDm.channelId)}
          />
        )}
        {groups.length > 0 && (
          <section className="lab-side__section" aria-label={t("shell.channels")}>
            <h2 className="lab-side__heading">{t("shell.channels")}</h2>
            {groups.map((r) => (
              <ConversationRow key={r.key} row={r} onPrefetch={prefetch} />
            ))}
          </section>
        )}
        {shown.length > 0 && (
          <section className="lab-side__section" aria-label={t("lab.people")}>
            <h2 className="lab-side__heading">{t("lab.people")}</h2>
            {shown.map((r) => (
              <ConversationRow key={r.key} row={r} onPrefetch={prefetch} />
            ))}
          </section>
        )}
        {nothing && <p className="lab-side__empty">{unreadOnly && !q ? t("lab.noUnread") : t("lab.noMatch")}</p>}
      </div>

      {compact && <PageRail inline />}
      <NewChannelDialog open={creatingChannel} onOpenChange={setCreatingChannel} category={null} />
    </nav>
  );
}

/** The Doug, pinned on top as a tile (the right hand, ADR 0137). */
function DougTile({ agent: a, unread, onPrefetch }: { agent: Agent; unread: number; onPrefetch: () => void }) {
  const { org } = useOrg();
  const presence = useAgentPresence(a.id);
  return (
    <Link
      to="/org/$orgId/dm/agent/$agentId"
      params={{ orgId: org.id, agentId: a.id }}
      className="lab-side__doug"
      data-unread={unread > 0}
      onMouseEnter={onPrefetch}
      onFocus={onPrefetch}
    >
      <span className="lab-side__doug-face">
        <AgentAvatar agentId={a.id} name={a.name} size="lg" presence={presence?.presence ?? null} />
        {unread > 0 && <CountBadge className="lab-side__doug-count">{badgeCount(unread)}</CountBadge>}
      </span>
      <span className="lab-side__doug-name">{a.name}</span>
    </Link>
  );
}

function ConversationRow({ row: r, onPrefetch }: { row: Row; onPrefetch: (channelId: string) => void }) {
  const { t, i18n } = useTranslation();
  const { org } = useOrg();
  const agentShown = useAgentPresence(r.agent?.id ?? null);
  const personShown = usePersonPresence(r.member?.userId ?? null);
  const presence = r.agent ? agentShown?.presence : r.member ? personShown?.presence : undefined;
  const line = r.line ?? (presence ? t(`presence.${presence}`) : null);
  const face: ReactNode = r.agent ? (
    <AgentAvatar agentId={r.agent.id} name={r.name} size="md" presence={agentShown?.presence ?? null} />
  ) : r.member ? (
    <Avatar name={r.name} size="md" imageUrl={r.member.image} presence={presence ?? null} />
  ) : r.channel?.icon ? (
    <ChannelPhoto icon={r.channel.icon} size={36} className="lab-side__group-face" />
  ) : (
    <span className="lab-side__group-face lab-side__group-face--mark" aria-hidden="true">
      <Icon name="channel" size={18} />
    </span>
  );
  const common = {
    className: "lab-side__row",
    "data-unread": r.unread > 0,
    onMouseEnter: () => r.channelId && onPrefetch(r.channelId),
    onFocus: () => r.channelId && onPrefetch(r.channelId),
    onClick: () => r.channelId && markOpen(r.channelId),
  };
  const body = (
    <>
      {face}
      <span className="lab-side__row-text">
        <span className="lab-side__row-top">
          <span className="lab-side__row-name">{r.name}</span>
          {r.at && <time className="lab-side__row-time">{when(i18n.language, r.at)}</time>}
        </span>
        <span className="lab-side__row-bottom">
          {line && <span className="lab-side__row-line">{line}</span>}
          {r.unread > 0 && (
            <CountBadge className={cx("lab-side__row-count", !r.calls && "lab-side__row-count--quiet")}>
              {badgeCount(r.unread)}
            </CountBadge>
          )}
        </span>
      </span>
    </>
  );
  if (r.agent)
    return (
      <Link {...common} to="/org/$orgId/dm/agent/$agentId" params={{ orgId: org.id, agentId: r.agent.id }}>
        {body}
      </Link>
    );
  if (r.member)
    return (
      <Link {...common} to="/org/$orgId/dm/person/$userId" params={{ orgId: org.id, userId: r.member.userId }}>
        {body}
      </Link>
    );
  return (
    <Link {...common} to="/org/$orgId/c/$channelId" params={{ orgId: org.id, channelId: r.channelId ?? "" }}>
      {body}
    </Link>
  );
}

/** A page of the rail: where it opens, its icon, its name, and how many wait in it. */
interface RailPage {
  id: string;
  to: string;
  search?: Record<string, string>;
  icon: IconName;
  label: string;
  count?: number;
}

/**
 * The slim rail of pages, right of the page (the lab's PageRail), or a row at the foot of the phone's drawer
 * (`inline`). In sight: Início, Revisão and Portal where the workspace has them, Tarefas, Arquivos, Time, Rotinas,
 * Memória and Uso; the rest in "…". Below: notifications, the other workspaces, Apps, Ajuda and the person's face.
 */
export function PageRail({ inline = false }: { inline?: boolean }) {
  const { t } = useTranslation();
  const { org, me } = useOrg();
  const orgId = org.id;
  const navigate = useNavigate();
  const compact = useMediaQuery(COMPACT_QUERY);
  const [collapsed, toggleCollapsed] = useSidebarCollapsed();
  const hiddenTools = useHiddenTools();
  const shown = (id: string) => !hiddenTools.includes(id);
  const portalOn = usePortalOn();
  const mediaOn = useMediaOn();
  const reviews = useVideoReviews(orgId);
  const reviewWords = useReviewWords();
  const whatsapp = useWhatsApp(orgId).data;
  const whatsappShown = !!whatsapp?.on && shown("whatsapp") && (whatsapp.manage || whatsapp.accounts.length > 0);
  const unread = useNotificationCount(orgId).data?.unread ?? 0;
  if (!inline && compact) return null;

  const pages: RailPage[] = [
    { id: "home", to: "/org/$orgId/home", icon: "home", label: t("shell.home") },
    ...(reviews.isSuccess && shown("review")
      ? [
          {
            id: "review",
            to: "/org/$orgId/review",
            icon: "video" as const,
            label: reviewWords.title,
            count: (reviews.data ?? []).filter((r) => r.status === "in_review").length,
          },
        ]
      : []),
    ...(portalOn && shown("portal")
      ? [{ id: "portal", to: "/org/$orgId/portal", icon: "approve" as const, label: t("shell.portal") }]
      : []),
    ...(shown("issues")
      ? [{ id: "issues", to: "/org/$orgId/issues", icon: "issues" as const, label: t("shell.issues") }]
      : []),
    ...(shown("drive")
      ? [{ id: "drive", to: "/org/$orgId/drive", icon: "drive" as const, label: t("shell.drive") }]
      : []),
    ...(shown("team") ? [{ id: "team", to: "/org/$orgId/team", icon: "agent" as const, label: t("shell.team") }] : []),
    ...(shown("routines")
      ? [{ id: "routines", to: "/org/$orgId/routines", icon: "routines" as const, label: t("shell.routines") }]
      : []),
    { id: "memory", to: "/org/$orgId/memory", icon: "book", label: t("lab.memory") },
    { id: "usage", to: "/org/$orgId/settings/usage", icon: "chart", label: t("lab.usage") },
  ];
  const more: RailPage[] = [
    ...(shown("calendar")
      ? [{ id: "calendar", to: "/org/$orgId/calendar", icon: "calendar" as const, label: t("shell.calendar") }]
      : []),
    ...(whatsappShown
      ? [{ id: "whatsapp", to: "/org/$orgId/whatsapp", icon: "phone" as const, label: "WhatsApp" }]
      : []),
    ...(shown("dashboards")
      ? [{ id: "dashboards", to: "/org/$orgId/dashboards", icon: "chart" as const, label: t("shell.dashboards") }]
      : []),
    ...(mediaOn && shown("media")
      ? [{ id: "media", to: "/org/$orgId/media", icon: "image" as const, label: t("shell.media") }]
      : []),
  ];
  const others = me.organizations.length - 1;
  const go = (to: string) => void navigate({ to, params: { orgId } });

  return (
    <nav className={cx("lab-rail", inline && "lab-rail--inline")} aria-label={t("lab.pages")}>
      <div className="lab-rail__group">
        {!inline && collapsed && (
          <button
            type="button"
            className="lab-rail__button"
            data-sidebar-toggle=""
            aria-label={t("shell.expandNav")}
            title={t("shell.expandNav")}
            onClick={toggleCollapsed}
          >
            <Icon name="message" />
          </button>
        )}
        {pages.map((p) => (
          <Link
            key={p.id}
            to={p.to}
            params={{ orgId }}
            className="lab-rail__button"
            aria-label={p.count ? `${p.label} · ${p.count}` : p.label}
            title={p.label}
          >
            <Icon name={p.icon} />
            {p.count ? <span className="lab-rail__dot" aria-hidden="true" /> : null}
          </Link>
        ))}
        {more.length > 0 && (
          <Menu
            side={inline ? "top" : "left"}
            align={inline ? "end" : "start"}
            label={t("shell.more")}
            trigger={
              <button type="button" className="lab-rail__button" aria-label={t("shell.more")} title={t("shell.more")}>
                <Icon name="more" />
              </button>
            }
          >
            {more.map((p) => (
              <MenuItem key={p.id} icon={p.icon} onSelect={() => go(p.to)}>
                {p.label}
              </MenuItem>
            ))}
          </Menu>
        )}
      </div>
      <div className="lab-rail__group lab-rail__end">
        <Link
          to="/org/$orgId/notifications"
          params={{ orgId }}
          className="lab-rail__button"
          aria-label={unread > 0 ? t("shell.unreadNotifications", { count: unread }) : t("shell.notifications")}
          title={t("shell.notifications")}
        >
          <Icon name="bell" />
          {unread > 0 && <CountBadge className="lab-rail__count">{badgeCount(unread)}</CountBadge>}
        </Link>
        {others > 0 && (
          <Menu
            side={inline ? "top" : "left"}
            align="end"
            className="profile-menu"
            trigger={
              <button
                type="button"
                className="lab-rail__button lab-rail__others"
                aria-label={t("shell.yourWorkspaces")}
                title={t("shell.yourWorkspaces")}
              >
                +{others}
              </button>
            }
          >
            <MenuWorkspaces />
          </Menu>
        )}
        <Link
          to="/org/$orgId/settings/$section"
          params={{ orgId, section: "connectors" }}
          className="lab-rail__button"
          aria-label={t("lab.apps")}
          title={t("lab.apps")}
        >
          <Icon name="plug" />
        </Link>
        <Link
          to="/org/$orgId/settings/$section"
          params={{ orgId, section: "support" }}
          className="lab-rail__button"
          aria-label={t("lab.help")}
          title={t("lab.help")}
        >
          <Icon name="question" />
        </Link>
        <AccountMenu face />
      </div>
    </nav>
  );
}
