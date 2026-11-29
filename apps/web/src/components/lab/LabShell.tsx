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
  useVideoReviews,
  useWhatsApp,
} from "@dougbot/client";
import { canTalk, hiddenAgentIds } from "@dougbot/client/lib/audience";
import { channelTitle } from "@dougbot/client/lib/channel-name";
import { formatTime } from "@dougbot/client/lib/format";
import {
  addFolder,
  arrangeConversations,
  type ConversationKey,
  deleteFolder,
  FOLDER_NAME_MAX,
  folderOf,
  type Listed,
  moveToFolder,
  renameFolder,
} from "@dougbot/client/lib/lab-list";
import { previewBody } from "@dougbot/client/lib/message-body";
import { can, makesAgents } from "@dougbot/client/lib/permissions";
import { isRightHand } from "@dougbot/client/lib/right-hand";
import { badgeCount, looksUnread } from "@dougbot/client/lib/unread";
import {
  Avatar,
  Button,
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
  SkeletonGroup,
  useAfterSkeleton,
} from "@dougbot/ui";
import { Link, useNavigate } from "@tanstack/react-router";
import {
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
  useEffect,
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
import { inDesktopApp, useWarmDesktopDmRoutes } from "@/lib/desktop";
import { markOpen } from "@/lib/perf";
import { AgentAvatar } from "../AgentAvatar";
import { COMPACT_QUERY, useMediaQuery, useNavDrawer } from "../NavDrawer";
import { NewChannelDialog } from "../NewChannelDialog";
import { useNewAgent } from "../new-agent/NewAgentDialog";
import { useOrg } from "../org-context";
import { ChannelPhoto } from "../ProfilePhoto";
import { AccountMenu, MenuWorkspaces } from "../Sidebar";
import { useHiddenTools, useMediaOn, usePortalOn } from "../SidebarSetup";
import { openPalette, useSidebarCollapsed } from "../shell-events";
import { useReviewWords } from "../video-review/words";
import { WhatsAppMark } from "../whatsapp/WhatsAppMark";
import { RailUsage } from "./RailUsage";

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

/** Placeholder widths for the loading rows: varied but stable, so they don't look stamped. */
const GHOST_NAMES = ["58%", "72%", "46%", "64%", "52%"];
const GHOST_LINES = ["84%", "66%", "78%", "58%", "70%"];

/**
 * The conversations still on their way: the Doug's tile and five rows shaped and spaced as the real ones (a 56 tile,
 * 44 faces in 60 rows), so what arrives takes their places without a jump.
 */
export function ConversationsLoading() {
  const { t } = useTranslation();
  return (
    <SkeletonGroup label={t("common.loadingList")}>
      <ConversationsGhost />
    </SkeletonGroup>
  );
}

/** The shapes alone, for a loading group of their own or inside a larger one (the workspace's, `ShellGhost`). */
export function ConversationsGhost() {
  return (
    <span className="lab-side__loading">
      <span className="lab-side__doug lab-side__ghost-doug">
        <Skeleton shape="block" width={56} height={56} className="lab-side__ghost-tile" />
        <Skeleton width={48} />
      </span>
      <span className="lab-side__section">
        {GHOST_NAMES.map((name, i) => (
          <span key={name} className="lab-side__row">
            <Skeleton shape="circle" width={44} height={44} />
            <span className="lab-side__ghost-text">
              <Skeleton width={name} />
              <Skeleton width={GHOST_LINES[i]} />
            </span>
          </span>
        ))}
      </span>
    </span>
  );
}

/** The conversations, left of the page: the lab's sidebar. */
export function LabSidebar() {
  const { t, i18n } = useTranslation();
  const { org, me } = useOrg();
  const orgId = org.id;
  const navigate = useNavigate();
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
  usePrefetchRecent(orgId, inDesktopApp() ? 14 : RECENT_PREFETCH);
  const hidden = useMemo(() => hiddenAgentIds(org, dir.agents), [org, dir.agents]);
  useUnreadTitle(orgId, hidden);
  const drawer = useNavDrawer();
  const compact = useMediaQuery(COMPACT_QUERY);
  const [collapsed, toggleCollapsed] = useSidebarCollapsed();
  const [query, setQuery] = useState("");
  const [kind, setKind] = useState<Kind>("all");
  const [unreadOnly, setUnreadOnly] = useState(false);
  const [creatingChannel, setCreatingChannel] = useState(false);
  const [folderDialog, setFolderDialog] = useState<FolderDialog | null>(null);
  const newAgent = useNewAgent();
  const { view, setView, pins, toggle } = useSidebarPins();
  const folders = view.folders ?? [];
  const setFolders = (change: (now: SidebarFolder[]) => SidebarFolder[]) =>
    setView((now) => ({ ...now, folders: change(now.folders ?? []) }));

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
  useWarmDesktopDmRoutes(orgId, firstAgentId, firstPersonId);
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
  const pinnedKeys = new Set<string>([
    ...pins.agents.map((id) => `a:${id}`),
    ...pins.people.map((id) => `p:${id}`),
    ...pins.channels.map((id) => `c:${id}`),
  ]);
  const doug = rows.find((r) => r.doug);
  // On Todas what is unread leads, under the Doug, out of its usual place; on Não lidas every row is, in its place.
  const lifts = (r: Row) => !unreadOnly && r.unread > 0;
  const unreadRows = arrangeConversations(
    rows.filter((r) => !r.doug && lifts(r)),
    new Set(),
    [],
  ).rest;
  const list = arrangeConversations(
    rows.filter((r) => !r.doug && !lifts(r)),
    pinnedKeys,
    folders,
  );
  const peopleRows = list.rest.filter((r) => r.kind !== "group");
  const groupRowsShown = list.rest.filter((r) => r.kind === "group");
  // A category stays in sight while empty, so the person sees where to put things; a filter or a search hides it, and
  // so does having its every row up in Não lidas.
  const narrowed = Boolean(q) || unreadOnly || kind !== "all";
  const folderParts = list.folders.filter((f) => f.rows.length > 0 || (!narrowed && f.folder.items.length === 0));
  const below = list.pinned.length + peopleRows.length + groupRowsShown.length + folderParts.length;
  const nothing = !doug && unreadRows.length === 0 && below === 0 && folderParts.every((f) => f.rows.length === 0);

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
  const rowOf = (r: Row) => <ConversationRow key={r.key} row={r} onPrefetch={prefetch} menu={rowMenu(r)} />;
  /** A quiet label over its rows (Não lidas, Fixadas, Pessoas, Grupos), nothing when it has none. */
  const section = (id: string, label: string, inside: Row[], count?: number) =>
    inside.length > 0 && (
      <section key={id} className="lab-side__section" aria-label={label}>
        <h2 className="lab-side__heading">
          {label}
          {count ? <span className="lab-side__heading-count">{count}</span> : null}
        </h2>
        <ul className="lab-side__list">{inside.map(rowOf)}</ul>
      </section>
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
  // order with no search or filter: the Doug, what is unread, the pinned, the categories, the rest.
  if (!compact && collapsed) {
    const railUnread = arrangeConversations(
      everyRow.filter((r) => !r.doug && r.unread > 0),
      new Set(),
      [],
    ).rest;
    const railList = arrangeConversations(
      everyRow.filter((r) => !r.doug && r.unread === 0),
      pinnedKeys,
      folders,
    );
    return (
      <ConversationsRail
        doug={everyRow.find((r) => r.doug) ?? null}
        rows={[...railUnread, ...railList.pinned, ...railList.folders.flatMap((f) => f.rows), ...railList.rest]}
        loading={listLoading}
        onExpand={toggleCollapsed}
        onPrefetch={prefetch}
        createItems={createItems}
        creating={<NewChannelDialog open={creatingChannel} onOpenChange={setCreatingChannel} category={null} />}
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
        <div role="tablist" aria-label={t("lab.show")} className="lab-side__tablist">
          <button type="button" role="tab" aria-selected={!unreadOnly} onClick={() => setUnreadOnly(false)}>
            {t("lab.all")}
          </button>
          <button type="button" role="tab" aria-selected={unreadOnly} onClick={() => setUnreadOnly(true)}>
            {t("lab.unread")}
            {unreadCount > 0 && <span className="lab-side__tab-count">{badgeCount(unreadCount)}</span>}
          </button>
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
          <MenuItem icon="agent" onSelect={() => void navigate({ to: "/org/$orgId/team", params: { orgId } })}>
            {t("shell.team")}
          </MenuItem>
        </Menu>
      </div>

      <div className={cx("lab-side__scroll", listArrived && "ac-after-skeleton")}>
        {listLoading && <ConversationsLoading />}
        {doug && <DougHero row={doug} onPrefetch={prefetch} />}
        {section("unread", t("lab.unread"), unreadRows, unreadRows.length)}
        {/* What waits for me stands apart from the rest: one hairline between them. */}
        {unreadRows.length > 0 && below > 0 && <hr className="lab-side__divider" />}
        {section("pinned", t("lab.pinned"), list.pinned)}
        {folderParts.map(({ folder, rows: inside }) => (
          <section key={folder.id} className="lab-side__section" aria-label={folder.name}>
            <div className="lab-side__heading-row">
              <h2 className="lab-side__heading">{folder.name}</h2>
              <Menu
                align="end"
                label={folder.name}
                trigger={
                  <button
                    type="button"
                    className="lab-side__more"
                    aria-label={t("lab.folders.options", { name: folder.name })}
                    title={t("lab.folders.options", { name: folder.name })}
                  >
                    <Icon name="more" size={16} />
                  </button>
                }
              >
                <MenuItem icon="edit" onSelect={() => setFolderDialog({ mode: "rename", folder })}>
                  {t("lab.folders.rename")}
                </MenuItem>
                <MenuItem icon="trash" danger onSelect={() => setFolders((now) => deleteFolder(now, folder.id))}>
                  {t("lab.folders.delete")}
                </MenuItem>
              </Menu>
            </div>
            {inside.length > 0 ? (
              <ul className="lab-side__list">{inside.map(rowOf)}</ul>
            ) : (
              <p className="lab-side__empty">{t("lab.folders.empty")}</p>
            )}
          </section>
        ))}
        {section("people", t("lab.kinds.people"), peopleRows)}
        {section("groups", t("lab.kinds.groups"), groupRowsShown)}
        {nothing && !listLoading && (
          <p className="lab-side__empty">{unreadOnly && !q ? t("lab.noUnread") : t("lab.noMatch")}</p>
        )}
      </div>

      {compact && <PageRail inline />}
      <NewChannelDialog open={creatingChannel} onOpenChange={setCreatingChannel} category={null} />
      {folderDialog && (
        <FolderNameDialog
          purpose={folderDialog}
          onClose={() => setFolderDialog(null)}
          onSave={(name) =>
            setFolders((now) =>
              folderDialog.mode === "rename"
                ? renameFolder(now, folderDialog.folder.id, name)
                : (addFolder(now, name, crypto.randomUUID().slice(0, 12), folderDialog.key) ?? now),
            )
          }
        />
      )}
    </nav>
  );
}

/** "Nova categoria" and "Renomear categoria": its name. */
function FolderNameDialog({
  purpose,
  onClose,
  onSave,
}: {
  purpose: FolderDialog;
  onClose: () => void;
  onSave: (name: string) => void;
}) {
  const { t } = useTranslation();
  const renaming = purpose.mode === "rename" ? purpose.folder : null;
  const [name, setName] = useState(renaming?.name ?? "");
  const save = () => {
    if (!name.trim()) return;
    onSave(name);
    onClose();
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={renaming ? t("lab.folders.rename") : t("lab.folders.new")}
      closeLabel={t("common.close")}
      width={400}
    >
      <form
        style={{ display: "contents" }}
        onSubmit={(e) => {
          e.preventDefault();
          save();
        }}
      >
        <DialogBody>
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

/** The Doug, alone and large on top of the list: its face and its name, centred (the lab's). */
function DougHero({ row: r, onPrefetch }: { row: Row; onPrefetch: (channelId: string) => void }) {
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

/** A row's face: the agent's, the person's (with their presence), or the group's photo or a round face from its name. */
function rowFace(r: Row, agent: AgentShown | null, person: PersonShown | null): ReactNode {
  return r.agent ? (
    <AgentAvatar agentId={r.agent.id} name={r.name} size="md" presence={agent} />
  ) : r.member ? (
    <Avatar name={r.name} size="md" imageUrl={r.member.image} presence={person} />
  ) : r.channel?.icon ? (
    <ChannelPhoto icon={r.channel.icon} size={44} className="lab-side__group-face" />
  ) : (
    // A group with no photo of its own: a round face from its name, never a boxed icon.
    <Avatar name={r.name} size="md" className="lab-side__group-face" />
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

function ConversationRow({
  row: r,
  menu,
  onPrefetch,
}: {
  row: Row;
  menu: ReactNode;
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
        {line && <span className="lab-side__row-line">{line}</span>}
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
        {menu}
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
 * (`RailUsage`) and their face.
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
  const reviews = useVideoReviews(orgId);
  const reviewWords = useReviewWords();
  // Revisão holds materials and decisions (docs/adr/doug-0045-simple-mode.md, addendum 2026-11-27): its dot is both.
  const inReview = (reviews.data ?? []).filter((r) => r.status === "in_review").length;
  const decisions = useDecisionsCount() ?? 0;
  const reviewWaits = [
    inReview > 0 ? t("lab.review.waitingMaterials", { count: inReview }) : "",
    decisions > 0 ? t("lab.review.waitingDecisions", { count: decisions }) : "",
  ].filter(Boolean);
  const whatsapp = useWhatsApp(orgId).data;
  const whatsappShown = !!whatsapp?.on && shown("whatsapp") && (whatsapp.manage || whatsapp.accounts.length > 0);
  const unread = useNotificationCount(orgId).data?.unread ?? 0;
  const railRef = useRef<HTMLElement>(null);
  if (!inline && compact) return null;

  const page = (id: string, to: string, icon: IconName, label: string, count?: number): RailPage[] =>
    shown(id) ? [{ id, to, icon, label, ...(count ? { count } : {}) }] : [];
  const pages: RailPage[] = [
    { id: "home", to: "/org/$orgId/home", icon: "home", label: t("shell.home") },
    ...(reviews.isSuccess
      ? page("review", "/org/$orgId/review", "video", reviewWords.title, inReview + decisions).map((p) => ({
          ...p,
          ...(reviewWaits.length > 0 ? { aria: `${p.label} · ${reviewWaits.join(", ")}` } : {}),
        }))
      : []),
    ...(portalOn ? page("portal", "/org/$orgId/portal", "approve", t("shell.portal")) : []),
    // The owner, 27 November 2026: Tarefas, WhatsApp and Apps on the rail, Drive and Equipe under "…".
    ...page("issues", "/org/$orgId/issues", "issues", t("shell.issues")),
    ...(whatsappShown
      ? [
          {
            id: "whatsapp",
            to: "/org/$orgId/whatsapp",
            icon: "phone" as const,
            mark: <WhatsAppMark size={20} />,
            label: "WhatsApp",
          },
        ]
      : []),
    {
      id: "apps",
      to: "/org/$orgId/settings/$section",
      params: { section: "connectors" },
      icon: "plug",
      label: t("lab.apps"),
    },
  ];
  const more: RailPage[] = [
    ...page("drive", "/org/$orgId/drive", "drive", t("shell.drive")),
    ...page("team", "/org/$orgId/team", "agent", t("shell.team")),
    ...page("routines", "/org/$orgId/routines", "routines", t("shell.routines")),
    { id: "memory", to: "/org/$orgId/memory", icon: "book", label: t("lab.memory") },
    { id: "usage", to: "/org/$orgId/settings/usage", icon: "chart", label: t("lab.usage") },
    ...page("calendar", "/org/$orgId/calendar", "calendar", t("shell.calendar")),
    ...page("dashboards", "/org/$orgId/dashboards", "chart", t("shell.dashboards")),
    ...(mediaOn ? page("media", "/org/$orgId/media", "image", t("shell.media")) : []),
  ];
  const others = me.organizations.length - 1;
  const go = (to: string, params: Record<string, string> = {}) =>
    void navigate({ to, params: { orgId, ...params } } as never);

  return (
    <nav ref={railRef} className={cx("lab-rail", inline && "lab-rail--inline")} aria-label={t("lab.pages")}>
      {!inline && <RailLabel rail={railRef} />}
      <div className="lab-rail__group">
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
            <MenuItem key={p.id} icon={p.icon} onSelect={() => go(p.to)}>
              {p.label}
            </MenuItem>
          ))}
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
      <div className="lab-rail__group lab-rail__end">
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
    </nav>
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
