/*
 * The lab's shape for the workspace (docs/adr/doug-0045-simple-mode.md, addendum 2026-11-26): on the left one list of
 * conversations (the workspace and its switcher, a search with a filter and "+", Todas and Não lidas, the Doug alone and
 * large on top, then what is unread, the pinned, the person's categories, Pessoas (agents and humans alike) and Grupos,
 * each row a face, a name, a time and a last line, as the lab's own list); on the right
 * a slim rail of pages, the person's face at its foot. Every person gets it by default; Modo Dev keeps the full sidebar
 * (`Sidebar.tsx`). Nothing here reads or changes anything new: it draws the lists the app already loads.
 */

import type { Agent, Channel, DirectMessage, Member, SidebarFolder } from "@dougbot/client";
import {
  RECENT_PREFETCH,
  useAllAgents,
  useChannels,
  useDms,
  useNotificationCount,
  usePrefetchMessages,
  usePrefetchRecent,
  useSidebarView,
  useVideoReviews,
  useWhatsApp,
} from "@dougbot/client";
import { canTalk, hiddenAgentIds } from "@dougbot/client/lib/audience";
import { channelTitle } from "@dougbot/client/lib/channel-name";
import { formatTime } from "@dougbot/client/lib/format";
import { GROUP_MARK } from "@dougbot/client/lib/group-faces";
import {
  addFolder,
  type ConversationKey,
  chatList,
  deleteFolder,
  FOLDER_NAME_MAX,
  folderOf,
  type Listed,
  moveToFolder,
  renameFolder,
  setFolderItems,
} from "@dougbot/client/lib/lab-list";
import { previewBody } from "@dougbot/client/lib/message-body";
import { can, makesAgents } from "@dougbot/client/lib/permissions";
import { railSplit } from "@dougbot/client/lib/rail-pages";
import { isRightHand } from "@dougbot/client/lib/right-hand";
import { badgeCount, looksUnread } from "@dougbot/client/lib/unread";
import { whatsappShown, whatsappWaiting } from "@dougbot/client/lib/whatsapp-shown";
import {
  Avatar,
  Button,
  Checkbox,
  CountBadge,
  cx,
  Dialog,
  DialogBody,
  DialogFooter,
  DougMark,
  Field,
  Icon,
  type IconName,
  Input,
  Menu,
  MenuItem,
  MenuRadioGroup,
  MenuSeparator,
  MenuSub,
  Skeleton,
  useAfterSkeleton,
} from "@dougbot/ui";
import { Link, useNavigate, useRouter } from "@tanstack/react-router";
import {
  type CSSProperties,
  type KeyboardEvent,
  lazy,
  memo,
  type ReactNode,
  type RefObject,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { useDecisionsCount } from "@/hooks/useDecisionsCount";
import { useDirectory } from "@/hooks/useDirectory";
import { useAgentPresence, usePersonPresence } from "@/hooks/usePresence";
import { useSidebarPins } from "@/hooks/useSidebarPins";
import { useUnreadTitle } from "@/hooks/useUnreadTitle";
import { useAfterBoot } from "@/lib/after-boot";
import { inDesktopApp } from "@/lib/desktop-env";
import { markOpen } from "@/lib/perf";
import { AgentAvatar } from "../AgentAvatar";
import { useLocalAppsWords } from "../local-apps/words";
import { useMarketplaceWords } from "../marketplace/words";
import { COMPACT_QUERY, useMediaQuery, useNavDrawer } from "../NavDrawer";
import { useNewAgent } from "../new-agent/NewAgentDialog";

const LazyNewChannelDialog = lazy(() => import("../NewChannelDialog").then((m) => ({ default: m.NewChannelDialog })));

import { AccountMenu, MenuWorkspaces } from "../AccountMenu";
import { useOrg } from "../org-context";
import { ChannelPhoto } from "../ProfilePhoto";
import { openPalette, useSidebarCollapsed } from "../shell-events";
import { useHiddenTools, useLocalAppsOn, useMediaOn, usePortalOn } from "../sidebar-setup-hooks";
import { useReviewWords } from "../video-review/words";
import { WhatsAppMark } from "../whatsapp/WhatsAppMark";
import { ConversationsGhost, ConversationsLoading, GHOST_NAMES } from "./ConversationsGhost";
import { useSlidingIndicator, useSpecularPointer } from "./lab-motion";
import { RailSetupDialog } from "./RailSetup";
import { RailUsage } from "./RailUsage";
import { RailWallet } from "./RailWallet";

/** What the list shows: everything, or one kind. */
type Kind = "all" | "agents" | "people" | "groups";
const KINDS: readonly Kind[] = ["all", "agents", "people", "groups"];

/** One conversation of the list: an agent, a person or a group, with where it opens and what it last said. */
interface Row extends Listed {
  kind: "agent" | "person" | "group";
  line: string | null;
  unread: number;
  /** Mentions of me (a group's): the red count. A DM's unread messages are all for me. */
  calls: boolean;
  channelId: string | null;
  agent?: Agent;
  member?: Member;
  channel?: Channel;
  /** The Doug (the right hand, ADR 0137): alone and large on top of the list. */
  doug?: boolean;
}

/** Which pins list holds a row (`SidebarView.pins`). */
const PIN_KIND = { agent: "agents", person: "people", group: "channels" } as const;
const idOfKey = (key: string) => key.slice(2);

/** "14:32" today, "26 nov" before. */
function when(language: string, iso: string) {
  const d = new Date(iso);
  const today = new Date();
  if (d.toDateString() === today.toDateString()) return formatTime(language, iso);
  return d.toLocaleDateString(language, { day: "numeric", month: "short" }).replace(".", "");
}

/** What a category dialog is for: a new one (with a conversation to put in it), or renaming one. */
type FolderDialog = { mode: "new"; key?: ConversationKey } | { mode: "rename"; folder: SidebarFolder };

export { ConversationsGhost, ConversationsLoading };

/** The conversations, left of the page: the lab's sidebar. */
export function LabSidebar() {
  const { t, i18n } = useTranslation();
  const { org, me } = useOrg();
  const orgId = org.id;
  const navigate = useNavigate();
  const router = useRouter();
  const warmedDesktopForRef = useRef<string | null>(null);
  const dir = useDirectory(orgId);
  const dmsQuery = useDms(orgId);
  const channelsQuery = useChannels(orgId);
  const dms = dmsQuery.data ?? [];
  const channels = channelsQuery.data ?? [];
  // The list's first load: its shapes stand in its place (never "nothing here" before anything came), and the rows
  // fade up over them when they arrive.
  const listLoading =
    useAllAgents(orgId).data === undefined || dmsQuery.data === undefined || channelsQuery.data === undefined;
  const listArrived = useAfterSkeleton(listLoading);
  const prefetch = usePrefetchMessages(orgId);
  const booted = useAfterBoot();
  usePrefetchRecent(orgId, inDesktopApp() ? 14 : RECENT_PREFETCH, { enabled: booted || inDesktopApp() });
  const hidden = useMemo(() => hiddenAgentIds(org, dir.agents), [org, dir.agents]);
  useUnreadTitle(orgId, hidden);
  const drawer = useNavDrawer();
  const compact = useMediaQuery(COMPACT_QUERY);
  const [collapsed, toggleCollapsed] = useSidebarCollapsed();
  useSpecularPointer(!compact);
  const [query, setQuery] = useState("");
  const [kind, setKind] = useState<Kind>("all");
  // The tab over the list: Todas, Não lidas, or one of the person's categories (its id).
  const [tab, setTab] = useState<string>("all");
  const [creatingChannel, setCreatingChannel] = useState(false);
  const [folderDialog, setFolderDialog] = useState<FolderDialog | null>(null);
  const newAgent = useNewAgent();
  const { view, setView, pins, toggle } = useSidebarPins();
  const folders = view.folders ?? [];
  const setFolders = (change: (now: SidebarFolder[]) => SidebarFolder[]) =>
    setView((now) => ({ ...now, folders: change(now.folders ?? []) }));
  // A category's tab whose category went (deleted here or on another device) falls back to Todas.
  const openFolder = tab === "all" || tab === "unread" ? null : (folders.find((f) => f.id === tab) ?? null);
  const unreadOnly = tab === "unread";
  const folderNames = folders.map((f) => f.name).join("\n");
  // Past the width the tabs scroll sideways: a soft fade on the side that has more, so no tab ends cut hard.
  const tabsRef = useRef<HTMLDivElement>(null);
  const [tabsMore, setTabsMore] = useState({ start: false, end: false });
  // biome-ignore lint/correctness/useExhaustiveDependencies: measured again only when the tabs themselves change.
  useEffect(() => {
    const el = tabsRef.current;
    if (!el) return;
    const read = () => {
      const start = el.scrollLeft > 1;
      const end = el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
      setTabsMore((now) => (now.start === start && now.end === end ? now : { start, end }));
    };
    read();
    el.addEventListener("scroll", read, { passive: true });
    const watch = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(read);
    watch?.observe(el);
    return () => {
      el.removeEventListener("scroll", read);
      watch?.disconnect();
    };
  }, [folderNames]);

  const dmOf = new Map(dms.map((d) => [d.with.id, d]));
  const dmChannels = new Set(dms.map((d) => d.channelId));
  const rightHand = dir.agents.find((a) => isRightHand(a) && a.canTalk !== false);
  const dmLine = (d: DirectMessage | undefined) =>
    d?.lastMessage ? previewBody(t, d.lastMessage.body, d.lastMessage.meta ?? null, d.lastMessage.mediaKind) : null;

  const agentRows: Row[] = dir.agents
    .filter((a) => canTalk(a) && !hidden.has(a.id))
    .map((a) => {
      const d = dmOf.get(a.id);
      return {
        key: `a:${a.id}` as const,
        kind: "agent",
        name: a.name,
        at: d?.lastMessage?.createdAt ?? null,
        // Its role goes beside the name as a tag (`ConversationRow`); with nothing said yet, the line is its presence.
        line: dmLine(d),
        unread: d?.unread ?? 0,
        calls: true,
        channelId: d?.channelId ?? null,
        agent: a,
        doug: a === rightHand,
      };
    });
  const personRows: Row[] = dms.flatMap((d) => {
    const member = d.with.type === "person" ? dir.memberById.get(d.with.id) : undefined;
    if (!member || member.userId === me.user.id) return [];
    return [
      {
        key: `p:${member.userId}` as const,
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
  const firstAgentId = agentRows[0]?.agent?.id;
  const firstPersonId = personRows[0]?.member?.userId;
  useEffect(() => {
    if (!inDesktopApp() || (!firstAgentId && !firstPersonId) || warmedDesktopForRef.current === orgId) return;
    warmedDesktopForRef.current = orgId;
    let alive = true;
    let stop: (() => void) | undefined;
    void import("@/lib/desktop").then((m) => {
      if (!alive) return;
      stop = m.scheduleWarmDesktopDmRoutes(router, orgId, firstAgentId, firstPersonId);
    });
    return () => {
      alive = false;
      stop?.();
    };
  }, [orgId, router, firstAgentId, firstPersonId]);
  const groupRows: Row[] = channels
    .filter((c) => c.isMember && !dmChannels.has(c.id))
    .map((c) => ({
      key: `c:${c.id}` as const,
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
  const ofKind = (r: Row) =>
    kind === "all" ||
    (kind === "agents" && r.kind === "agent") ||
    (kind === "people" && r.kind === "person") ||
    (kind === "groups" && r.kind === "group");
  const keep = (r: Row) =>
    ofKind(r) && (!q || r.name.toLocaleLowerCase(i18n.language).includes(q)) && (!unreadOnly || r.unread > 0);
  const everyRow = [...agentRows, ...personRows, ...groupRows];
  const rows = everyRow.filter(keep);
  const unreadCount = everyRow.filter((r) => r.unread > 0).length;
  const tabIndicator = useSlidingIndicator(tabsRef, '[role="tab"][aria-selected="true"]', "x", !compact && !collapsed, [
    tab,
    folderNames,
    unreadCount,
  ]);
  const pinnedKeys = new Set<string>([
    ...pins.agents.map((id) => `a:${id}`),
    ...pins.people.map((id) => `p:${id}`),
    ...pins.channels.map((id) => `c:${id}`),
  ]);
  // One list as WhatsApp's (the owner, 29 November 2026): the Doug alone and large on top of Todas, then the pinned,
  // then everything by its last message, newest first, with no sections. A category is a tab: its rows alone.
  const doug = !unreadOnly && !openFolder ? rows.find((r) => r.doug) : undefined;
  const listed = chatList(
    rows.filter((r) => r !== doug),
    pinnedKeys,
    folders,
    openFolder?.id ?? null,
  );
  const nothing = !doug && listed.length === 0;
  const emptyWords =
    openFolder && !q && kind === "all"
      ? t("lab.folders.empty")
      : unreadOnly && !q
        ? t("lab.noUnread")
        : t("lab.noMatch");

  const rowMenu = (r: Row) => {
    const inFolder = folderOf(folders, r.key);
    const pinned = pinnedKeys.has(r.key);
    return (
      <>
        <MenuItem icon="pin" onSelect={() => toggle(PIN_KIND[r.kind], idOfKey(r.key))}>
          {pinned ? t("sidebarPins.unpin") : t("sidebarPins.pin")}
        </MenuItem>
        <MenuSub icon="folder" label={t("lab.folders.moveTo")}>
          {folders.map((f) => (
            <MenuItem
              key={f.id}
              icon="folder"
              disabled={inFolder?.id === f.id}
              onSelect={() => setFolders((now) => moveToFolder(now, r.key, f.id))}
            >
              {f.name}
            </MenuItem>
          ))}
          {folders.length > 0 && <MenuSeparator />}
          <MenuItem icon="folderPlus" onSelect={() => setFolderDialog({ mode: "new", key: r.key })}>
            {t("lab.folders.new")}
          </MenuItem>
        </MenuSub>
        {inFolder && (
          <MenuItem icon="close" onSelect={() => setFolders((now) => moveToFolder(now, r.key, null))}>
            {t("lab.folders.takeOut", { name: inFolder.name })}
          </MenuItem>
        )}
      </>
    );
  };
  // One stable way to the menu, drawn only when a row's menu opens (with what is true then): the rows stay memoized.
  const menuOf = useRef(rowMenu);
  useLayoutEffect(() => {
    menuOf.current = rowMenu;
  });
  const renderMenu = useCallback((r: Row) => menuOf.current(r), []);
  const rowOf = (r: Row) => (
    <ConversationRow key={r.key} row={r} onPrefetch={prefetch} menu={renderMenu} pinned={pinnedKeys.has(r.key)} />
  );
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

  // Collapsed: the conversations as a column of faces (the owner, 28 November 2026), every one of them, in the list's
  // order with no search, filter or tab: the Doug, the pinned, then the rest by its last message.
  if (!compact && collapsed) {
    return (
      <ConversationsRail
        doug={everyRow.find((r) => r.doug) ?? null}
        rows={chatList(
          everyRow.filter((r) => !r.doug),
          pinnedKeys,
        )}
        loading={listLoading}
        onExpand={toggleCollapsed}
        onPrefetch={prefetch}
        createItems={createItems}
        creating={
          creatingChannel ? (
            <Suspense fallback={null}>
              <LazyNewChannelDialog open onOpenChange={setCreatingChannel} category={null} />
            </Suspense>
          ) : null
        }
      />
    );
  }

  return (
    <nav className="sidebar lab-side" aria-label={t("shell.nav")} {...drawer?.navProps}>
      <div className="lab-side__top">
        <Menu
          align="start"
          className="profile-menu"
          trigger={
            <button type="button" className="lab-side__org" aria-label={t("shell.workspaceMenuOf", { name: org.name })}>
              <DougMark size={24} className="lab-side__org-mark" />
              <span className="lab-side__org-name">{org.name}</span>
              <Icon name="chevronsUpDown" size={16} />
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
        <div
          ref={tabsRef}
          role="tablist"
          aria-label={t("lab.show")}
          className="lab-side__tablist"
          data-more-start={tabsMore.start || undefined}
          data-more-end={tabsMore.end || undefined}
          data-has-indicator={tabIndicator.active || undefined}
        >
          <span
            aria-hidden="true"
            className="lab-side__tab-indicator"
            data-active={tabIndicator.active || undefined}
            data-glide={tabIndicator.glide || undefined}
            style={
              tabIndicator.active
                ? ({
                    "--tab-x": `${tabIndicator.pos}px`,
                    "--tab-w": `${tabIndicator.size}px`,
                  } as CSSProperties)
                : undefined
            }
          />
          <button type="button" role="tab" aria-selected={!unreadOnly && !openFolder} onClick={() => setTab("all")}>
            {t("lab.all")}
          </button>
          <button type="button" role="tab" aria-selected={unreadOnly} onClick={() => setTab("unread")}>
            {t("lab.unread")}
            {unreadCount > 0 && <span className="lab-side__tab-count">{badgeCount(unreadCount)}</span>}
          </button>
          {/* The person's categories, each a tab of its own: the list filtered to it, still newest first. */}
          {folders.map((f) => (
            <button
              key={f.id}
              type="button"
              role="tab"
              aria-selected={openFolder?.id === f.id}
              onClick={() => setTab(f.id)}
            >
              {f.name}
            </button>
          ))}
        </div>
        <Menu
          align="end"
          label={t("lab.listOptions")}
          trigger={
            <Button
              variant="ghost"
              size="sm"
              iconOnly
              icon="settings"
              aria-label={t("lab.listOptions")}
              title={t("lab.listOptions")}
            />
          }
        >
          <MenuItem icon="folderPlus" onSelect={() => setFolderDialog({ mode: "new" })}>
            {t("lab.folders.new")}
          </MenuItem>
          {openFolder && (
            <>
              <MenuSeparator />
              <MenuItem icon="edit" onSelect={() => setFolderDialog({ mode: "rename", folder: openFolder })}>
                {t("lab.folders.edit")}
              </MenuItem>
              <MenuItem
                icon="trash"
                danger
                onSelect={() => {
                  setFolders((now) => deleteFolder(now, openFolder.id));
                  setTab("all");
                }}
              >
                {t("lab.folders.delete")}
              </MenuItem>
              <MenuSeparator />
            </>
          )}
          <MenuItem icon="agent" onSelect={() => void navigate({ to: "/org/$orgId/team", params: { orgId } })}>
            {t("shell.team")}
          </MenuItem>
        </Menu>
      </div>

      <div className={cx("lab-side__scroll", listArrived && "ac-after-skeleton")}>
        {listLoading && <ConversationsLoading />}
        {doug && <DougHero row={doug} onPrefetch={prefetch} />}
        {listed.length > 0 && <ul className="lab-side__list lab-side__list--all">{listed.map(rowOf)}</ul>}
        {nothing && !listLoading && <p className="lab-side__empty">{emptyWords}</p>}
        {/* An empty category's way to fill it: the same dialog that made it. */}
        {nothing && !listLoading && openFolder && !q && kind === "all" && (
          <Button
            size="sm"
            icon="edit"
            className="lab-side__empty-act"
            onClick={() => setFolderDialog({ mode: "rename", folder: openFolder })}
          >
            {t("lab.folders.edit")}
          </Button>
        )}
      </div>

      {compact && <PageRail inline />}
      {creatingChannel && (
        <Suspense fallback={null}>
          <LazyNewChannelDialog open onOpenChange={setCreatingChannel} category={null} />
        </Suspense>
      )}
      {folderDialog && (
        <FolderDialog
          purpose={folderDialog}
          rows={everyRow}
          folders={folders}
          onClose={() => setFolderDialog(null)}
          onSave={(name, keys) =>
            setFolders((now) => {
              const id = folderDialog.mode === "rename" ? folderDialog.folder.id : crypto.randomUUID().slice(0, 12);
              const named = folderDialog.mode === "rename" ? renameFolder(now, id, name) : addFolder(now, name, id);
              return named ? setFolderItems(named, id, keys) : now;
            })
          }
        />
      )}
    </nav>
  );
}

/** "Nova categoria" and "Renomear categoria": its name. */
/**
 * A category's dialog (the owner, 29 November 2026: "MARKETING CAFÉS DO BRASIL" with the agents and groups I choose):
 * its name and, in the same place, which conversations it holds, a search over them and a box per row. A row already
 * in another category says which; choosing it here moves it, since a conversation is in one category at most.
 */
function FolderDialog({
  purpose,
  rows,
  folders,
  onClose,
  onSave,
}: {
  purpose: FolderDialog;
  rows: Row[];
  folders: SidebarFolder[];
  onClose: () => void;
  onSave: (name: string, keys: ConversationKey[]) => void;
}) {
  const { t, i18n } = useTranslation();
  const editing = purpose.mode === "rename" ? purpose.folder : null;
  const [name, setName] = useState(editing?.name ?? "");
  const [picked, setPicked] = useState<ConversationKey[]>(() =>
    editing ? (editing.items as ConversationKey[]) : purpose.mode === "new" && purpose.key ? [purpose.key] : [],
  );
  const [find, setFind] = useState("");
  const q = find.trim().toLocaleLowerCase(i18n.language);
  const chosen = new Set<string>(picked);
  // What it held when the dialog opened first, then the rest by name: an order that stays put while boxes are
  // ticked (a row never jumps from under the pointer). A search narrows it.
  const [heldAtOpen] = useState(() => new Set<string>(picked));
  const shown = [...rows]
    .filter((r) => !q || r.name.toLocaleLowerCase(i18n.language).includes(q))
    .sort(
      (a, b) =>
        Number(heldAtOpen.has(b.key)) - Number(heldAtOpen.has(a.key)) || a.name.localeCompare(b.name, i18n.language),
    );
  const toggle = (key: ConversationKey, on: boolean) =>
    setPicked((now) => (on ? [...now.filter((k) => k !== key), key] : now.filter((k) => k !== key)));
  const save = () => {
    if (!name.trim()) return;
    onSave(name, picked);
    onClose();
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={editing ? t("lab.folders.edit") : t("lab.folders.new")}
      closeLabel={t("common.close")}
      width={440}
    >
      <form
        style={{ display: "contents" }}
        onSubmit={(e) => {
          e.preventDefault();
          save();
        }}
      >
        <DialogBody className="lab-folder">
          <Field label={t("lab.folders.name")} id="lab-folder-name">
            <Input
              value={name}
              onChange={(e) => setName(e.target.value)}
              maxLength={FOLDER_NAME_MAX}
              autoComplete="off"
              autoFocus
              placeholder={t("lab.folders.placeholder")}
            />
          </Field>
          <fieldset className="lab-folder__pick">
            <legend className="lab-folder__legend">
              {t("lab.folders.members")}
              {picked.length > 0 && <span className="lab-side__tab-count">{picked.length}</span>}
            </legend>
            <label className="lab-side__search lab-folder__find">
              <Icon name="search" size={16} />
              <input
                type="search"
                value={find}
                onChange={(e) => setFind(e.target.value)}
                placeholder={t("lab.folders.find")}
                aria-label={t("lab.folders.find")}
                onKeyDown={(e) => e.key === "Enter" && e.preventDefault()}
              />
            </label>
            <ul className="lab-folder__list">
              {shown.map((r) => {
                const id = `lab-folder-${r.key}`;
                const other = folders.find((f) => f.id !== editing?.id && f.items.includes(r.key));
                return (
                  <li key={r.key} className="lab-folder__row">
                    <Checkbox id={id} checked={chosen.has(r.key)} onCheckedChange={(on) => toggle(r.key, on)} />
                    <label htmlFor={id} className="lab-folder__label">
                      <FolderFace row={r} />
                      <span className="lab-folder__name">{r.name}</span>
                      {other && !chosen.has(r.key) && (
                        <span className="lab-folder__other">{t("lab.folders.inOther", { name: other.name })}</span>
                      )}
                    </label>
                  </li>
                );
              })}
              {shown.length === 0 && <li className="lab-side__empty">{t("lab.noMatch")}</li>}
            </ul>
          </fieldset>
        </DialogBody>
        <DialogFooter>
          <Button type="button" onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button type="submit" variant="primary" disabled={!name.trim()}>
            {t("common.save")}
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}

/** A conversation's small face in the category dialog: the agent's, the person's or the group's. */
function FolderFace({ row: r }: { row: Row }) {
  return r.agent ? (
    <AgentAvatar agentId={r.agent.id} name={r.name} size="sm" />
  ) : r.member ? (
    <Avatar name={r.name} size="sm" imageUrl={r.member.image} />
  ) : r.channel?.icon ? (
    <ChannelPhoto icon={r.channel.icon} size={24} className="lab-side__group-face" />
  ) : (
    <Avatar name={r.name} initials={GROUP_MARK} size="sm" className="lab-side__group-face" />
  );
}

/** A row's face, with its unread count on its corner (in the accent only when it calls me: a DM, a mention in a group). */
function FaceWithCount({ row: r, face }: { row: Row; face: ReactNode }) {
  return (
    <span className="lab-side__face">
      {face}
      {r.unread > 0 && (
        <CountBadge className={cx("lab-side__face-count", !r.calls && "lab-side__face-count--quiet")}>
          {badgeCount(r.unread)}
        </CountBadge>
      )}
    </span>
  );
}

/**
 * Whether two rows draw the same. The list's rows are made again on every render of the sidebar (a keystroke in its
 * search, a presence, a new message elsewhere): a row whose words, counts and people are the same is not drawn again.
 */
export function sameRowLook(a: Row, b: Row): boolean {
  return (
    a.key === b.key &&
    a.kind === b.kind &&
    a.name === b.name &&
    a.at === b.at &&
    a.line === b.line &&
    a.unread === b.unread &&
    a.calls === b.calls &&
    a.channelId === b.channelId &&
    a.doug === b.doug &&
    a.agent === b.agent &&
    a.member === b.member &&
    a.channel === b.channel
  );
}

/** The Doug, alone and large on top of the list: its face and its name, centred (the lab's). */
const DougHero = memo(DougHeroRow, (a, b) => a.onPrefetch === b.onPrefetch && sameRowLook(a.row, b.row));

function DougHeroRow({ row: r, onPrefetch }: { row: Row; onPrefetch: (channelId: string) => void }) {
  const { org } = useOrg();
  const shown = useAgentPresence(r.agent?.id ?? null);
  if (!r.agent) return null;
  return (
    <Link
      className="lab-side__doug"
      data-unread={r.unread > 0}
      to="/org/$orgId/dm/agent/$agentId"
      params={{ orgId: org.id, agentId: r.agent.id }}
      onMouseEnter={() => r.channelId && onPrefetch(r.channelId)}
      onFocus={() => r.channelId && onPrefetch(r.channelId)}
      onClick={() => r.channelId && markOpen(r.channelId)}
    >
      <FaceWithCount
        row={r}
        face={<AgentAvatar agentId={r.agent.id} name={r.name} size="lg" presence={shown?.presence ?? null} />}
      />
      <span className="lab-side__doug-name">{r.name}</span>
    </Link>
  );
}

type AgentShown = NonNullable<ReturnType<typeof useAgentPresence>>["presence"];
type PersonShown = NonNullable<ReturnType<typeof usePersonPresence>>["presence"];

/** A row's face: the agent's, the person's (with their presence), or the group's photo or a round "#". */
function rowFace(r: Row, agent: AgentShown | null, person: PersonShown | null): ReactNode {
  return r.agent ? (
    <AgentAvatar agentId={r.agent.id} name={r.name} size="md" presence={agent} />
  ) : r.member ? (
    <Avatar name={r.name} size="md" imageUrl={r.member.image} presence={person} />
  ) : r.channel?.icon ? (
    <ChannelPhoto icon={r.channel.icon} size={44} className="lab-side__group-face" />
  ) : (
    // A group with no photo of its own: a round "#", never a boxed icon nor its name's first letter, which reads as a
    // person's (`GROUP_MARK`).
    <Avatar name={r.name} initials={GROUP_MARK} size="md" className="lab-side__group-face" />
  );
}

/**
 * The conversations collapsed (the owner, 28 November 2026: the sidebar's toggle and its edge shrink it to a rail
 * instead of hiding it): one column of faces, the Doug first, each with its unread count and presence, its name
 * beside it on hover (`RailLabel`), the chosen one on the list's plate; "+" at the foot. No face of the person nor
 * settings: the pages' rail on the right has both. The arrows move between the faces.
 */
function ConversationsRail({
  doug,
  rows,
  loading,
  onExpand,
  onPrefetch,
  createItems,
  creating,
}: {
  doug: Row | null;
  rows: Row[];
  loading: boolean;
  onExpand: () => void;
  onPrefetch: (channelId: string) => void;
  createItems: ReactNode[];
  creating: ReactNode;
}) {
  const { t } = useTranslation();
  const navRef = useRef<HTMLElement>(null);
  const move = (e: KeyboardEvent<HTMLUListElement>) => {
    const faces = [...e.currentTarget.querySelectorAll<HTMLElement>(".lab-side__rail-face")];
    const at = faces.indexOf(document.activeElement as HTMLElement);
    const to = RAIL_KEYS[e.key]?.(at, faces.length);
    if (to === undefined || at < 0) return;
    e.preventDefault();
    faces[Math.max(0, Math.min(faces.length - 1, to))]?.focus();
  };
  return (
    <nav ref={navRef} className="sidebar lab-side lab-side--rail" aria-label={t("shell.nav")}>
      <Button
        variant="ghost"
        iconOnly
        icon="sidebar"
        className="lab-side__rail-toggle"
        data-sidebar-toggle=""
        aria-label={t("shell.expandNav")}
        data-rail-label={t("shell.expandNav")}
        onClick={onExpand}
      />
      <ul className="lab-side__rail-list" onKeyDown={move}>
        {loading &&
          GHOST_NAMES.map((name) => (
            <li key={name} className="lab-side__rail-ghost">
              <Skeleton shape="circle" width={44} height={44} />
            </li>
          ))}
        {doug && <RailFace row={doug} onPrefetch={onPrefetch} />}
        {doug && rows.length > 0 && <li aria-hidden="true" className="lab-side__rail-divider" />}
        {rows.map((r) => (
          <RailFace key={r.key} row={r} onPrefetch={onPrefetch} />
        ))}
      </ul>
      <Menu
        align="end"
        side="right"
        label={t("lab.new")}
        trigger={
          <button
            type="button"
            className="lab-side__new lab-side__rail-new"
            aria-label={t("lab.new")}
            data-rail-label={t("lab.new")}
          >
            <Icon name="plus" size={18} />
          </button>
        }
      >
        {createItems}
      </Menu>
      {creating}
      <RailLabel rail={navRef} side="right" />
    </nav>
  );
}

/** The rail's keys: where each sends the focus, from the face it is on among how many. */
const RAIL_KEYS: Record<string, (at: number, count: number) => number> = {
  ArrowDown: (at) => at + 1,
  ArrowUp: (at) => at - 1,
  Home: () => 0,
  End: (_, count) => count - 1,
};

/** One conversation on the rail: its face, which opens it. */
function RailFace({ row: r, onPrefetch }: { row: Row; onPrefetch: (channelId: string) => void }) {
  const { org } = useOrg();
  const agentShown = useAgentPresence(r.agent?.id ?? null);
  const personShown = usePersonPresence(r.member?.userId ?? null);
  const common = {
    className: "lab-side__rail-face",
    "data-unread": r.unread > 0,
    "aria-label": r.unread > 0 ? `${r.name} · ${badgeCount(r.unread)}` : r.name,
    "data-rail-label": r.name,
    onMouseEnter: () => r.channelId && onPrefetch(r.channelId),
    onFocus: () => r.channelId && onPrefetch(r.channelId),
    onClick: () => r.channelId && markOpen(r.channelId),
  };
  const face = <FaceWithCount row={r} face={rowFace(r, agentShown?.presence ?? null, personShown?.presence ?? null)} />;
  return (
    <li>
      {r.agent ? (
        <Link {...common} to="/org/$orgId/dm/agent/$agentId" params={{ orgId: org.id, agentId: r.agent.id }}>
          {face}
        </Link>
      ) : r.member ? (
        <Link {...common} to="/org/$orgId/dm/person/$userId" params={{ orgId: org.id, userId: r.member.userId }}>
          {face}
        </Link>
      ) : (
        <Link {...common} to="/org/$orgId/c/$channelId" params={{ orgId: org.id, channelId: r.channelId ?? "" }}>
          {face}
        </Link>
      )}
    </li>
  );
}

const ConversationRow = memo(
  ConversationRowView,
  (a, b) => a.pinned === b.pinned && a.menu === b.menu && a.onPrefetch === b.onPrefetch && sameRowLook(a.row, b.row),
);

/** A row's menu, drawn when it opens (`Menu` mounts its content then). */
function RowMenu({ row, render }: { row: Row; render: (r: Row) => ReactNode }) {
  return <>{render(row)}</>;
}

function ConversationRowView({
  row: r,
  menu,
  pinned = false,
  onPrefetch,
}: {
  row: Row;
  /** Its items, asked for when the menu opens. */
  menu: (r: Row) => ReactNode;
  /** Pinned on top: a pin at the end of its last line says why it sits above newer ones (as WhatsApp's). */
  pinned?: boolean;
  onPrefetch: (channelId: string) => void;
}) {
  const { t, i18n } = useTranslation();
  const { org } = useOrg();
  const agentShown = useAgentPresence(r.agent?.id ?? null);
  const personShown = usePersonPresence(r.member?.userId ?? null);
  const presence = r.agent ? agentShown?.presence : r.member ? personShown?.presence : undefined;
  const line = r.line ?? (presence ? t(`presence.${presence}`) : null);
  const tag = r.agent?.role?.trim() || null;
  const face = rowFace(r, agentShown?.presence ?? null, personShown?.presence ?? null);
  const common = {
    className: "lab-side__row",
    "data-unread": r.unread > 0,
    onMouseEnter: () => r.channelId && onPrefetch(r.channelId),
    onFocus: () => r.channelId && onPrefetch(r.channelId),
    onClick: () => r.channelId && markOpen(r.channelId),
  };
  const body = (
    <>
      <FaceWithCount row={r} face={face} />
      <span className="lab-side__row-text">
        <span className="lab-side__row-top">
          <span className="lab-side__row-name">{r.name}</span>
          {tag && <span className="lab-side__row-tag">{tag}</span>}
          {r.at && <time className="lab-side__row-time">{when(i18n.language, r.at)}</time>}
        </span>
        {(line || pinned) && (
          <span className="lab-side__row-bottom">
            <span className="lab-side__row-line">{line}</span>
            {pinned && <Icon name="pin" size={14} className="lab-side__row-pin" label={t("lab.pinned")} />}
          </span>
        )}
      </span>
    </>
  );
  const link = r.agent ? (
    <Link {...common} to="/org/$orgId/dm/agent/$agentId" params={{ orgId: org.id, agentId: r.agent.id }}>
      {body}
    </Link>
  ) : r.member ? (
    <Link {...common} to="/org/$orgId/dm/person/$userId" params={{ orgId: org.id, userId: r.member.userId }}>
      {body}
    </Link>
  ) : (
    <Link {...common} to="/org/$orgId/c/$channelId" params={{ orgId: org.id, channelId: r.channelId ?? "" }}>
      {body}
    </Link>
  );
  return (
    <li className="lab-side__item">
      {link}
      <Menu
        align="end"
        label={r.name}
        trigger={
          <button
            type="button"
            className="lab-side__more lab-side__row-more"
            aria-label={t("lab.rowOptions", { name: r.name })}
            title={t("lab.rowOptions", { name: r.name })}
          >
            <Icon name="more" size={16} />
          </button>
        }
      >
        <RowMenu row={r} render={menu} />
      </Menu>
    </li>
  );
}

/** A page of the rail: where it opens, its icon, its name, and how many wait in it. */
interface RailPage {
  id: string;
  to: string;
  search?: Record<string, string>;
  icon: IconName;
  /** Path parameters besides the workspace's (Apps: `section`). */
  params?: Record<string, string>;
  /** A brand's own mark in place of the icon (WhatsApp's logo). */
  mark?: ReactNode;
  label: string;
  count?: number;
  /** What the screen reader hears when it says more than "label · count" (Revisão: what waits, of each kind). */
  aria?: string;
}

/**
 * The slim rail of pages, right of the page, or a row at the foot of the phone's drawer (`inline`). Few, well chosen,
 * as the full app's dock was: Início, Revisão and Portal where the workspace has them, Arquivos and Time; "…" holds the
 * rest of the pages, Apps, Ajuda and the other workspaces. Below: the notifications, the person's AI plans
 * (`RailUsage`) and their face. The icons stand straight on the window's ground, no pill around either group
 * (docs/adr/doug-0045-simple-mode.md, addendum 2026-12-08).
 */
export function PageRail({ inline = false }: { inline?: boolean }) {
  const { t } = useTranslation();
  const { org, me } = useOrg();
  const orgId = org.id;
  const navigate = useNavigate();
  const compact = useMediaQuery(COMPACT_QUERY);
  const hiddenTools = useHiddenTools();
  const shown = (id: string) => !hiddenTools.includes(id);
  const portalOn = usePortalOn();
  const mediaOn = useMediaOn();
  const localAppsOn = useLocalAppsOn();
  const reviews = useVideoReviews(orgId);
  const reviewWords = useReviewWords();
  const localAppsWords = useLocalAppsWords();
  const marketplaceWords = useMarketplaceWords();
  // Revisão holds materials and decisions (docs/adr/doug-0045-simple-mode.md, addendum 2026-11-27): its dot is both.
  const inReview = (reviews.data ?? []).filter((r) => r.status === "in_review").length;
  const decisions = useDecisionsCount() ?? 0;
  const reviewWaits = [
    inReview > 0 ? t("lab.review.waitingMaterials", { count: inReview }) : "",
    decisions > 0 ? t("lab.review.waitingDecisions", { count: decisions }) : "",
  ].filter(Boolean);
  const whatsapp = useWhatsApp(orgId).data;
  const whatsappHere = whatsappShown(whatsapp) && shown("whatsapp");
  const whatsappCount = whatsappHere ? whatsappWaiting(whatsapp) : 0;
  const unread = useNotificationCount(orgId).data?.unread ?? 0;
  const railChoice = useSidebarView(orgId).rail;
  const [customizing, setCustomizing] = useState(false);
  const railRef = useRef<HTMLElement>(null);
  const mainGroupRef = useRef<HTMLDivElement>(null);
  const endGroupRef = useRef<HTMLDivElement>(null);
  const railSelector = '.lab-rail__button[data-status="active"], .lab-rail__button[aria-expanded="true"]';
  const mainLens = useSlidingIndicator(mainGroupRef, railSelector, "y", !inline && !compact, [
    hiddenTools.length,
    portalOn,
    whatsappHere,
    railChoice?.join(),
  ]);
  const endLens = useSlidingIndicator(endGroupRef, railSelector, "y", !inline && !compact, [unread]);
  if (!inline && compact) return null;

  const page = (id: string, to: string, icon: IconName, label: string, count?: number): RailPage[] =>
    shown(id) ? [{ id, to, icon, label, ...(count ? { count } : {}) }] : [];
  // Every page here in `RAIL_PAGES`' order; the person's choice puts each on the bar or under "…" (doug-0045's
  // addendum of 2026-12-08). The owner, 27 November 2026, for the default: Tarefas, WhatsApp and Apps on the rail,
  // Drive and Equipe under "…".
  const allPages: RailPage[] = [
    { id: "home", to: "/org/$orgId/home", icon: "home", label: t("shell.home") },
    ...(reviews.isSuccess
      ? page("review", "/org/$orgId/review", "video", reviewWords.title, inReview + decisions).map((p) => ({
          ...p,
          ...(reviewWaits.length > 0 ? { aria: `${p.label} · ${reviewWaits.join(", ")}` } : {}),
        }))
      : []),
    ...(portalOn ? page("portal", "/org/$orgId/portal", "approve", t("shell.portal")) : []),
    ...page("issues", "/org/$orgId/issues", "issues", t("shell.issues")),
    ...(whatsappHere
      ? [
          {
            id: "whatsapp",
            to: "/org/$orgId/whatsapp",
            icon: "phone" as const,
            mark: <WhatsAppMark size={20} />,
            label: "WhatsApp",
            ...(whatsappCount > 0 ? { count: whatsappCount } : {}),
          },
        ]
      : []),
    ...page("marketplace", "/org/$orgId/marketplace", "store", marketplaceWords.title),
    {
      id: "apps",
      to: "/org/$orgId/settings/$section",
      params: { section: "connectors" },
      icon: "plug",
      label: t("lab.apps"),
    },
    ...page("drive", "/org/$orgId/drive", "drive", t("shell.drive")),
    ...page("team", "/org/$orgId/team", "agent", t("shell.team")),
    ...page("routines", "/org/$orgId/routines", "routines", t("shell.routines")),
    { id: "memory", to: "/org/$orgId/memory", icon: "book", label: t("lab.memory") },
    { id: "usage", to: "/org/$orgId/settings/usage", icon: "chart", label: t("lab.usage") },
    ...page("calendar", "/org/$orgId/calendar", "calendar", t("shell.calendar")),
    // Reuniões (docs/adr/doug-0127-meetings-hub.md): the agenda and transcripts of the calls, beside the calendar.
    ...page("calendar", "/org/$orgId/meetings", "video", "Reuniões").map((p) => ({ ...p, id: "meetings" })),
    ...page("dashboards", "/org/$orgId/dashboards", "chart", t("shell.dashboards")),
    ...(localAppsOn ? page("localApps", "/org/$orgId/apps", "layers", localAppsWords.title) : []),
    ...(mediaOn ? page("media", "/org/$orgId/media", "image", t("shell.media")) : []),
  ];
  const { bar: pages, more } = railSplit(allPages, railChoice);
  const others = me.organizations.length - 1;
  const go = (to: string, params: Record<string, string> = {}) =>
    void navigate({ to, params: { orgId, ...params } } as never);

  return (
    <nav ref={railRef} className={cx("lab-rail", inline && "lab-rail--inline")} aria-label={t("lab.pages")}>
      {!inline && <RailLabel rail={railRef} />}
      <div ref={mainGroupRef} className="lab-rail__group" data-has-lens={(!inline && mainLens.active) || undefined}>
        {!inline && <RailLens lens={mainLens} />}
        {pages.map((p) => (
          <Link
            key={p.id}
            to={p.to}
            params={{ orgId, ...p.params }}
            className="lab-rail__button"
            aria-label={p.aria ?? (p.count ? `${p.label} · ${p.count}` : p.label)}
            data-rail-label={p.label}
          >
            {p.mark ?? <Icon name={p.icon} />}
            {p.count ? <span className="lab-rail__dot" aria-hidden="true" /> : null}
          </Link>
        ))}
        <Menu
          side={inline ? "top" : "left"}
          align={inline ? "end" : "start"}
          label={t("shell.more")}
          className="profile-menu"
          trigger={
            <button
              type="button"
              className="lab-rail__button"
              aria-label={t("shell.more")}
              data-rail-label={t("shell.more")}
            >
              <Icon name="more" />
            </button>
          }
        >
          {more.map((p) => (
            <MenuItem key={p.id} icon={p.icon} onSelect={() => go(p.to, p.params)}>
              {p.label}
            </MenuItem>
          ))}
          {more.length > 0 && <MenuSeparator />}
          <MenuItem icon="edit" onSelect={() => setCustomizing(true)}>
            {t("shell.customizeSidebar")}
          </MenuItem>
          <MenuSeparator />
          <MenuItem icon="question" onSelect={() => go("/org/$orgId/settings/$section", { section: "support" })}>
            {t("lab.help")}
          </MenuItem>
          {others > 0 && (
            <MenuSub icon="layers" label={t("shell.yourWorkspaces")}>
              <MenuWorkspaces />
            </MenuSub>
          )}
        </Menu>
      </div>
      {/* Doug Wallet's balance right above the foot's buttons, outside their group (the owner, 4 December 2026). */}
      <RailWallet inline={inline} />
      <div
        ref={endGroupRef}
        className="lab-rail__group lab-rail__end"
        data-has-lens={(!inline && endLens.active) || undefined}
      >
        {!inline && <RailLens lens={endLens} />}
        {/* From the top: the usage of every AI connected, Configurações, the notifications, the face (the owner, 27
            November 2026). */}
        <RailUsage />
        {/* Configurações between the usage and the notifications (the owner, 27 November 2026). */}
        <Link
          to="/org/$orgId/settings"
          params={{ orgId }}
          className="lab-rail__button"
          aria-label={t("shell.settings")}
          data-rail-label={t("shell.settings")}
        >
          <Icon name="cog" />
        </Link>
        <Link
          to="/org/$orgId/notifications"
          params={{ orgId }}
          className="lab-rail__button"
          aria-label={unread > 0 ? t("shell.unreadNotifications", { count: unread }) : t("shell.notifications")}
          data-rail-label={t("shell.notifications")}
        >
          <Icon name="bell" />
          {unread > 0 && <CountBadge className="lab-rail__count">{badgeCount(unread)}</CountBadge>}
        </Link>
        <AccountMenu face />
      </div>
      {customizing && <RailSetupDialog orgId={orgId} pages={allPages} onClose={() => setCustomizing(false)} />}
    </nav>
  );
}

function RailLens({ lens }: { lens: { active: boolean; pos: number; size: number; glide: boolean } }) {
  return (
    <span
      aria-hidden="true"
      className="lab-rail__lens"
      data-active={lens.active || undefined}
      data-glide={lens.glide || undefined}
      style={
        lens.active
          ? ({
              "--lens-y": `${lens.pos}px`,
              "--lens-h": `${lens.size}px`,
            } as CSSProperties)
          : undefined
      }
    />
  );
}

/**
 * The page's name beside the rail while the pointer is on one of its buttons (or the keyboard's focus): a silver pill
 * that slides in from the rail and, moving to another button, glides along to it instead of blinking. On the body,
 * since the rail clips what leaves it; a touch shows none (the label is the button's `aria-label` anyway).
 */
type RailTip = { label: string; top: number; x: number; glide: boolean; on: boolean };

/** `left`: the pages' rail, its label on its left; `right`: the conversations' rail, on its right. */
function RailLabel({ rail, side = "left" }: { rail: RefObject<HTMLElement | null>; side?: "left" | "right" }) {
  // Always on the page, hidden until wanted, so its first showing slides in too.
  const [tip, setTip] = useState<RailTip>({ label: "", top: 0, x: 0, glide: false, on: false });
  useEffect(() => {
    const nav = rail.current;
    if (!nav) return;
    let shown = false;
    const show = (target: EventTarget | null) => {
      const button = target instanceof Element ? target.closest<HTMLElement>("[data-rail-label]") : null;
      if (!button || !nav.contains(button) || button.getAttribute("aria-expanded") === "true") return hide();
      const box = button.getBoundingClientRect();
      const label = button.dataset.railLabel ?? "";
      setTip({
        label,
        top: box.top + box.height / 2,
        x: side === "right" ? box.right + 12 : window.innerWidth - box.left + 12,
        glide: shown,
        on: true,
      });
      shown = true;
    };
    const hide = () => {
      shown = false;
      setTip((now) => (now.on ? { ...now, glide: false, on: false } : now));
    };
    const over = (e: PointerEvent) => {
      if (e.pointerType === "mouse") show(e.target);
    };
    // The keyboard's focus only: a click focuses too, and the label should go with the click.
    const focus = (e: FocusEvent) => {
      if (e.target instanceof Element && e.target.matches(":focus-visible")) show(e.target);
    };
    nav.addEventListener("pointerover", over);
    nav.addEventListener("pointerleave", hide);
    nav.addEventListener("pointerdown", hide);
    nav.addEventListener("focusin", focus);
    nav.addEventListener("focusout", hide);
    window.addEventListener("scroll", hide, true);
    return () => {
      nav.removeEventListener("pointerover", over);
      nav.removeEventListener("pointerleave", hide);
      nav.removeEventListener("pointerdown", hide);
      nav.removeEventListener("focusin", focus);
      nav.removeEventListener("focusout", hide);
      window.removeEventListener("scroll", hide, true);
    };
  }, [rail, side]);
  return createPortal(
    <span
      className="lab-rail-label"
      aria-hidden="true"
      data-side={side}
      data-shown={tip.on ? "" : undefined}
      data-glide={tip.glide ? "" : undefined}
      style={{ "--tip-y": `${tip.top}px`, [side === "right" ? "left" : "right"]: tip.x } as CSSProperties}
    >
      {tip.label}
    </span>,
    document.body,
  );
}
