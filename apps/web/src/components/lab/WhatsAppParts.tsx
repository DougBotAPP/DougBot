import {
  useSetSidebarView,
  useWhatsAppChats,
  type WhatsAppAccount,
  type WhatsAppChat,
  whatsappPhotoUrl,
} from "@dougbot/client";
import { badgeCount } from "@dougbot/client/lib/unread";
import { Avatar, CountBadge, Icon, Skeleton, SkeletonGroup } from "@dougbot/ui";
import { Link, useNavigate } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import type { SectionId, useSidebarSections } from "@/hooks/useSidebarSections";
import { useOrg } from "../org-context";
import { openRailSetup } from "../shell-events";
import { chatTitle, preview, useSidebarPreviewWords } from "../whatsapp/sidebar-preview";
import { WhatsAppMark } from "../whatsapp/WhatsAppMark";
import { PartFrame, RowWords } from "./LabShell";

/** At most this many conversations of a number at rest: a glance, the rest one click away. */
const AT_REST = 5;

/**
 * Each of the person's WhatsApp numbers as a part of the list (docs/adr/doug-0227-sidebar-choices.md): what is unread
 * first, then the latest, and the way to all of them. On Não lidas (`unreadOnly`), only what is unread. A module of its
 * own, brought only to who turned it on: WhatsApp's words are many.
 */
export function WhatsAppParts({
  accounts,
  unreadOnly = false,
  parts,
}: {
  accounts: readonly WhatsAppAccount[];
  unreadOnly?: boolean;
  parts: ReturnType<typeof useSidebarSections>;
}) {
  return accounts.map((account) => {
    // Closed on Todas, it is still open among what is unread, whose count it is in.
    const id: SectionId = `lab:whatsapp${unreadOnly ? "-unread" : ""}:${account.id}`;
    return (
      <WhatsAppPart
        key={account.id}
        id={id}
        account={account}
        unreadOnly={unreadOnly}
        open={parts.isOpen(id, true)}
        onToggle={() => parts.toggle(id, true)}
      />
    );
  });
}

function WhatsAppPart({
  id,
  account,
  unreadOnly,
  open,
  onToggle,
}: {
  id: SectionId;
  account: WhatsAppAccount;
  unreadOnly: boolean;
  open: boolean;
  onToggle: () => void;
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const navigate = useNavigate();
  const setView = useSetSidebarView(org.id);
  const unreadChats = account.unreadChats ?? 0;
  const unread = useWhatsAppChats(org.id, open && unreadChats > 0 ? account.id : null, { filter: "unread" });
  // The latest, the page's own list: read only while what is unread leaves room for it.
  const wantsLatest = open && !unreadOnly && unreadChats < AT_REST;
  const latest = useWhatsAppChats(org.id, wantsLatest ? account.id : null);
  const unreadRows = unreadChats > 0 ? (unread.data?.pages[0]?.chats ?? []) : [];
  const seen = new Set(unreadRows.map((c) => c.id));
  const rows = unreadOnly
    ? unreadRows
    : [
        ...unreadRows,
        ...(wantsLatest ? (latest.data?.pages[0]?.chats ?? []) : []).filter((c) => !c.ignored && !seen.has(c.id)),
      ].slice(0, AT_REST);
  const loading = open && rows.length === 0 && (unread.isLoading || latest.isLoading);
  const label = `WhatsApp · ${account.label}`;
  const messages = account.unreadCount ?? 0;
  return (
    <PartFrame
      id={id}
      label={label}
      mark={<WhatsAppMark />}
      open={open}
      onToggle={onToggle}
      entries={() => [
        { kind: "header", label },
        {
          kind: "item",
          id: "whatsapp-all",
          label: t("lab.whatsapp.all"),
          icon: "message",
          run: () =>
            void navigate({ to: "/org/$orgId/whatsapp", params: { orgId: org.id }, search: { account: account.id } }),
        },
        { kind: "separator" },
        { kind: "item", id: "customize", label: t("shell.customizeSidebar"), icon: "edit", run: openRailSetup },
        {
          kind: "item",
          id: "whatsapp-hide",
          label: t("lab.whatsapp.hide"),
          icon: "eyeOff",
          run: () => setView((now) => ({ ...now, whatsapp: false })),
        },
      ]}
      activity={
        messages > 0 && (
          <CountBadge className="lab-side__part-unread" role="img" aria-label={t("shell.unread", { count: messages })}>
            {badgeCount(messages)}
          </CountBadge>
        )
      }
    >
      {loading && <LoadingRows count={unreadOnly ? Math.min(unreadChats, AT_REST) : AT_REST} />}
      {rows.map((chat) => (
        <WhatsAppRow key={chat.id} account={account} chat={chat} />
      ))}
      <li className="lab-side__item">
        <Link
          className="lab-side__part-all"
          to="/org/$orgId/whatsapp"
          params={{ orgId: org.id }}
          search={{ account: account.id }}
          // Not "here" while one of its conversations is open.
          activeOptions={{ exact: true }}
        >
          {t("lab.whatsapp.all")}
          <Icon name="chevronRight" size={16} />
        </Link>
      </li>
    </PartFrame>
  );
}

/** One conversation, as every row of the list is, opening on WhatsApp's page. */
function WhatsAppRow({ account, chat }: { account: WhatsAppAccount; chat: WhatsAppChat }) {
  const { org } = useOrg();
  const w = useSidebarPreviewWords();
  const name = chatTitle(chat, w);
  const words = preview(chat.lastKind, chat.lastText, w);
  return (
    <li className="lab-side__item">
      <Link
        className="lab-side__row"
        data-unread={chat.unread > 0}
        to="/org/$orgId/whatsapp"
        params={{ orgId: org.id }}
        search={{ account: account.id, chat: chat.id }}
      >
        <span className="lab-side__face">
          <Avatar name={name} size="md" imageUrl={whatsappPhotoUrl(org.id, account.id, chat) ?? undefined} />
        </span>
        <RowWords
          // A group's messages wait quietly, as a group's here do.
          row={{ name, at: chat.lastAt, unread: chat.unread, calls: !chat.group }}
          line={chat.lastFromMe ? `${w.you}: ${words}` : words}
        />
      </Link>
    </li>
  );
}

function LoadingRows({ count }: { count: number }) {
  const { t } = useTranslation();
  return (
    <li>
      <SkeletonGroup label={t("common.loadingList")}>
        <span className="lab-side__loading">
          {Array.from({ length: count }, (_, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: shapes, all alike.
            <span key={i} className="lab-side__row">
              <Skeleton shape="circle" width={32} height={32} />
              <span className="lab-side__ghost-text">
                <Skeleton width="58%" />
                <Skeleton width="78%" />
              </span>
            </span>
          ))}
        </span>
      </SkeletonGroup>
    </li>
  );
}
