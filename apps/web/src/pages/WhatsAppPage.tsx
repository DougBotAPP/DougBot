import {
  type Artifact,
  isLocalWhatsAppMessage,
  useApi,
  useArtifacts,
  useDismissLocalWhatsAppMessage,
  useHandoffWhatsAppChat,
  useReadWhatsAppChat,
  useRetryLocalWhatsAppMessage,
  useRetryWhatsAppMessage,
  useSendWhatsApp,
  useSendWhatsAppDriveFile,
  useSendWhatsAppFile,
  useSendWhatsAppMessageFile,
  useSendWhatsAppSticker,
  useSuggestWhatsAppReply,
  useTranscribeWhatsAppMessage,
  useUnshareWhatsAppAccount,
  useUpdateWhatsApp,
  useUpdateWhatsAppChatMeta,
  useWhatsApp,
  useWhatsAppAccountFiles,
  useWhatsAppChatAgent,
  useWhatsAppChats,
  useWhatsAppGroupInfo,
  useWhatsAppLinkCode,
  useWhatsAppMessages,
  useWhatsAppOlderHistory,
  useWhatsAppQuickReplies,
  useWhatsAppStickers,
  useWhatsAppTyping,
  type WhatsAppAccount,
  type WhatsAppAccountFile,
  type WhatsAppChat,
  type WhatsAppChatFilter,
  type WhatsAppMessage,
  type WhatsAppMessageMention,
  type WhatsAppMessagePix,
  type WhatsAppMessageStatus,
  type WhatsAppQuote,
  whatsappFileUrl,
  whatsappMessageKey,
  whatsappPhotoUrl,
  whatsappThumbUrl,
} from "@dougbot/client";
import { canTalk } from "@dougbot/client/lib/audience";
import { formatBytes } from "@dougbot/client/lib/files";
import { clockAt, dayLabel, formatTime } from "@dougbot/client/lib/format";
import { shownName } from "@dougbot/client/lib/shown-name";
import { documentAsMedia, mediaKindOf } from "@dougbot/client/lib/whatsapp-media-kind";
import { whatsappSender } from "@dougbot/client/lib/whatsapp-runs";
import {
  Avatar,
  Button,
  Chip,
  Composer,
  type ComposerMentions,
  type ComposerSuggestion,
  type ComposerVoice,
  CountBadge,
  codeAndBold,
  DayDivider,
  Dialog,
  DialogBody,
  DialogFooter,
  EmptyState,
  GroupHeading,
  Icon,
  type IconName,
  Menu,
  MenuItem,
  MenuRadioGroup,
  MenuSeparator,
  QrCode,
  SearchInput,
  Spinner,
  SwapLabel,
  type VoiceNotice,
} from "@dougbot/ui";
import {
  type DragEvent,
  memo,
  type RefObject,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { AgentAvatar } from "@/components/AgentAvatar";
import { composerAttachments } from "@/components/ComposerAttachments";
import { WhatsAppCrmPanel } from "@/components/kanban/WhatsAppCrmPanel";
import { ErrorState } from "@/components/Loading";
import { useOrg } from "@/components/org-context";
import { useEmojiLabels } from "@/components/Reactions";
import { AutoReplyDialog } from "@/components/whatsapp/AutoReplyDialog";
import { placeTimes } from "@/components/whatsapp/bubble-times";
import { useComposerExtras } from "@/components/whatsapp/ComposerExtras";
import { ContactDossierPanel } from "@/components/whatsapp/ContactDossierPanel";
import { fillQuickReply, quickReplyFor } from "@/components/whatsapp/composer-rules";
import { useFunnelWords } from "@/components/whatsapp/funnel-words";
import { useGroupAutopilot } from "@/components/whatsapp/GroupAutopilotPanel";
import {
  bubbleSegments,
  compileWhatsAppMentions,
  jidUserOf,
  type PickedWhatsAppMention,
  resolveMentionText,
  type WhatsAppParticipantCandidate,
} from "@/components/whatsapp/mentions";
import { SuggestionCard } from "@/components/whatsapp/SuggestionCard";
import { ConnectDialog, NewChatDialog, NumberDialog } from "@/components/whatsapp/WhatsAppDialogs";
import { WhatsAppFunnel } from "@/components/whatsapp/WhatsAppFunnel";
import { WhatsAppMark } from "@/components/whatsapp/WhatsAppMark";
import { WhatsAppVoice } from "@/components/whatsapp/WhatsAppVoice";
import { useWhatsAppError } from "@/components/whatsapp/whatsapp-errors";
import { chatTitle, preview, showPhone, useWords, type WhatsAppWords } from "@/components/whatsapp/words";
import { useDirectory } from "@/hooks/useDirectory";
import { usePageVisible } from "@/hooks/useWindowActive";
import { copyText } from "@/lib/context-menu";
import { holdOnScreen } from "@/lib/island";
import { useToast } from "@/lib/toast";
import { voiceLabels } from "@/lib/voice-labels";
import "./whatsapp.css";

const KIND_ICONS = {
  image: "image",
  video: "video",
  audio: "mic",
  document: "file",
  sticker: "sticker",
  location: "pin",
  contact: "person",
  poll: "list",
  other: "message",
} as const;

function StatusDot({ status }: { status: WhatsAppAccount["status"] }) {
  return <span className="wa-dot" data-status={status} aria-hidden="true" />;
}

/** Info bar for a shared Doug WhatsApp number adopted from another workspace (`doug-0172`). */
function SharedNumberBar({ orgId, account, manage }: { orgId: string; account: WhatsAppAccount; manage: boolean }) {
  const { sharing } = useWords();
  const linkCode = useWhatsAppLinkCode(orgId);
  const unshare = useUnshareWhatsAppAccount(orgId, account.id);
  const toast = useToast();
  const say = useWhatsAppError();
  const [code, setCode] = useState<string | null>(null);
  return (
    <div
      className="wa-shared-bar"
      style={{
        padding: "8px 12px",
        borderBottom: "1px solid var(--ac-border-subtle)",
        fontSize: "12px",
        display: "flex",
        flexDirection: "column",
        gap: 6,
      }}
    >
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <span style={{ color: "var(--ac-text-muted)" }}>{sharing.number(account.sharedFromOrgName)}</span>
        {manage && (
          <Button
            variant="ghost"
            size="sm"
            loading={unshare.isPending}
            onClick={() =>
              unshare.mutate(orgId, {
                onSuccess: () => toast.show(sharing.unlinked),
                onError: (e) => toast.show(say(e), "error"),
              })
            }
          >
            {sharing.unlink}
          </Button>
        )}
      </div>
      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <Button
          variant="default"
          size="sm"
          loading={linkCode.isPending}
          onClick={() =>
            linkCode.mutate(undefined, {
              onSuccess: (res) => {
                setCode(res.code);
                void navigator.clipboard?.writeText(res.code);
                toast.show(sharing.copied(res.code, showPhone(account.phone) || account.label));
              },
              onError: (e) => toast.show(say(e), "error"),
            })
          }
        >
          {code ? sharing.code(code) : sharing.link}
        </Button>
        <span style={{ color: "var(--ac-text-muted)" }}>{codeAndBold(sharing.switch)}</span>
      </div>
    </div>
  );
}

/** Delivery icon for an outgoing message or chat-list preview. */
const tickIconOf = (status: WhatsAppMessageStatus): IconName =>
  status === "failed" ? "alert" : status === "sending" ? "clock" : status === "sent" ? "check" : "checks";

/** Builds a lightweight quote preview from an existing message for optimistic reply bubbles. */
const quoteOfMessage = (m: WhatsAppMessage): WhatsAppQuote => ({
  id: m.id,
  fromMe: m.fromMe,
  senderName: m.senderName,
  senderPhone: m.senderPhone,
  kind: m.kind,
  body: m.body.slice(0, 300),
});

const kindIconOf = (kind: string) => (kind in KIND_ICONS ? KIND_ICONS[kind as keyof typeof KIND_ICONS] : null);
const kindName = (kind: string, w: WhatsAppWords) =>
  kind in w.kind ? w.kind[kind as keyof WhatsAppWords["kind"]] : w.kind.other;

/** The agent left it to a person. A server that doesn't say so apart tells it by where the agent stands. */
const waitsForPerson = (chat: WhatsAppChat) => chat.needsPerson ?? chat.agent === "person";

/** What waits on the person: a conversation the agent left to them, or one with a reply ready to send. */
const waitsOnPerson = (chat: WhatsAppChat) => waitsForPerson(chat) || Boolean(chat.suggestion);

/** A count as a badge shows it. */
const shownCount = (n: number) => (n > 99 ? "99+" : n);

/** What the heading over a row already says of it: it waits on the person, a reply is ready, its contact waits. */
type RowSaid = "turn" | "ready" | "awaiting";

/**
 * One conversation in the list. A row marks only what isn't the usual: no mark while the agent answers (a paused one
 * keeps its mark), unread as the bold name and the count. `said`: what the heading over it already says, which the
 * row doesn't say again.
 */
const ChatRow = memo(function ChatRow({
  chat,
  photo,
  active,
  said,
  onOpen,
  w,
}: {
  chat: WhatsAppChat;
  photo: string | null;
  active: boolean;
  said?: RowSaid;
  onOpen: (chatId: string) => void;
  w: WhatsAppWords;
}) {
  const { i18n } = useTranslation();
  const title = chatTitle(chat, w);
  const kindIcon = kindIconOf(chat.lastKind);
  const showLastTick = chat.lastFromMe && chat.lastStatus && chat.lastStatus !== "received";
  const rowTags = chat.tags?.slice(0, 2) ?? [];
  return (
    <button
      type="button"
      className="wa-chat"
      data-active={active}
      data-unread={chat.unread > 0}
      onClick={() => onOpen(chat.id)}
    >
      <Avatar name={title} size="md" imageUrl={photo ?? undefined} />
      <span className="wa-chat__text">
        <span className="wa-chat__top">
          <span className="wa-chat__name">{title}</span>
          {chat.agent === "quiet" && (
            <span
              className="wa-chat__ai"
              data-state="quiet"
              title={
                chat.agentQuietUntil || chat.pausedUntil
                  ? w.handoff.pausedUntil(
                      formatTime(i18n.language, (chat.agentQuietUntil || chat.pausedUntil) as string),
                    )
                  : w.handoff.off
              }
              aria-hidden="true"
            >
              <Icon name="pause" size={14} />
            </span>
          )}
          {chat.lastAt && <time className="wa-chat__time">{clockAt(i18n.language, chat.lastAt)}</time>}
        </span>
        <span className="wa-chat__bottom">
          <span className="wa-chat__last">
            {showLastTick && chat.lastStatus && (
              <span
                className="wa-tick wa-chat__tick"
                data-status={chat.lastStatus}
                title={w.tick[chat.lastStatus]}
                role="img"
                aria-label={w.tick[chat.lastStatus]}
              >
                <Icon name={tickIconOf(chat.lastStatus)} size={14} />
              </span>
            )}
            {chat.lastFromMe && <span className="wa-chat__you">{w.you}: </span>}
            {kindIcon && <Icon name={kindIcon} size={14} />}
            <span className="wa-chat__words">{preview(chat.lastKind, chat.lastText, w)}</span>
          </span>
          {waitsForPerson(chat) && said !== "turn" && (
            <Chip className="wa-chat__turn" tone="waiting">
              {w.agent.yourTurn}
            </Chip>
          )}
          {chat.suggestion && said !== "ready" && (
            <Chip className="wa-chat__suggestion" tone="info" icon="sparkle">
              {w.suggestion.badge}
            </Chip>
          )}
          {chat.awaitingReply && chat.unread === 0 && !waitsOnPerson(chat) && said !== "awaiting" && (
            <span className="wa-chat__awaiting">{w.dossier.awaitingBadge}</span>
          )}
          {chat.unread > 0 && <CountBadge className="wa-chat__count">{shownCount(chat.unread)}</CountBadge>}
        </span>
        {rowTags.length > 0 && (
          <span className="wa-chat__tags">
            {rowTags.map((tag) => (
              <span key={tag} className="wa-chat__tag">
                {tag}
              </span>
            ))}
          </span>
        )}
      </span>
    </button>
  );
});

/**
 * The number's latest stickers, in the picker beside the emoji: one click sends it. Read when the tab opens.
 */
function StickerTab({
  accountId,
  onPick,
  w,
}: {
  accountId: string;
  onPick: (messageId: string) => void;
  w: WhatsAppWords;
}) {
  const { org } = useOrg();
  const stickers = useWhatsAppStickers(org.id, accountId, true);
  if (stickers.isPending) {
    return (
      <span className="wa-stickers__wait" role="status">
        <Spinner />
      </span>
    );
  }
  const list = stickers.data?.stickers ?? [];
  if (list.length === 0) return <p className="wa-stickers__none">{w.stickers.none}</p>;
  return (
    <div className="wa-stickers">
      {list.map((sticker) => (
        <button
          key={sticker.messageId}
          type="button"
          className="wa-stickers__one"
          aria-label={w.stickers.send}
          onClick={() => onPick(sticker.messageId)}
        >
          <img src={whatsappFileUrl(org.id, accountId, sticker.messageId)} alt="" loading="lazy" />
        </button>
      ))}
    </div>
  );
}

/** A file waiting in the composer to be sent: a local upload, a workspace Drive/chat file, or a WhatsApp attachment. */
type Pending =
  | {
      kind: "local";
      key: string;
      file: File;
      /** A picture's local address, for its thumbnail. */
      preview?: string;
    }
  | {
      kind: "drive";
      key: string;
      artifactId: string;
      name: string;
      icon: IconName;
      detail?: string;
    }
  | {
      kind: "whatsapp";
      key: string;
      sourceMessageId: string;
      name: string;
      icon: IconName;
      detail?: string;
    };

/** Internal team call triggered by @mentioning an agent or colleague in the WhatsApp composer (never sent externally). */
type ComposerTarget =
  | { kind: "agent"; id: string; name: string; handle: string }
  | { kind: "person"; userId: string; name: string; handle: string; image?: string | null };

const fold = (s: string) =>
  s
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");

function artifactFileIcon(kind: Artifact["kind"]): IconName {
  switch (kind) {
    case "document":
      return "document";
    case "table":
    case "spreadsheet":
      return "spreadsheet";
    case "slides":
      return "slides";
    case "canvas":
      return "canvas";
    case "diagram":
      return "diagram";
    case "diff":
      return "code";
    case "html":
      return "page";
    default:
      return "file";
  }
}

function waAttachmentIcon(kind: WhatsAppAccountFile["kind"]): IconName {
  return KIND_ICONS[kind] ?? "file";
}
/** What the server takes, and how many go in one send. */
const FILE_MAX = 32 * 1024 * 1024;
const FILES_MAX = 10;

/** A Pix charge inside a bubble: QR code, BRL amount, description and copy-paste button. */
function PixCard({ pix, w }: { pix: WhatsAppMessagePix; w: WhatsAppWords }) {
  const { i18n } = useTranslation();
  const toast = useToast();
  const [copied, setCopied] = useState(false);
  const amountLabel =
    pix.amount > 0
      ? new Intl.NumberFormat(i18n.language, { style: "currency", currency: "BRL" }).format(pix.amount)
      : w.message.pixOpenAmount;
  const snippet = pix.brCode.length > 44 ? `${pix.brCode.slice(0, 44)}…` : pix.brCode;
  return (
    <div className="wa-pix-card">
      <div className="wa-pix-card__head">
        <Icon name="coin" size={16} />
        <span>{w.message.pixTitle}</span>
        <strong className="wa-pix-card__amount">{amountLabel}</strong>
      </div>
      {pix.description && <p className="wa-pix-card__desc">{pix.description}</p>}
      <div className="wa-pix-card__qr">
        <QrCode text={pix.brCode} label={w.message.pixTitle} />
      </div>
      <code className="wa-pix-card__code">{snippet}</code>
      <Button
        variant="default"
        size="sm"
        block
        onClick={() =>
          void copyText(pix.brCode, () => {
            setCopied(true);
            toast.show(w.message.pixCopied);
            window.setTimeout(() => setCopied(false), 2000);
          })
        }
      >
        <SwapLabel label={w.message.pixCopy} alt={w.message.pixCopied} showAlt={copied} icon="copy" altIcon="check" />
      </Button>
    </div>
  );
}

/** Whether a message's words only repeat what its card already shows. */
function saidByCard(message: WhatsAppMessage): boolean {
  if (message.pix && message.body.includes(message.pix.brCode)) return true;
  if (message.kind === "audio" && message.file && message.media) return true;
  return false;
}

/**
 * A message's file: a picture or a sticker drawn, sound and video with their player, anything else a link that
 * downloads it. One we kept nothing to fetch with, or that WhatsApp no longer has, says so.
 */
function FileView({
  message,
  url,
  thumbUrl,
  onOpen,
  onTranscribe,
  transcribing,
  w,
}: {
  message: WhatsAppMessage;
  url: string;
  thumbUrl?: string;
  onOpen: () => void;
  onTranscribe?: () => void;
  transcribing?: boolean;
  w: WhatsAppWords;
}) {
  const [failed, setFailed] = useState(false);
  const [transcriptOpen, setTranscriptOpen] = useState(true);
  // A photo, video or sound sent as a document shows as what it is (`mediaKindOf`); one this browser can't play is
  // its download again, never "gone": the file is there.
  const asMedia = documentAsMedia(message);
  const gone = failed && !asMedia;
  const kind = (asMedia && failed ? message.kind : mediaKindOf(message)) as keyof typeof KIND_ICONS;
  const name = message.media?.fileName ?? w.kind[kind as keyof WhatsAppWords["kind"]];
  if (message.file && !gone && (kind === "image" || kind === "sticker")) {
    return (
      <button type="button" className="wa-bubble__pic" data-kind={kind} aria-label={w.openPicture} onClick={onOpen}>
        <img src={url} alt={name} loading="lazy" onError={() => setFailed(true)} />
      </button>
    );
  }
  if (message.file && !gone && kind === "audio") {
    return (
      <div className="wa-audio">
        <WhatsAppVoice message={message} url={url} onGone={() => setFailed(true)} />
        {message.body ? (
          <div className="wa-audio__words">
            <div className="wa-audio__words-head">
              <small>{w.audio.transcript}</small>
              <button
                type="button"
                className="wa-audio__toggle"
                aria-expanded={transcriptOpen}
                onClick={() => setTranscriptOpen((open) => !open)}
              >
                {transcriptOpen ? w.audio.hideTranscript : w.audio.showTranscript}
              </button>
            </div>
            {transcriptOpen && <p>{message.body}</p>}
          </div>
        ) : (
          onTranscribe && (
            <Button
              className="wa-audio__tr-btn"
              variant="ghost"
              size="sm"
              icon="note"
              loading={transcribing}
              onClick={onTranscribe}
            >
              {transcribing ? w.audio.transcribing : w.audio.transcribe}
            </Button>
          )
        )}
      </div>
    );
  }
  if (message.file && !gone && kind === "video") {
    // In its own shape (a phone's 9:16 stands tall), played in the bubble with its controls; only its head loads first.
    return (
      // biome-ignore lint/a11y/useMediaCaption: a video someone sent has no captions to offer
      <video
        className="wa-bubble__video"
        src={url}
        poster={message.thumb ? thumbUrl : undefined}
        controls
        playsInline
        preload="metadata"
        onError={() => setFailed(true)}
      />
    );
  }
  const words = (
    <>
      <Icon name={KIND_ICONS[kind]} />
      <span>
        <strong>{name}</strong>
        <small>{gone ? w.fileGone : message.file ? w.fileDownload : w.fileSoon}</small>
      </span>
    </>
  );
  return message.file && !gone ? (
    <a className="wa-bubble__file" href={url} download>
      {words}
    </a>
  ) : (
    <span className="wa-bubble__file">{words}</span>
  );
}

/** One photo or video large, in the viewer. */
function ViewerItem({
  message,
  url,
  thumbUrl,
  w,
}: {
  message: WhatsAppMessage;
  url: string;
  thumbUrl?: string;
  w: WhatsAppWords;
}) {
  if (mediaKindOf(message) === "video") {
    return (
      // biome-ignore lint/a11y/useMediaCaption: a video someone sent has no captions to offer
      <video
        className="wa-picture"
        src={url}
        poster={message.thumb ? thumbUrl : undefined}
        controls
        autoPlay
        playsInline
      />
    );
  }
  return <img className="wa-picture" src={url} alt={message.body || kindName(message.kind, w)} />;
}

/** The conversation's (or dossier's) photos and videos one at a time, with its neighbors a click or arrow key away. */
function Viewer({
  items,
  messageId,
  fileUrlOf,
  thumbUrlOf,
  onShow,
  onClose,
  participants,
  ownPhones,
  w,
}: {
  items: WhatsAppMessage[];
  messageId: string;
  fileUrlOf: (m: WhatsAppMessage) => string;
  thumbUrlOf: (m: WhatsAppMessage) => string;
  onShow: (messageId: string) => void;
  onClose: () => void;
  participants?: readonly WhatsAppParticipantCandidate[];
  ownPhones?: readonly string[];
  w: WhatsAppWords;
}) {
  const found = items.findIndex((m) => m.id === messageId);
  const item = items[found];
  const previous = found > 0 ? items[found - 1] : undefined;
  const next = found >= 0 ? items[found + 1] : undefined;
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      // The arrows seek in a video that has the focus.
      if (event.target instanceof Element && event.target.closest("video")) return;
      const to = event.key === "ArrowLeft" ? previous : event.key === "ArrowRight" ? next : undefined;
      if (!to) return;
      event.preventDefault();
      onShow(to.id);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [previous, next, onShow]);
  if (!item) return null;
  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={kindName(mediaKindOf(item), w)}
      subtitle={items.length > 1 ? w.lightbox.position(found + 1, items.length) : undefined}
      closeLabel={w.connectDialog.close}
      width={960}
    >
      <DialogBody>
        <div className="wa-view">
          {items.length > 1 && (
            <Button
              className="wa-view__step"
              data-side="previous"
              variant="default"
              iconOnly
              icon="chevronLeft"
              aria-label={w.lightbox.previous}
              disabled={!previous}
              onClick={() => previous && onShow(previous.id)}
            />
          )}
          <div className="wa-view__stage">
            <ViewerItem key={item.id} message={item} url={fileUrlOf(item)} thumbUrl={thumbUrlOf(item)} w={w} />
          </div>
          {items.length > 1 && (
            <Button
              className="wa-view__step"
              data-side="next"
              variant="default"
              iconOnly
              icon="chevronRight"
              aria-label={w.lightbox.next}
              disabled={!next}
              onClick={() => next && onShow(next.id)}
            />
          )}
        </div>
        {item.body && (
          <div className="wa-view__caption">
            <BubbleText text={item.body} mentions={item.mentions} participants={participants} ownPhones={ownPhones} />
          </div>
        )}
      </DialogBody>
      <DialogFooter>
        <Button
          variant="default"
          icon="download"
          onClick={() => {
            const link = document.createElement("a");
            link.href = fileUrlOf(item);
            link.download = item.media?.fileName ?? "whatsapp";
            link.click();
          }}
        >
          {w.fileDownload}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}

/**
 * One message as a bubble: ours on the right with its ticks, theirs on the left. `firstOfRun`: the first of its
 * sender's run, the one that says who it is from (a group's sender, who or what sent ours); the ones after it are
 * the same sender's and say only their time.
 */
function Bubble({
  message,
  fileUrl,
  thumbUrl,
  onOpenFile,
  onReply,
  onRetry,
  onDismiss,
  retrying,
  onTranscribe,
  transcribing,
  group,
  firstOfRun,
  answered,
  author,
  participants,
  ownPhones,
  w,
}: {
  message: WhatsAppMessage;
  fileUrl: string;
  thumbUrl?: string;
  onOpenFile: () => void;
  onReply?: () => void;
  onRetry?: () => void;
  onDismiss?: () => void;
  retrying?: boolean;
  onTranscribe?: () => void;
  transcribing?: boolean;
  group: boolean;
  firstOfRun: boolean;
  answered: (Pick<WhatsAppMessage, "kind" | "body"> & { mentions?: WhatsAppMessageMention[] }) | undefined;
  author: string | undefined;
  participants?: readonly WhatsAppParticipantCandidate[];
  ownPhones?: readonly string[];
  w: WhatsAppWords;
}) {
  const { i18n } = useTranslation();
  const file = message.kind !== "text" && message.kind in KIND_ICONS;
  const failed = message.status === "failed";
  const tickStatus: WhatsAppMessageStatus = message.local === "pending" ? "sending" : message.status;
  const tick = message.fromMe ? w.tick[tickStatus] : "";
  const words = Boolean(message.body) && !saidByCard(message);
  // Words alone (a quoted message over them at most): the time may share their last line (`placeTimes`).
  const timeOnLine = words && !file && !message.pix && !failed && message.kind !== "deleted";
  const originTag = message.autoRule
    ? { kind: "auto", label: w.message.autoBadge }
    : message.sentByAgentId
      ? { kind: "ai", label: w.message.aiBadge }
      : message.fromMe && !message.sentByUserId
        ? { kind: "phone", label: w.message.phoneBadge }
        : null;
  return (
    <div className="wa-msg" data-mine={message.fromMe} data-failed={failed || undefined} data-msg-id={message.id}>
      {onReply && (
        <Button
          className="wa-msg__reply"
          variant="ghost"
          size="sm"
          iconOnly
          icon="reply"
          aria-label={w.reply}
          onClick={onReply}
        />
      )}
      <div className="wa-bubble" data-time={timeOnLine ? "under" : undefined}>
        {group && !message.fromMe && firstOfRun && (
          <span className="wa-bubble__who">{message.senderName || showPhone(message.senderPhone) || w.unknown}</span>
        )}
        {answered && (
          <span className="wa-bubble__reply">
            {preview(answered.kind, resolveMentionText(answered.body, answered.mentions, participants, ownPhones), w)}
          </span>
        )}
        {message.pix && <PixCard pix={message.pix} w={w} />}
        {!message.pix && file && message.media && (
          <FileView
            message={message}
            url={fileUrl}
            thumbUrl={thumbUrl}
            onOpen={onOpenFile}
            onTranscribe={onTranscribe}
            transcribing={transcribing}
            w={w}
          />
        )}
        {!message.pix && file && !message.media && (
          <span className="wa-bubble__file">
            <Icon name={KIND_ICONS[message.kind as keyof typeof KIND_ICONS]} />
            <span>
              <strong>{w.kind[message.kind as keyof WhatsAppWords["kind"]]}</strong>
            </span>
          </span>
        )}
        {message.kind === "deleted" && <span className="wa-bubble__gone">{w.kind.deleted}</span>}
        {words && (
          <BubbleText
            text={message.body}
            mentions={message.mentions}
            participants={participants}
            ownPhones={ownPhones}
            room={timeOnLine}
          />
        )}
        {failed && (
          <div className="wa-msg__failed" role="alert">
            <span className="wa-msg__failed-text">
              <Icon name="alert" size={14} />
              <span>{message.errorText || w.message.failed}</span>
            </span>
            {(onRetry || onDismiss) && (
              <span className="wa-msg__failed-actions">
                {onRetry && (
                  <Button variant="default" size="sm" icon="refresh" loading={retrying} onClick={onRetry}>
                    {retrying ? w.message.retrying : w.message.retry}
                  </Button>
                )}
                {onDismiss && (
                  <Button
                    variant="ghost"
                    size="sm"
                    iconOnly
                    icon="close"
                    aria-label={w.message.dismiss}
                    onClick={onDismiss}
                  />
                )}
              </span>
            )}
          </div>
        )}
        <span className="wa-bubble__meta">
          {/* An agent we know by name is its mark and its name: the "IA" tag stays for one we can't name. */}
          {firstOfRun && originTag && !(originTag.kind === "ai" && author) && (
            <span className="wa-bubble__tag" data-kind={originTag.kind}>
              {originTag.label}
            </span>
          )}
          {firstOfRun && message.fromMe && author && (
            <span className="wa-bubble__by" title={w.sentBy(author)}>
              {message.sentByAgentId && !message.autoRule && <Icon name="agent" size={14} label={w.message.aiBadge} />}
              {author}
            </span>
          )}
          <time dateTime={message.at}>{formatTime(i18n.language, message.at)}</time>
          {message.fromMe && (
            <span className="wa-tick" data-status={tickStatus} title={tick} role="img" aria-label={tick}>
              <Icon name={tickIconOf(tickStatus)} size={16} />
            </span>
          )}
        </span>
      </div>
    </div>
  );
}

/** Imperative bridge into the active conversation's composer leaf so typing never re-renders chats or bubbles. */
interface WhatsAppComposerHandle {
  insertText: (inserted: string) => void;
  addFiles: (picked: File[]) => void;
  setQuote: (message: WhatsAppMessage) => void;
  focus: () => void;
  openPix: () => void;
}

/** Leaf composer for the open WhatsApp conversation: owns draft text, files, mentions, quote and Pix drawer state. */
function WhatsAppComposer({
  account,
  chat,
  chatId,
  connected,
  onMeta,
  canRetry,
  participants,
  ownPhones,
  latestInboundId,
  composerRef,
  w,
}: {
  account: WhatsAppAccount;
  chat: WhatsAppChat | undefined;
  chatId: string;
  connected: boolean;
  onMeta: boolean;
  canRetry: boolean;
  participants: readonly WhatsAppParticipantCandidate[];
  ownPhones: readonly string[];
  latestInboundId: string | null;
  composerRef: RefObject<WhatsAppComposerHandle | null>;
  w: WhatsAppWords;
}) {
  const { t, i18n } = useTranslation();
  const { org, me } = useOrg();
  const api = useApi();
  const dir = useDirectory(org.id);
  const say = useWhatsAppError();
  const toast = useToast();
  const send = useSendWhatsApp(org.id, account.id, { formatError: say });
  const suggestReply = useSuggestWhatsAppReply(org.id, account.id);
  const handoffChat = useHandoffWhatsAppChat(org.id, account.id);
  const sendFile = useSendWhatsAppFile(org.id, account.id);
  const sendDriveFile = useSendWhatsAppDriveFile(org.id, account.id);
  const sendMessageFile = useSendWhatsAppMessageFile(org.id, account.id);
  const sendSticker = useSendWhatsAppSticker(org.id, account.id);
  const emoji = useEmojiLabels();
  const [text, setText] = useState("");
  const [showPixBar, setShowPixBar] = useState(false);
  const [files, setFiles] = useState<Pending[]>([]);
  const [pickedMentions, setPickedMentions] = useState<PickedWhatsAppMention[]>([]);
  const [target, setTarget] = useState<ComposerTarget | null>(null);
  const [sending, setSending] = useState(false);
  const [quote, setQuote] = useState<WhatsAppMessage | null>(null);
  const box = useRef<HTMLTextAreaElement>(null);
  const mountedRef = useRef(true);
  const textRef = useRef(text);
  useLayoutEffect(() => {
    textRef.current = text;
  }, [text]);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const canDriveFiles = Boolean(api.whatsapp?.sendDriveFile && api.artifacts?.page);
  const canWaFiles = Boolean(api.whatsapp?.accountFiles && api.whatsapp?.sendMessageFile);
  const canCallAgent = Boolean(api.whatsapp?.suggestReply);
  const canHandoff = Boolean(api.whatsapp?.handoff);
  const quickReplies = useWhatsAppQuickReplies(
    org.id,
    account.id,
    account.status === "connected" && Boolean(api.whatsapp?.quickReplies),
  );
  const addFiles = useCallback(
    (picked: File[]) => {
      const fit = picked.filter((file) => file.size > 0 && file.size <= FILE_MAX);
      if (fit.length < picked.length) toast.show(w.fileTooLarge, "error");
      setFiles((list) =>
        [
          ...list,
          ...fit.map(
            (file): Pending => ({
              kind: "local",
              key: `${file.name}:${file.size}:${file.lastModified}:${Math.random()}`,
              file,
              preview: file.type.startsWith("image/") ? URL.createObjectURL(file) : undefined,
            }),
          ),
        ].slice(0, FILES_MAX),
      );
    },
    [toast, w.fileTooLarge],
  );
  const attachRemoteFile = useCallback((item: Extract<Pending, { kind: "drive" | "whatsapp" }>) => {
    setFiles((list) => {
      if (list.some((existing) => existing.key === item.key)) return list;
      return [...list, item].slice(0, FILES_MAX);
    });
  }, []);
  const dropFile = (key: string) =>
    setFiles((list) => {
      const gone = list.find((f) => f.key === key);
      if (gone?.kind === "local" && gone.preview) URL.revokeObjectURL(gone.preview);
      return list.filter((f) => f.key !== key);
    });
  const typing = useWhatsAppTyping(org.id, account.id, chatId);

  useImperativeHandle(
    composerRef,
    () => ({
      insertText: (inserted) => setText((prev) => (prev.trim() ? `${prev.trimEnd()}\n${inserted}` : inserted)),
      addFiles,
      setQuote: (message) => {
        setQuote(message);
        box.current?.focus();
      },
      focus: () => box.current?.focus(),
      openPix: () => setShowPixBar(true),
    }),
    [addFiles],
  );

  // Live server-side file search when typing [[query or @query so large workspaces (>50 files) are fully searchable.
  const activeFileQuery = useMemo(() => {
    const linkMatch = /\[\[([^\]\n[]{2,80})$/.exec(text);
    if (linkMatch?.[1]) return linkMatch[1].trim();
    const atMatch = /(?:^|[\s(])@([\p{L}\p{N}_-]{2,32})$/u.exec(text);
    return atMatch?.[1]?.trim() ?? "";
  }, [text]);
  const [debouncedFileQ, setDebouncedFileQ] = useState("");
  useEffect(() => {
    if (!activeFileQuery) {
      setDebouncedFileQ("");
      return;
    }
    const timer = window.setTimeout(() => setDebouncedFileQ(activeFileQuery), 200);
    return () => window.clearTimeout(timer);
  }, [activeFileQuery]);
  const driveFilesQuery = useArtifacts(org.id, {}, connected && canDriveFiles);
  const driveSearchFilters = useMemo(() => (debouncedFileQ ? { q: debouncedFileQ } : {}), [debouncedFileQ]);
  const driveSearchQuery = useArtifacts(
    org.id,
    driveSearchFilters,
    connected && canDriveFiles && debouncedFileQ.length >= 2,
  );
  const waFilesQuery = useWhatsAppAccountFiles(org.id, account.id, {
    limit: 60,
    enabled: connected && canWaFiles,
  });
  const waFilesSearchQuery = useWhatsAppAccountFiles(org.id, account.id, {
    q: debouncedFileQ,
    limit: 40,
    enabled: connected && canWaFiles && debouncedFileQ.length >= 2,
  });

  // Unified searchable workspace files (Drive + Doug chat attachments) and WhatsApp conversation attachments.
  const searchableFiles = useMemo(() => {
    type Entry = {
      key: string;
      label: string;
      description: string;
      icon: IconName;
      hay: string;
      pending: Extract<Pending, { kind: "drive" | "whatsapp" }>;
    };
    const entries: Entry[] = [];
    const seenKeys = new Set<string>();
    if (canDriveFiles) {
      const mergedDrive = [...(driveSearchQuery.artifacts ?? []), ...(driveFilesQuery.artifacts ?? [])];
      for (const art of mergedDrive) {
        if (art.kind === "block" || art.kind === "poll" || art.kind === "choices") continue;
        const key = `wa-drive:${art.id}`;
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);
        const icon = artifactFileIcon(art.kind);
        const label = art.title || w.doc.file;
        const detail = clockAt(i18n.language, art.updatedAt);
        entries.push({
          key,
          label,
          description: `${w.mentions.driveSource} · ${detail}`,
          icon,
          hay: fold(label),
          pending: {
            kind: "drive",
            key: `drive:${art.id}`,
            artifactId: art.id,
            name: label,
            icon,
            detail: w.mentions.driveSource,
          },
        });
      }
    }
    if (canWaFiles) {
      const mergedWa = [...(waFilesSearchQuery.data?.items ?? []), ...(waFilesQuery.data?.items ?? [])];
      for (const item of mergedWa) {
        const key = `wa-msgfile:${item.messageId}`;
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);
        const icon = waAttachmentIcon(item.kind);
        const label = item.fileName || item.caption || kindName(item.kind, w);
        const source = w.mentions.chatSource(item.chatName);
        entries.push({
          key,
          label,
          description: `${source} · ${clockAt(i18n.language, item.at)}`,
          icon,
          hay: fold(`${label} ${item.caption} ${item.chatName} ${item.mimeType}`),
          pending: {
            kind: "whatsapp",
            key: `wa:${item.messageId}`,
            sourceMessageId: item.messageId,
            name: label,
            icon,
            detail: source,
          },
        });
      }
    }
    return entries;
  }, [
    canDriveFiles,
    canWaFiles,
    driveFilesQuery.artifacts,
    driveSearchQuery.artifacts,
    waFilesQuery.data?.items,
    waFilesSearchQuery.data?.items,
    i18n.language,
    w,
  ]);

  const fileSuggestions = useCallback(
    (queryText: string, limit: number, group?: string): ComposerSuggestion[] => {
      const q = fold(queryText.trim());
      return searchableFiles
        .filter((entry) => !q || entry.hay.includes(q))
        .slice(0, limit)
        .map((entry) => ({
          key: entry.key,
          insert: entry.label,
          label: entry.label,
          description: entry.description,
          leading: <Icon name={entry.icon} size={16} />,
          group,
          consume: true,
        }));
    },
    [searchableFiles],
  );

  const fileByKey = useMemo(() => new Map(searchableFiles.map((e) => [e.key, e.pending])), [searchableFiles]);

  const mentionsConfig = useMemo<ComposerMentions | undefined>(() => {
    if (!connected) return undefined;
    const participantMap = new Map<string, WhatsAppParticipantCandidate>();
    const agentMap = new Map(dir.agents.filter(canTalk).map((a) => [`wa-agent:${a.id}`, a]));
    const memberMap = new Map(
      dir.members.filter((m) => m.userId !== me.user.id).map((m) => [`wa-member:${m.userId}`, m]),
    );
    for (const p of participants) participantMap.set(`wa-p:${p.jid}`, p);

    return {
      listLabel: w.mentions.listLabel,
      search: (queryText: string): ComposerSuggestion[] => {
        const q = fold(queryText.trim());
        const out: ComposerSuggestion[] = [];

        if (chat?.group && participants.length > 0) {
          const ownJid = account.phone ? `${account.phone}@s.whatsapp.net` : null;
          const groupRows = participants
            .filter((p) => !ownJid || p.jid !== ownJid)
            .map((p) => {
              const phoneText = p.phone ? showPhone(p.phone) : "";
              const label = p.name || phoneText || jidUserOf(p.jid);
              const desc = [p.name && phoneText ? phoneText : null, p.isAdmin ? w.mentions.admin : null]
                .filter(Boolean)
                .join(" · ");
              const hay = fold(`${p.name} ${p.phone ?? ""} ${phoneText} ${jidUserOf(p.jid)}`);
              const rank = fold(label).startsWith(q) || (p.phone?.startsWith(q) ?? false) ? 0 : 1;
              return { p, label, desc, hay, rank };
            })
            .filter((row) => !q || row.hay.includes(q))
            .sort((a, b) => a.rank - b.rank || a.label.localeCompare(b.label))
            .slice(0, 40);
          for (const row of groupRows) {
            out.push({
              key: `wa-p:${row.p.jid}`,
              insert: row.label,
              label: row.label,
              description: row.desc || undefined,
              leading: <Avatar kind="person" size="sm" name={row.label} />,
              group: w.mentions.participants,
            });
          }
        }

        if (canCallAgent) {
          const agentRows = [...agentMap.values()]
            .map((a) => ({
              a,
              hay: fold(`${a.name} ${a.handle} ${a.role ?? ""}`),
              rank: fold(a.name).startsWith(q) || fold(a.handle).startsWith(q) ? 0 : 1,
            }))
            .filter((row) => !q || row.hay.includes(q))
            .sort((a, b) => a.rank - b.rank || a.a.name.localeCompare(b.a.name))
            .slice(0, 20);
          for (const { a } of agentRows) {
            out.push({
              key: `wa-agent:${a.id}`,
              insert: a.handle,
              label: shownName(a.name),
              description: [`@${a.handle}`, a.role ? t("issues.agentRole", { role: a.role }) : null]
                .filter(Boolean)
                .join(" · "),
              leading: <AgentAvatar agentId={a.id} size="sm" name={a.name} />,
              group: w.mentions.agents,
              consume: true,
            });
          }
        }

        if (canHandoff) {
          const onNumber = new Set(account.people);
          const memberRows = [...memberMap.values()]
            .filter((m) => onNumber.has(m.userId) || account.manage)
            .map((m) => ({
              m,
              here: onNumber.has(m.userId),
              hay: fold(`${m.name} ${m.handle} ${m.email}`),
              rank: fold(m.name).startsWith(q) || fold(m.handle).startsWith(q) ? 0 : 1,
            }))
            .filter((row) => !q || row.hay.includes(q))
            .sort((a, b) => Number(b.here) - Number(a.here) || a.rank - b.rank || a.m.name.localeCompare(b.m.name))
            .slice(0, 20);
          for (const { m, here } of memberRows) {
            out.push({
              key: `wa-member:${m.userId}`,
              insert: m.handle,
              label: m.name,
              description: `@${m.handle}`,
              leading: <Avatar kind="person" size="sm" name={m.name} imageUrl={m.image} />,
              note: here ? undefined : w.mentions.notOnNumber,
              group: w.mentions.team,
              consume: true,
            });
          }
        }

        if (canDriveFiles || canWaFiles) {
          out.push(...fileSuggestions(queryText, q ? 20 : 8, w.mentions.files));
        }

        return out;
      },
      onPick: (item: ComposerSuggestion) => {
        const participant = participantMap.get(item.key);
        if (participant) {
          setPickedMentions((prev) =>
            prev.some((p) => p.token === item.insert && p.jid === participant.jid)
              ? prev
              : [...prev, { token: item.insert, jid: participant.jid }],
          );
          return;
        }
        const pickedAgent = agentMap.get(item.key);
        if (pickedAgent) {
          setTarget({ kind: "agent", id: pickedAgent.id, name: pickedAgent.name, handle: pickedAgent.handle });
          typing.stopped();
          return;
        }
        const pickedMember = memberMap.get(item.key);
        if (pickedMember) {
          setTarget({
            kind: "person",
            userId: pickedMember.userId,
            name: pickedMember.name,
            handle: pickedMember.handle,
            image: pickedMember.image,
          });
          typing.stopped();
          return;
        }
        const pickedFile = fileByKey.get(item.key);
        if (pickedFile) {
          attachRemoteFile(pickedFile);
        }
      },
    };
  }, [
    connected,
    dir.agents,
    dir.members,
    me.user.id,
    participants,
    chat?.group,
    account.phone,
    account.people,
    account.manage,
    canCallAgent,
    canHandoff,
    canDriveFiles,
    canWaFiles,
    fileSuggestions,
    fileByKey,
    attachRemoteFile,
    typing,
    t,
    w,
  ]);

  const linksConfig = useMemo<ComposerMentions | undefined>(() => {
    if (!connected || (!canDriveFiles && !canWaFiles)) return undefined;
    return {
      listLabel: w.mentions.filesListLabel,
      search: (queryText: string) => fileSuggestions(queryText, 30),
      onPick: (item: ComposerSuggestion) => {
        const pickedFile = fileByKey.get(item.key);
        if (pickedFile) attachRemoteFile(pickedFile);
      },
    };
  }, [connected, canDriveFiles, canWaFiles, w.mentions.filesListLabel, fileSuggestions, fileByKey, attachRemoteFile]);

  const sendTargetAction = async (capturedTarget: ComposerTarget, noteText: string | undefined) => {
    if (capturedTarget.kind === "agent") {
      await suggestReply.mutateAsync({
        chatId,
        kind: "reply",
        direction: noteText,
        save: true,
        agentId: capturedTarget.id,
      });
      toast.show(w.mentions.askAgentDone(capturedTarget.name));
    } else {
      await handoffChat.mutateAsync({
        chatId,
        toUserId: capturedTarget.userId,
        note: noteText,
      });
      toast.show(w.mentions.handoffDone(capturedTarget.name));
    }
  };

  const sendPendingBatch = async (
    filesToSend: Pending[],
    initialCaption: string,
    initialReplyToId: string | null,
    initialMentions: string[],
  ) => {
    let caption = initialCaption;
    let replyToId = initialReplyToId;
    let mentions = initialMentions;
    for (const pending of filesToSend) {
      if (pending.kind === "local") {
        await sendFile.mutateAsync({
          chatId,
          file: pending.file,
          fileName: pending.file.name,
          caption,
          replyToId,
          ...(mentions.length > 0 ? { mentions } : {}),
        });
      } else if (pending.kind === "drive") {
        await sendDriveFile.mutateAsync({
          chatId,
          artifactId: pending.artifactId,
          ...(caption ? { caption } : {}),
          replyToId,
          ...(mentions.length > 0 ? { mentions } : {}),
        });
      } else {
        await sendMessageFile.mutateAsync({
          chatId,
          sourceMessageId: pending.sourceMessageId,
          ...(caption ? { caption } : {}),
          replyToId,
          ...(mentions.length > 0 ? { mentions } : {}),
        });
      }
      caption = "";
      replyToId = null;
      mentions = [];
      if (mountedRef.current) {
        setQuote(null);
        dropFile(pending.key);
      }
    }
  };

  /** The files go one after the other, the words as the first one's caption; with no file, the words alone. */
  const submit = async (body: string) => {
    if (!connected) return;
    if (target) {
      if (sending) return;
      const capturedTarget = target;
      const submittedText = textRef.current;
      const noteText = body.trim() || undefined;
      setSending(true);
      let ok = false;
      try {
        await sendTargetAction(capturedTarget, noteText);
        ok = true;
      } catch (e) {
        toast.show(say(e), "error");
      }
      if (ok && mountedRef.current) {
        setTarget(null);
        if (textRef.current === submittedText) setText("");
        setPickedMentions([]);
      }
      if (mountedRef.current) setSending(false);
      return;
    }
    if (!body && files.length === 0) return;
    // Enter on a shortcut writes its reply, to be read and sent: the customer never gets "/price".
    const typed = files.length === 0 ? quickReplyFor(body, quickReplies.data?.replies ?? [], account.id) : null;
    if (typed) {
      setText(fillQuickReply(typed.body, chat));
      return;
    }
    const compiled = chat?.group
      ? compileWhatsAppMentions(body, pickedMentions, participants)
      : { text: body, mentions: [] };
    if (files.length === 0) {
      // Text-only send: clear composer immediately and queue optimistically without blocking subsequent typing/sends.
      const capturedQuote = quote;
      const capturedReplyToId = capturedQuote?.id ?? null;
      setText("");
      setPickedMentions([]);
      setQuote(null);
      typing.stopped();
      void send
        .mutateAsync({
          chatId,
          text: compiled.text,
          replyToId: capturedReplyToId,
          quote: capturedQuote ? quoteOfMessage(capturedQuote) : null,
          ...(compiled.mentions.length > 0 ? { mentions: compiled.mentions } : {}),
          ...(canRetry ? { keepFailed: true } : {}),
        })
        .then(
          (res) => {
            if (res?.failed) toast.show(res.error || w.message.failed, "error");
          },
          (e) => {
            toast.show(say(e), "error");
          },
        );
      return;
    }
    if (sending) return;
    const submittedText = textRef.current;
    const filesToSend = files;
    const initialReplyToId = quote?.id ?? null;
    setSending(true);
    let ok = false;
    try {
      await sendPendingBatch(filesToSend, compiled.text, initialReplyToId, compiled.mentions);
      ok = true;
    } catch (e) {
      toast.show(say(e), "error");
    }
    if (ok && mountedRef.current) {
      if (textRef.current === submittedText) setText("");
      setPickedMentions([]);
      setQuote(null);
      typing.stopped();
    }
    if (mountedRef.current) setSending(false);
  };
  const voice: ComposerVoice | undefined = connected
    ? {
        scope: chatId,
        onRecording: () => typing.recording(),
        onTake: ({ blob }) => {
          typing.stopped();
          const fileName = blob.type.startsWith("audio/ogg")
            ? "voice.ogg"
            : blob.type.startsWith("audio/webm")
              ? "voice.webm"
              : "voice.m4a";
          sendFile.mutate(
            { chatId, file: blob, fileName, voice: true, replyToId: quote?.id ?? null },
            { onError: (e) => toast.show(say(e), "error") },
          );
          setQuote(null);
        },
        onNotice: (notice: VoiceNotice) =>
          toast.show(
            t(notice === "blocked" ? "voice.blockedWeb" : `voice.${notice}`),
            notice === "deleted" ? undefined : "error",
          ),
        labels: voiceLabels(t),
      }
    : undefined;

  const extras = useComposerExtras({
    account,
    chat,
    chatId,
    text,
    onChangeText: (value) => {
      setText(value);
      box.current?.focus();
    },
    connected,
    showPixBar,
    onShowPixBarChange: setShowPixBar,
    w,
  });

  return (
    <footer className="wa-conv__foot">
      {chat?.suggestion && (
        <SuggestionCard
          account={account}
          chat={chat}
          chatId={chatId}
          latestInboundId={latestInboundId}
          connected={connected}
          canRetry={canRetry}
          onEdit={(value) => {
            setText(value);
            box.current?.focus();
          }}
          w={w}
        />
      )}
      {extras.panels}
      <Composer
        id={`wa-composer-${chatId}`}
        textareaRef={box}
        value={text}
        onChange={(value) => {
          setText(value);
          if (!value) setPickedMentions([]);
          // The other side sees "typing…" while there are words here, as in WhatsApp's own apps (not for internal team/agent calls).
          if (!target && value.trim()) typing.typing();
          else typing.stopped();
        }}
        onSend={(body) => void submit(body)}
        label={w.composer.placeholder}
        placeholder={
          !connected
            ? w.composer.offline
            : target?.kind === "agent"
              ? w.mentions.askAgentPlaceholder(target.name)
              : target?.kind === "person"
                ? w.mentions.handoffPlaceholder(target.name)
                : w.composer.placeholder
        }
        sendLabel={w.composer.send}
        attachLabel={w.composer.attach}
        mentions={mentionsConfig}
        links={linksConfig}
        plusItems={extras.plusItems}
        tool={extras.tool}
        onFiles={connected ? addFiles : undefined}
        emoji={{ ...emoji, button: w.stickers.button }}
        pickerLabels={{ dialog: w.stickers.button, tabs: w.stickers.tabs }}
        pickerTabs={
          connected && !onMeta
            ? [
                {
                  id: "wa-stickers",
                  label: w.stickers.tab,
                  render: ({ close }) => (
                    <StickerTab
                      accountId={account.id}
                      w={w}
                      onPick={(messageId) => {
                        close();
                        sendSticker.mutate({ chatId, messageId }, { onError: (e) => toast.show(say(e), "error") });
                      }}
                    />
                  ),
                },
              ]
            : undefined
        }
        voice={voice}
        disabled={!connected}
        canSendEmpty={files.length > 0 || target !== null}
        sendBlocked={sending}
        header={
          target || quote ? (
            <div className="wa-composer-head">
              {target && (
                <div className="wa-target" data-kind={target.kind}>
                  {target.kind === "agent" ? (
                    <AgentAvatar agentId={target.id} size="sm" name={target.name} />
                  ) : (
                    <Avatar kind="person" size="sm" name={target.name} imageUrl={target.image} />
                  )}
                  <span className="wa-target__label">
                    {target.kind === "agent" ? w.mentions.askAgent(target.name) : w.mentions.handoffPerson(target.name)}
                  </span>
                  <Button
                    variant="ghost"
                    size="sm"
                    iconOnly
                    icon="close"
                    aria-label={w.mentions.cancelCall}
                    onClick={() => setTarget(null)}
                  />
                </div>
              )}
              {quote && !target && (
                <div className="wa-quote">
                  <Icon name="reply" size={16} />
                  <span className="wa-quote__words">
                    {preview(quote.kind, resolveMentionText(quote.body, quote.mentions, participants, ownPhones), w)}
                  </span>
                  <Button
                    variant="ghost"
                    size="sm"
                    iconOnly
                    icon="close"
                    aria-label={w.cancelReply}
                    onClick={() => setQuote(null)}
                  />
                </div>
              )}
            </div>
          ) : undefined
        }
        attachments={composerAttachments(
          t,
          files,
          setFiles,
          (pending) => {
            const name = pending.kind === "local" ? pending.file.name : pending.name;
            return {
              name,
              ...(pending.kind === "local"
                ? { preview: pending.preview, detail: formatBytes(i18n.language, pending.file.size) }
                : { icon: pending.icon, detail: pending.detail }),
              status: sending ? "uploading" : "done",
              removeLabel: w.removeFile(name),
              onRemove: () => dropFile(pending.key),
            };
          },
          sending,
        )}
      />
    </footer>
  );
}

/** A conversation: its header, its messages from the oldest down, and where to write. */
const Conversation = memo(function Conversation({
  account,
  chatId,
  composerRef,
  dossierOpen,
  onToggleDossier,
  crmOpen,
  onToggleCrm,
  onBack,
  w,
}: {
  account: WhatsAppAccount;
  chatId: string;
  composerRef: RefObject<WhatsAppComposerHandle | null>;
  dossierOpen: boolean;
  onToggleDossier: () => void;
  crmOpen: boolean;
  onToggleCrm: () => void;
  onBack: () => void;
  w: WhatsAppWords;
}) {
  const { t, i18n } = useTranslation();
  const { org } = useOrg();
  const api = useApi();
  const dir = useDirectory(org.id);
  const say = useWhatsAppError();
  const toast = useToast();
  const query = useWhatsAppMessages(org.id, account.id, chatId);
  const retryLocal = useRetryLocalWhatsAppMessage(org.id, account.id, { formatError: say });
  const dismissLocal = useDismissLocalWhatsAppMessage(org.id, account.id);
  const setAgent = useWhatsAppChatAgent(org.id, account.id);
  const setMeta = useUpdateWhatsAppChatMeta(org.id, account.id);
  const [confirmIgnore, setConfirmIgnore] = useState(false);
  const setIgnored = (ignored: boolean) =>
    setMeta.mutate(
      { chatId, ignored },
      {
        onSuccess: () => setConfirmIgnore(false),
        onError: (e) => toast.show(say(e), "error"),
      },
    );
  const older = useWhatsAppOlderHistory(org.id, account.id);
  const read = useReadWhatsAppChat(org.id, account.id);
  const retryMessage = useRetryWhatsAppMessage(org.id, account.id);
  const transcribeMessage = useTranscribeWhatsAppMessage(org.id, account.id);
  const [dropping, setDropping] = useState(false);
  const [viewingId, setViewingId] = useState<string | null>(null);
  const canRetry = Boolean(api.whatsapp?.retryMessage);
  const canTranscribe = Boolean(api.whatsapp?.transcribeMessage);
  /** Meta's Cloud API takes no message back, sends none of these stickers and has no phone to ask for older ones. */
  const onMeta = account.provider === "meta";
  const scroller = useRef<HTMLDivElement>(null);
  /** The person is reading the latest messages (not scrolled up into the past). */
  const stuck = useRef(true);
  const chat = query.data?.pages[0]?.chat;
  // Pages come the latest first: the screen reads from the oldest down.
  const messages = useMemo(
    () => (query.data?.pages.flatMap((page) => page.messages) ?? []).slice().reverse(),
    [query.data],
  );
  const byId = useMemo(() => new Map(messages.map((m) => [m.id, m])), [messages]);
  const gallery = useMemo(
    () => messages.filter((m) => (mediaKindOf(m) === "image" || mediaKindOf(m) === "video") && m.file),
    [messages],
  );
  const latestInboundId = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i];
      if (m && !m.fromMe && m.status !== "failed") return m.id;
    }
    return null;
  }, [messages]);
  const lastMessage = messages.at(-1);
  const last = lastMessage ? whatsappMessageKey(lastMessage) : undefined;
  // The latest message stays in sight when the conversation opens and when one arrives.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the newest message's id is what moves the list
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    stuck.current = true;
    el.scrollTop = el.scrollHeight;
  }, [last, chatId]);
  // While the person is at the bottom it stays there through whatever changes the heights after a message is drawn:
  // the composer growing, a picture's box, the window. Scrolling up to read lets go of it.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the list is only there once the messages are, so it is watched again then
  useEffect(() => {
    const el = scroller.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const pin = () => {
      if (stuck.current) el.scrollTop = el.scrollHeight;
    };
    const watch = new ResizeObserver(pin);
    watch.observe(el);
    if (el.firstElementChild) watch.observe(el.firstElementChild);
    const onScroll = () => {
      stuck.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      watch.disconnect();
      el.removeEventListener("scroll", onScroll);
    };
  }, [chatId, query.isPending]);
  // Opening it, or a message arriving while it is open, is reading it.
  const unread = chat?.unread ?? 0;
  const markRead = read.mutate;
  // Only while the tab shows: what arrives behind another one stays unread, and its notice reaches the person.
  const visible = usePageVisible();
  useEffect(() => {
    if (unread > 0 && visible) markRead(chatId);
  }, [unread, chatId, markRead, visible]);
  // On screen, it raises no notice on the island: its messages already show here.
  useEffect(() => holdOnScreen({ channelId: chatId, threadId: null }), [chatId]);

  const connected = account.status === "connected";
  const groupInfo = useWhatsAppGroupInfo(org.id, chat?.group ? chatId : null, Boolean(chat?.group && connected));

  // Group participants for @ autocomplete and bubble mention name resolution: gateway list enriched with senders seen here.
  const participants = useMemo<WhatsAppParticipantCandidate[]>(() => {
    if (!chat?.group) return [];
    const byJid = new Map<string, WhatsAppParticipantCandidate>();
    for (const p of groupInfo.data?.participants ?? []) {
      const name = p.name || p.member?.name || "";
      byJid.set(p.jid, {
        jid: p.jid,
        lid: p.lid,
        phone: p.phone,
        name,
        isAdmin: p.isAdmin || p.isSuperAdmin,
      });
    }
    for (const m of messages) {
      if (m.fromMe || !m.senderPhone) continue;
      const jid = `${m.senderPhone}@s.whatsapp.net`;
      const existing = byJid.get(jid);
      if (existing) {
        if (!existing.name && m.senderName) existing.name = m.senderName;
      } else {
        byJid.set(jid, { jid, phone: m.senderPhone, name: m.senderName });
      }
    }
    return [...byJid.values()];
  }, [chat?.group, groupInfo.data?.participants, messages]);

  const ownPhones = useMemo(() => (account.phone ? [account.phone] : []), [account.phone]);

  /** A file dragged over the conversation, anywhere in it, is one to send. */
  const onDrop = (event: DragEvent) => {
    if (!connected || event.dataTransfer.files.length === 0) return;
    event.preventDefault();
    setDropping(false);
    composerRef.current?.addFiles([...event.dataTransfer.files]);
  };

  const autopilot = useGroupAutopilot(chatId, Boolean(chat?.group && !chat.ignored));
  // The bubbles' times find their place once the messages are drawn, and again when the column's width or the fonts
  // change what fits on a line.
  const bubbles = useRef<HTMLDivElement>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: the messages are what is drawn in the list
  useLayoutEffect(() => {
    const list = bubbles.current;
    if (!list) return;
    placeTimes(list);
    let live = true;
    void document.fonts?.ready.then(() => {
      if (live && list.isConnected) placeTimes(list);
    });
    if (typeof ResizeObserver === "undefined") {
      return () => {
        live = false;
      };
    }
    let width = list.clientWidth;
    const watch = new ResizeObserver(() => {
      if (list.clientWidth === width) return;
      width = list.clientWidth;
      placeTimes(list);
    });
    watch.observe(list);
    return () => {
      live = false;
      watch.disconnect();
    };
  }, [messages, chat?.group, dir.agentById, dir.memberById]);

  const isGroup = chat?.group ?? false;
  const decoratedMessages = useMemo(() => {
    let day = "";
    let sender = "";
    const out: { message: WhatsAppMessage; label: string; divider: boolean; firstOfRun: boolean }[] = [];
    for (const message of messages) {
      const label = dayLabel(t, i18n.language, message.at);
      const divider = label !== day;
      day = label;
      // A run is one sender's messages in a row, within a day (the same rule as the phone's).
      const from = whatsappSender(message, isGroup);
      const firstOfRun = divider || from !== sender;
      sender = from;
      out.push({ message, label, divider, firstOfRun });
    }
    return out;
  }, [messages, isGroup, t, i18n.language]);

  if (query.isError && !query.data) return <ErrorState error={query.error} onRetry={() => void query.refetch()} />;
  const title = chat ? chatTitle(chat, w) : "";
  const ignoreLabel = chat?.group ? w.ignore.group : w.ignore.chat;
  // The agent's own quiet time counts a pause in; a pause kept after it passed says nothing any more.
  const pauseUntil = chat?.agentQuietUntil || chat?.pausedUntil || null;
  /** A server that knows a timed pause says so on every conversation; one that doesn't would turn the agent off. */
  const canPause = chat?.pausedUntil !== undefined;
  const suggestMode = account.agentMode === "suggest";
  const handoffLabel = !chat?.agent
    ? ""
    : chat.agent === "on"
      ? suggestMode
        ? w.handoff.suggesting
        : w.handoff.active
      : chat.agent === "quiet"
        ? pauseUntil
          ? w.handoff.pausedUntil(formatTime(i18n.language, pauseUntil))
          : w.handoff.active
        : chat.agent === "person"
          ? w.agent.yourTurn
          : w.handoff.off;
  // Under a person's name, their number. How the agent stands here is said once, on its button at the header's end.
  const phoneLine = chat && !chat.group && chat.name && chat.phone ? showPhone(chat.phone) : "";
  /** The header's name has a line under it: the face then lines up with the name, else it centers on it. */
  const twoLines = Boolean(phoneLine);
  const face = chat && (
    <Avatar name={title} size="md" imageUrl={whatsappPhotoUrl(org.id, account.id, chat) ?? undefined} />
  );
  const viewerItems = viewingId
    ? gallery.some((m) => m.id === viewingId)
      ? gallery
      : messages.filter((m) => m.id === viewingId)
    : [];
  return (
    <div className="wa-conv-split">
      <section
        className="wa-conv"
        aria-label={title}
        onDragOver={(event) => {
          if (!connected || !event.dataTransfer.types.includes("Files")) return;
          event.preventDefault();
          setDropping(true);
        }}
        onDragLeave={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDropping(false);
        }}
        onDrop={onDrop}
      >
        <header className="wa-conv__head">
          <Button
            className="wa-conv__back"
            variant="ghost"
            size="sm"
            iconOnly
            icon="chevronLeft"
            aria-label={w.back}
            onClick={onBack}
          />
          {twoLines ? (
            <span className="wa-conv__face ac-faceline">
              {face}
              <span className="wa-conv__who">
                <strong className="wa-conv__name ac-captop">{title}</strong>
                <span className="wa-conv__phone">{phoneLine}</span>
              </span>
            </span>
          ) : (
            // A name alone is the kit's MediaRow: its first line on the face's middle however many lines it takes.
            <span className={face ? "wa-conv__face ac-mediarow" : "wa-conv__face"}>
              {face && <span className="ac-mediarow__face">{face}</span>}
              <strong className={face ? "wa-conv__name ac-mediarow__head" : "wa-conv__name"}>{title}</strong>
            </span>
          )}
          <div className="wa-conv__actions">
            {chat && !chat.group && (
              <Button
                size="sm"
                variant={crmOpen ? "default" : "ghost"}
                icon="person"
                aria-pressed={crmOpen}
                onClick={onToggleCrm}
              >
                {t("crm.whatsappPanel.title")}
              </Button>
            )}
            {autopilot && !chat?.agent && (
              // A number with no agent has no agent's button to hold it: the group's autopilot keeps its own.
              <Button
                size="sm"
                variant="ghost"
                icon="agent"
                aria-label={`${autopilot.name}: ${autopilot.state}`}
                onClick={autopilot.open}
              >
                {autopilot.state}
              </Button>
            )}
            {chat?.agent && (
              <Menu
                align="end"
                label={w.handoff.menuLabel}
                trigger={
                  <Button
                    className="wa-conv__handoff"
                    data-state={chat.agent}
                    // Answering is the usual: quiet. What isn't (a pause, off, a person's turn) stands out.
                    variant={chat.agent === "on" ? "ghost" : "default"}
                    size="sm"
                    icon={
                      chat.agent === "on"
                        ? "agent"
                        : chat.agent === "quiet"
                          ? "pause"
                          : chat.agent === "person"
                            ? "waiting"
                            : "power"
                    }
                    aria-label={w.agent.label}
                    disabled={setAgent.isPending}
                  >
                    <span className="wa-conv__handoff-label">{handoffLabel}</span>
                    <Icon name="chevronDown" size={14} />
                  </Button>
                }
              >
                {canPause && (
                  <>
                    <MenuItem
                      icon="clock"
                      onSelect={() =>
                        setAgent.mutate(
                          { chatId, on: false, pauseMinutes: 60 },
                          {
                            onSuccess: (res) => {
                              const until = res.pausedUntil ? formatTime(i18n.language, res.pausedUntil) : "1h";
                              toast.show(w.handoff.pausedToast(until));
                            },
                            onError: (e) => toast.show(say(e), "error"),
                          },
                        )
                      }
                    >
                      {w.handoff.pause1h}
                    </MenuItem>
                    <MenuItem
                      icon="clock"
                      onSelect={() =>
                        setAgent.mutate(
                          { chatId, on: false, pauseMinutes: 720 },
                          {
                            onSuccess: (res) => {
                              const until = res.pausedUntil ? formatTime(i18n.language, res.pausedUntil) : "12h";
                              toast.show(w.handoff.pausedToast(until));
                            },
                            onError: (e) => toast.show(say(e), "error"),
                          },
                        )
                      }
                    >
                      {w.handoff.pause12h}
                    </MenuItem>
                  </>
                )}
                <MenuItem
                  icon="power"
                  onSelect={() =>
                    setAgent.mutate(
                      { chatId, on: false },
                      {
                        onSuccess: () => toast.show(w.handoff.turnedOffToast),
                        onError: (e) => toast.show(say(e), "error"),
                      },
                    )
                  }
                >
                  {w.handoff.turnOffChat}
                </MenuItem>
                <MenuSeparator />
                <MenuItem
                  icon="agent"
                  onSelect={() =>
                    setAgent.mutate(
                      { chatId, on: true },
                      {
                        onSuccess: () => toast.show(w.handoff.resumedToast),
                        onError: (e) => toast.show(say(e), "error"),
                      },
                    )
                  }
                >
                  {w.handoff.giveBack}
                </MenuItem>
                {autopilot && (
                  <>
                    <MenuSeparator />
                    <MenuItem icon="settings" hint={autopilot.state} onSelect={autopilot.open}>
                      {autopilot.name}
                    </MenuItem>
                  </>
                )}
              </Menu>
            )}
            {chat?.ignored !== undefined &&
              !account.shared &&
              (chat.ignored ? (
                <Button size="sm" icon="unarchive" loading={setMeta.isPending} onClick={() => setIgnored(false)}>
                  {w.ignore.restore}
                </Button>
              ) : (
                <Button
                  size="sm"
                  variant="ghost"
                  iconOnly
                  icon="archiveBox"
                  aria-label={ignoreLabel}
                  onClick={() => setConfirmIgnore(true)}
                />
              ))}
            <Button
              className="wa-conv__dossier-btn"
              variant={dossierOpen ? "default" : "ghost"}
              size="sm"
              iconOnly
              icon="sidebar"
              aria-label={w.dossier.toggle}
              aria-pressed={dossierOpen}
              onClick={onToggleDossier}
            />
          </div>
        </header>
        {confirmIgnore && !chat?.ignored && (
          <Dialog
            open
            onOpenChange={setConfirmIgnore}
            title={ignoreLabel}
            closeLabel={w.connectDialog.close}
            width={400}
          >
            <DialogBody>{w.ignore.detail}</DialogBody>
            <DialogFooter>
              <Button variant="ghost" onClick={() => setConfirmIgnore(false)}>
                {w.connectDialog.cancel}
              </Button>
              <Button variant="primary" loading={setMeta.isPending} onClick={() => setIgnored(true)}>
                {w.ignore.confirm}
              </Button>
            </DialogFooter>
          </Dialog>
        )}
        <div className="wa-conv__scroll" ref={scroller}>
          {query.isPending ? (
            <span className="wa-conv__wait" role="status">
              <Spinner />
            </span>
          ) : (
            <div className="wa-conv__list" ref={bubbles}>
              {query.hasNextPage ? (
                <Button
                  className="wa-conv__older"
                  variant="ghost"
                  size="sm"
                  loading={query.isFetchingNextPage}
                  onClick={() => void query.fetchNextPage()}
                >
                  {w.loadOlder}
                </Button>
              ) : (
                // Everything kept here is on screen: the phone may still have what came before.
                connected &&
                !onMeta &&
                messages.length > 0 && (
                  <Button
                    className="wa-conv__older"
                    variant="ghost"
                    size="sm"
                    loading={older.isPending}
                    onClick={() =>
                      older.mutate(chatId, {
                        onSuccess: () => toast.show(w.askedPhone),
                        onError: (e) => toast.show(say(e), "error"),
                      })
                    }
                  >
                    {w.askPhone}
                  </Button>
                )
              )}
              {decoratedMessages.map(({ message, label, divider, firstOfRun }) => {
                const local = isLocalWhatsAppMessage(message);
                const localFailed = local && message.status === "failed";
                return (
                  <div
                    key={whatsappMessageKey(message)}
                    className="wa-conv__item"
                    data-run={firstOfRun ? "first" : "next"}
                  >
                    {divider && <DayDivider day={message.at}>{label}</DayDivider>}
                    <Bubble
                      message={message}
                      fileUrl={whatsappFileUrl(org.id, account.id, message.id)}
                      thumbUrl={whatsappThumbUrl(org.id, account.id, message.id)}
                      onOpenFile={() => setViewingId(message.id)}
                      onReply={local ? undefined : () => composerRef.current?.setQuote(message)}
                      onRetry={
                        localFailed && connected
                          ? () =>
                              void retryLocal(chatId, message.id).then(
                                (res) => {
                                  if (res?.failed) toast.show(res.error || w.message.failed, "error");
                                },
                                (e) => toast.show(say(e), "error"),
                              )
                          : // Only words go again: a file is attached anew.
                            !local && canRetry && connected && message.status === "failed" && message.kind === "text"
                            ? () => retryMessage.mutate(message.id, { onError: (e) => toast.show(say(e), "error") })
                            : undefined
                      }
                      onDismiss={localFailed ? () => dismissLocal(chatId, message.id) : undefined}
                      retrying={!local && retryMessage.isPending && retryMessage.variables === message.id}
                      onTranscribe={
                        !local && canTranscribe && message.kind === "audio" && message.file && !message.body
                          ? () => transcribeMessage.mutate(message.id, { onError: (e) => toast.show(say(e), "error") })
                          : undefined
                      }
                      transcribing={!local && transcribeMessage.isPending && transcribeMessage.variables === message.id}
                      group={chat?.group ?? false}
                      firstOfRun={firstOfRun}
                      answered={
                        message.replyToId ? (byId.get(message.replyToId) ?? message.quote ?? undefined) : undefined
                      }
                      author={
                        message.sentByAgentId
                          ? dir.agentById.get(message.sentByAgentId)?.name
                          : message.sentByUserId
                            ? dir.memberById.get(message.sentByUserId)?.name
                            : undefined
                      }
                      participants={participants}
                      ownPhones={ownPhones}
                      w={w}
                    />
                  </div>
                );
              })}
            </div>
          )}
        </div>
        {chat?.agent === "person" && (
          <div className="wa-conv__notice" role="status">
            <span>
              {chat.agentNote === "limit"
                ? w.agent.limit
                : chat.agentNote === "failed"
                  ? w.agent.failed
                  : chat.agentNote.startsWith("failed: ")
                    ? w.agent.failedWhy(chat.agentNote.slice(8))
                    : chat.agentNote && chat.agentNote !== "handoff"
                      ? `${w.agent.handed} ${chat.agentNote}`
                      : w.agent.handed}
            </span>
            <Button
              className="wa-conv__notice-btn"
              variant="ghost"
              size="sm"
              loading={setAgent.isPending}
              onClick={() => setAgent.mutate({ chatId, on: true }, { onError: (e) => toast.show(say(e), "error") })}
            >
              {w.agent.giveBack}
            </Button>
          </div>
        )}
        <WhatsAppComposer
          account={account}
          chat={chat}
          chatId={chatId}
          connected={connected}
          onMeta={onMeta}
          canRetry={canRetry}
          participants={participants}
          ownPhones={ownPhones}
          latestInboundId={latestInboundId}
          composerRef={composerRef}
          w={w}
        />
        {autopilot?.dialog}
        {dropping && (
          <div className="wa-conv__drop" aria-hidden="true">
            <Icon name="attach" size={20} />
            <span>{w.dropHere}</span>
          </div>
        )}
        {viewingId && (
          <Viewer
            items={viewerItems}
            messageId={viewingId}
            fileUrlOf={(m) => whatsappFileUrl(org.id, account.id, m.id)}
            thumbUrlOf={(m) => whatsappThumbUrl(org.id, account.id, m.id)}
            onShow={setViewingId}
            onClose={() => setViewingId(null)}
            participants={participants}
            ownPhones={ownPhones}
            w={w}
          />
        )}
      </section>
      {crmOpen && chat && !chat.group && (
        <>
          <button
            type="button"
            className="wa-dossier-backdrop"
            data-no-tip=""
            aria-label={w.dossier.backdropClose}
            onClick={onToggleCrm}
          />
          <WhatsAppCrmPanel
            chatId={chatId}
            fallbackName={chat.name}
            fallbackPhone={chat.phone}
            dealAccountId={account.mine && !account.shared && !chat.ignored && !chat.member ? account.id : undefined}
            onClose={onToggleCrm}
          />
        </>
      )}
    </div>
  );
});

const DOSSIER_STORAGE_KEY = "dougbot.wa.dossier";
const CHAT_FILTERS: readonly WhatsAppChatFilter[] = [
  "all",
  "suggestions",
  "needs_person",
  "unread",
  "awaiting_reply",
  "clients",
  "groups",
  "ignored",
];

function readDossierPref(): boolean {
  if (typeof window === "undefined") return false;
  if (window.innerWidth <= 760) return false;
  try {
    const saved = localStorage.getItem(DOSSIER_STORAGE_KEY);
    if (saved === "1") return true;
    if (saved === "0") return false;
  } catch {
    // Ignore storage access errors in private contexts.
  }
  return window.innerWidth >= 1380;
}

/** The latest conversation first, as the server lists them. */
const byLatest = (a: WhatsAppChat, b: WhatsAppChat) => (b.lastAt ?? "").localeCompare(a.lastAt ?? "");

function matchesChatFilter(chat: WhatsAppChat, chatFilter: WhatsAppChatFilter): boolean {
  if (chatFilter === "ignored" || chat.ignored) return chatFilter === "ignored" && !!chat.ignored;
  switch (chatFilter) {
    case "suggestions":
      return Boolean(chat.suggestion);
    case "needs_person":
      return waitsForPerson(chat);
    case "unread":
      return chat.unread > 0;
    case "awaiting_reply":
      return chat.awaitingReply === true || (!chat.lastFromMe && Boolean(chat.lastAt));
    case "clients":
      return Boolean(chat.client);
    case "groups":
      return chat.group;
    default:
      return true;
  }
}

interface WhatsAppPlace {
  accountId?: string;
  chatId?: string;
  onPick: (next: { account?: string; chat?: string }) => void;
}

/**
 * WhatsApp: pick a number, see its conversations, read and answer them. `accountId` and `chatId` come from the
 * address, so a number and a conversation can be linked and survive a reload. Connecting a number is kept here, over
 * whatever the page shows: the first number made turns the empty page into the numbers' one while its QR code is still
 * to be read, and a dialog drawn inside either would start again, empty, and make a second number.
 */
export function WhatsAppPage(place: WhatsAppPlace) {
  const [connecting, setConnecting] = useState(false);
  return (
    <>
      <WhatsAppNumbers {...place} onConnect={() => setConnecting(true)} />
      {connecting && (
        <ConnectDialog
          onClose={(id) => {
            setConnecting(false);
            if (id) place.onPick({ account: id });
          }}
        />
      )}
    </>
  );
}

function WhatsAppNumbers({ accountId, chatId, onPick, onConnect }: WhatsAppPlace & { onConnect: () => void }) {
  const w = useWords();
  const { org } = useOrg();
  const overview = useWhatsApp(org.id);
  const accounts = overview.data?.accounts ?? [];
  const account = accounts.find((a) => a.id === accountId) ?? accounts.find((a) => a.mine) ?? accounts[0];
  const update = useUpdateWhatsApp(org.id);
  const toast = useToast();
  const say = useWhatsAppError();
  const [filter, setFilter] = useState("");
  const [debouncedQ, setDebouncedQ] = useState("");
  const [chatFilter, setChatFilter] = useState<WhatsAppChatFilter>("all");
  const [dialog, setDialog] = useState<"settings" | "newChat" | "qr" | "autoReply" | null>(null);
  const [dossierOpen, setDossierOpen] = useState<boolean>(readDossierPref);
  const funnel = useFunnelWords();
  const [funnelOpen, setFunnelOpen] = useState(false);
  const [crmChatId, setCrmChatId] = useState<string>();
  const crmOpen = Boolean(chatId && crmChatId === chatId);
  const composerRef = useRef<WhatsAppComposerHandle | null>(null);
  const onPickRef = useRef(onPick);
  const crmOpenRef = useRef(crmOpen);
  const chatIdRef = useRef(chatId);
  useLayoutEffect(() => {
    onPickRef.current = onPick;
    crmOpenRef.current = crmOpen;
    chatIdRef.current = chatId;
  }, [onPick, crmOpen, chatId]);
  const [dossierMedia, setDossierMedia] = useState<{ id: string; items: WhatsAppMessage[] } | null>(null);

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedQ(filter.trim()), 250);
    return () => window.clearTimeout(timer);
  }, [filter]);

  // Reset mobile panels when switching conversations (composer state resets automatically via Conversation key={chatId}).
  const prevChatIdRef = useRef(chatId);
  useEffect(() => {
    if (prevChatIdRef.current === chatId) return;
    prevChatIdRef.current = chatId;
    setDossierMedia(null);
    setCrmChatId((current) => (current === chatId ? current : undefined));
    if (typeof window !== "undefined" && window.innerWidth <= 760) {
      setDossierOpen(false);
    }
  }, [chatId]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const syncNarrow = () => {
      if (window.innerWidth <= 760) setDossierOpen(false);
    };
    syncNarrow();
    const mq = typeof window.matchMedia === "function" ? window.matchMedia("(max-width: 760px)") : null;
    mq?.addEventListener?.("change", syncNarrow);
    window.addEventListener("resize", syncNarrow);
    return () => {
      mq?.removeEventListener?.("change", syncNarrow);
      window.removeEventListener("resize", syncNarrow);
    };
  }, []);

  const toggleDossier = useCallback(() => {
    if (crmOpenRef.current) {
      setCrmChatId(undefined);
      setDossierOpen(true);
      try {
        localStorage.setItem(DOSSIER_STORAGE_KEY, "1");
      } catch {
        // Ignore storage write failures.
      }
      return;
    }
    setDossierOpen((prev) => {
      const next = !prev;
      const pref = next ? "1" : "0";
      try {
        localStorage.setItem(DOSSIER_STORAGE_KEY, pref);
      } catch {
        // Ignore storage write failures.
      }
      return next;
    });
  }, []);

  const toggleCrm = useCallback(() => {
    setCrmChatId((prev) => (chatIdRef.current && prev === chatIdRef.current ? undefined : chatIdRef.current));
  }, []);

  const currentAccountId = account?.id;
  const handleOpenChat = useCallback(
    (id: string) => {
      if (currentAccountId) onPickRef.current({ account: currentAccountId, chat: id });
    },
    [currentAccountId],
  );
  const handleBack = useCallback(() => {
    if (currentAccountId) onPickRef.current({ account: currentAccountId });
  }, [currentAccountId]);
  const handleInsertText = useCallback((inserted: string) => {
    composerRef.current?.insertText(inserted);
  }, []);
  const handleOpenPix = useCallback(() => {
    composerRef.current?.openPix();
  }, []);

  const mine = account?.mine ? account.id : null;
  const chats = useWhatsAppChats(org.id, mine, {
    q: debouncedQ || undefined,
    filter: chatFilter,
  });
  // Shares React Query cache with Conversation so deep-linked chats populate the dossier immediately.
  const openMessages = useWhatsAppMessages(org.id, mine, chatId);

  const all = chats.data?.pages.flatMap((page) => page.chats) ?? [];
  const needle = filter.trim().toLowerCase();
  const digits = needle.replace(/\D/g, "");
  const answered = needle !== "" && needle === debouncedQ.toLowerCase();
  const shown = all.filter((chat) => {
    if (!matchesChatFilter(chat, chatFilter)) return false;
    // A server that searches (it tells `tags`) looked through every message: what it answered isn't searched again.
    if (!needle || (answered && chat.tags !== undefined)) return true;
    return (
      chat.name.toLowerCase().includes(needle) ||
      chat.lastText.toLowerCase().includes(needle) ||
      (digits.length > 0 && Boolean(chat.phone?.includes(digits)))
    );
  });
  /**
   * With no search and no filter the list opens on what waits on the person, then every other conversation. The
   * list comes a page at a time, the latest first, so an older conversation that waits may be past what is loaded:
   * those are asked for apart, and only while the number's own counts say some are missing.
   */
  const plain = chatFilter === "all" && !needle && !debouncedQ;
  const settled = plain && chats.data !== undefined;
  const missesTurn = settled && (account?.needsPersonCount ?? 0) > all.filter(waitsForPerson).length;
  const missesReady = settled && (account?.suggestionsCount ?? 0) > all.filter((chat) => chat.suggestion).length;
  const turn = useWhatsAppChats(org.id, missesTurn ? mine : null, { filter: "needs_person" });
  const ready = useWhatsAppChats(org.id, missesReady ? mine : null, { filter: "suggestions" });
  const loadedIds = new Set(all.map((chat) => chat.id));
  // A server that doesn't know a filter answers with every conversation: only what waits is taken from it. What
  // the loaded pages don't hold is older than all of them, so it goes after theirs, each conversation once.
  const beyond = plain
    ? [
        ...new Map(
          [
            ...(turn.data?.pages.flatMap((page) => page.chats) ?? []).filter(waitsForPerson),
            ...(ready.data?.pages.flatMap((page) => page.chats) ?? []).filter((chat) => Boolean(chat.suggestion)),
          ]
            .filter((chat) => !loadedIds.has(chat.id))
            .map((chat) => [chat.id, chat]),
        ).values(),
      ].sort(byLatest)
    : [];
  const waitingRows = plain ? [...shown.filter(waitsOnPerson), ...beyond] : [];
  const restRows = waitingRows.length > 0 ? shown.filter((chat) => !waitsOnPerson(chat)) : shown;

  if (overview.isError && !overview.data) {
    return <ErrorState error={overview.error} onRetry={() => void overview.refetch()} />;
  }
  if (overview.isPending) {
    return (
      <div className="wa wa--blank" role="status">
        <Spinner />
      </div>
    );
  }
  const manage = overview.data.manage;
  if (!overview.data.on || !account) {
    return (
      <div className="wa wa--blank">
        <EmptyState
          title={overview.data.on ? w.empty.noneTitle : w.empty.offTitle}
          actions={
            overview.data.on && manage ? (
              <Button variant="primary" onClick={onConnect}>
                {w.empty.connect}
              </Button>
            ) : undefined
          }
        >
          {overview.data.on ? (manage ? w.empty.noneText : w.empty.noneAsk) : undefined}
        </EmptyState>
      </div>
    );
  }

  const waiting = account.status !== "connected";
  const activeChat = chatId ? (openMessages.data?.pages[0]?.chat ?? all.find((c) => c.id === chatId) ?? null) : null;
  const showDossier = dossierOpen && !crmOpen && Boolean(activeChat) && account.mine;
  const filterOn = chatFilter !== "all";
  // How many conversations a filter holds, where the number tells it. Its count of unread is of messages, which is
  // not what "Não lidas" lists: beside the other two it would read as conversations.
  const filterCount = (key: WhatsAppChatFilter) =>
    key === "suggestions"
      ? (account.suggestionsCount ?? 0)
      : key === "needs_person"
        ? (account.needsPersonCount ?? 0)
        : key === "ignored"
          ? (account.ignoredCount ?? 0)
          : 0;
  // Over a filtered list: how many conversations it holds, where that is known (all of them loaded, or the number's
  // own count of them).
  const listed =
    !chats.hasNextPage && chats.data !== undefined
      ? shown.length
      : !needle && (chatFilter === "suggestions" || chatFilter === "needs_person")
        ? filterCount(chatFilter)
        : undefined;
  const canNew = !account.shared && account.mine && account.status === "connected";
  const canSwitchAgent = account.manage && Boolean(account.agentId);
  const canAutoReply = account.manage && account.autoReply !== undefined;
  // One number and nothing to do with it: its name is a title, not a button that opens one line.
  const numberMenu = accounts.length > 1 || canNew || canSwitchAgent || canAutoReply || account.manage || manage;
  const numberName = (
    <>
      <WhatsAppMark size={20} inline />
      <span className="wa-side__number-name">{account.label}</span>
    </>
  );
  const row = (chat: WhatsAppChat, said?: RowSaid) => (
    <ChatRow
      key={chat.id}
      chat={chat}
      photo={whatsappPhotoUrl(org.id, account.id, chat)}
      active={chat.id === chatId}
      said={said}
      onOpen={handleOpenChat}
      w={w}
    />
  );
  // A filter's name over its list says of every row what the row's own mark would.
  const filterSays: RowSaid | undefined =
    chatFilter === "needs_person"
      ? "turn"
      : chatFilter === "suggestions"
        ? "ready"
        : chatFilter === "awaiting_reply"
          ? "awaiting"
          : undefined;
  const moreChats = chats.hasNextPage && (!needle || answered) && (
    <Button
      className="wa-side__more"
      variant="ghost"
      size="sm"
      loading={chats.isFetchingNextPage}
      onClick={() => void chats.fetchNextPage()}
    >
      {w.loadMoreChats}
    </Button>
  );
  const grouped = waitingRows.length > 0;
  return (
    <div className="wa" data-open={chatId ? "chat" : "list"} data-dossier={showDossier ? "open" : undefined}>
      <aside className="wa-side" aria-label={w.title}>
        <header className="wa-side__head">
          {/* The number is the column's title: its name says where the person is, and its menu holds the other
              numbers and what is done with this one. */}
          <h1 className="wa-side__title">
            <span className="ac-visually-hidden">{w.title}</span>
            {numberMenu ? (
              <Menu
                className="wa-number-menu"
                align="start"
                label={w.numberMenu}
                trigger={
                  <button type="button" className="wa-side__number" aria-label={`${w.account}: ${account.label}`}>
                    {numberName}
                    <Icon name="chevronDown" size={16} inline />
                  </button>
                }
              >
                {accounts.map((a) => (
                  <MenuItem
                    key={a.id}
                    leading={<StatusDot status={a.status} />}
                    description={
                      a.shared && a.sharedFromOrgName
                        ? `Compartilhado de ${a.sharedFromOrgName}`
                        : a.status === "connected"
                          ? showPhone(a.phone)
                          : w.status[a.status]
                    }
                    current={a.id === account.id}
                    onSelect={() => {
                      if (a.id !== account.id) onPick({ account: a.id });
                    }}
                  >
                    {a.label}
                  </MenuItem>
                ))}
                {(canNew || canSwitchAgent || canAutoReply || account.manage || manage) && <MenuSeparator />}
                {canNew && (
                  <MenuItem icon="edit" onSelect={() => setDialog("newChat")}>
                    {w.newChat}
                  </MenuItem>
                )}
                {canSwitchAgent && (
                  <MenuItem
                    icon="agent"
                    onSelect={() =>
                      update.mutate(
                        { accountId: account.id, agentOn: !account.agentOn },
                        {
                          onSuccess: (saved) => toast.show(saved.agentOn ? w.agent.turnedOn : w.agent.turnedOff),
                          onError: (e) => toast.show(say(e), "error"),
                        },
                      )
                    }
                  >
                    {account.agentOn ? w.agent.turnOff : w.agent.turnOn}
                  </MenuItem>
                )}
                {canAutoReply && (
                  <MenuItem icon="bolt" onSelect={() => setDialog("autoReply")}>
                    {w.autoReplyMenu}
                  </MenuItem>
                )}
                {account.manage && (
                  <MenuItem icon="settings" onSelect={() => setDialog("settings")}>
                    {w.manage}
                  </MenuItem>
                )}
                {manage && (
                  <MenuItem icon="plus" onSelect={onConnect}>
                    {w.connectAnother}
                  </MenuItem>
                )}
              </Menu>
            ) : (
              <span className="wa-side__number">{numberName}</span>
            )}
          </h1>
          {account.mine && !account.shared && (
            <Button
              icon="chart"
              size="sm"
              iconOnly
              variant="ghost"
              aria-label={funnel.title}
              title={funnel.title}
              onClick={() => setFunnelOpen(true)}
            />
          )}
        </header>
        {funnelOpen && account.mine && !account.shared && (
          <WhatsAppFunnel
            key={account.id}
            orgId={org.id}
            accountId={account.id}
            label={account.label}
            manage={manage}
            onClose={() => setFunnelOpen(false)}
            onOpen={(chat) => {
              setFunnelOpen(false);
              setCrmChatId(chat);
              onPick({ account: account.id, chat });
            }}
          />
        )}
        {account.shared && <SharedNumberBar orgId={org.id} account={account} manage={manage} />}
        <div className="wa-side__tools">
          <SearchInput
            value={filter}
            // As long as the server takes a search.
            maxLength={200}
            onChange={(e) => setFilter(e.target.value)}
            placeholder={w.search}
            aria-label={w.search}
            end={
              <Menu
                align="end"
                label={w.filters.label}
                trigger={
                  <Button
                    variant="ghost"
                    size="sm"
                    iconOnly
                    icon="filter"
                    aria-label={filterOn ? `${w.filters.label}: ${w.filters[chatFilter]}` : w.filters.label}
                    title={w.filters.label}
                    data-on={filterOn ? "" : undefined}
                  />
                }
              >
                <MenuRadioGroup
                  label={w.filters.label}
                  value={chatFilter}
                  onValueChange={(key) => setChatFilter(key as WhatsAppChatFilter)}
                  options={CHAT_FILTERS.filter((key) => key !== "ignored" || account.ignoredCount !== undefined).map(
                    (key) => ({
                      value: key,
                      label: w.filters[key],
                      hint: filterCount(key) > 0 ? shownCount(filterCount(key)) : undefined,
                    }),
                  )}
                />
              </Menu>
            }
          />
        </div>
        {waiting && (
          <div className="wa-side__notice" role="status">
            <StatusDot status={account.status} />
            <span>{w.status[account.status]}</span>
            {account.manage && (
              <Button variant="link" onClick={() => setDialog("qr")}>
                {w.settings.reconnect}
              </Button>
            )}
          </div>
        )}
        <div className="wa-side__list" data-groups={grouped || filterOn ? "" : undefined}>
          {!account.mine ? (
            <EmptyState size="inline" title={w.empty.notMineTitle}>
              {w.empty.notMineText}
            </EmptyState>
          ) : chats.isError && !chats.data ? (
            <ErrorState error={chats.error} onRetry={() => void chats.refetch()} />
          ) : chats.isPending ? (
            <span className="wa-side__wait" role="status">
              <Spinner />
            </span>
          ) : grouped ? (
            <>
              {/* What waits on the person first: a conversation the agent left to them, or a reply ready to send. */}
              <section className="wa-group" aria-labelledby="wa-group-waiting">
                <GroupHeading id="wa-group-waiting" title={w.sections.waiting} count={waitingRows.length} />
                <div className="wa-group__rows">{waitingRows.map((chat) => row(chat, "turn"))}</div>
                {(turn.hasNextPage || ready.hasNextPage) && (
                  <Button
                    className="wa-side__more"
                    variant="ghost"
                    size="sm"
                    loading={turn.isFetchingNextPage || ready.isFetchingNextPage}
                    onClick={() => {
                      if (turn.hasNextPage) void turn.fetchNextPage();
                      if (ready.hasNextPage) void ready.fetchNextPage();
                    }}
                  >
                    {w.loadMoreChats}
                  </Button>
                )}
              </section>
              {(restRows.length > 0 || moreChats) && (
                <section className="wa-group" aria-labelledby="wa-group-rest">
                  <GroupHeading id="wa-group-rest" title={w.sections.rest} />
                  <div className="wa-group__rows">{restRows.map((chat) => row(chat))}</div>
                  {moreChats}
                </section>
              )}
            </>
          ) : filterOn ? (
            // A filter stays said over what it left, with the way out of it.
            <section className="wa-group" aria-labelledby="wa-group-filter">
              <GroupHeading
                id="wa-group-filter"
                title={w.filters[chatFilter]}
                count={listed}
                aside={
                  <Button variant="link" onClick={() => setChatFilter("all")}>
                    {w.filters.clear}
                  </Button>
                }
              />
              {shown.length === 0 ? (
                <EmptyState
                  size="inline"
                  title={chatFilter === "ignored" && !needle ? w.ignore.empty : w.empty.noMatch}
                />
              ) : (
                <div className="wa-group__rows">{shown.map((chat) => row(chat, filterSays))}</div>
              )}
              {moreChats}
            </section>
          ) : shown.length === 0 && !needle && !debouncedQ && (account.ignoredCount ?? 0) > 0 ? (
            <EmptyState size="inline" title={w.ignore.allIgnored}>
              <Button variant="link" onClick={() => setChatFilter("ignored")}>
                {w.ignore.show}
              </Button>
            </EmptyState>
          ) : shown.length === 0 ? (
            <EmptyState size="inline" title={needle ? w.empty.noMatch : w.empty.noChatsTitle}>
              {needle ? undefined : w.empty.noChatsText}
            </EmptyState>
          ) : (
            <>
              <div className="wa-group__rows">{shown.map((chat) => row(chat))}</div>
              {moreChats}
            </>
          )}
        </div>
      </aside>
      <div className="wa-main">
        {chatId && account.mine ? (
          <Conversation
            key={chatId}
            account={account}
            chatId={chatId}
            composerRef={composerRef}
            dossierOpen={showDossier}
            onToggleDossier={toggleDossier}
            crmOpen={crmOpen}
            onToggleCrm={toggleCrm}
            onBack={handleBack}
            w={w}
          />
        ) : (
          <EmptyState title={w.empty.pickTitle} />
        )}
      </div>
      {showDossier && activeChat && (
        <>
          <button
            type="button"
            className="wa-dossier-backdrop"
            data-no-tip=""
            aria-label={w.dossier.backdropClose}
            onClick={toggleDossier}
          />
          <ContactDossierPanel
            key={activeChat.id}
            account={account}
            chat={activeChat}
            onInsertText={handleInsertText}
            onOpenPix={handleOpenPix}
            onOpenMedia={(item, items) => setDossierMedia({ id: item.id, items })}
            onClose={toggleDossier}
            w={w}
          />
        </>
      )}
      {dossierMedia && account && (
        <Viewer
          items={dossierMedia.items}
          messageId={dossierMedia.id}
          fileUrlOf={(m) => whatsappFileUrl(org.id, account.id, m.id)}
          thumbUrlOf={(m) => whatsappThumbUrl(org.id, account.id, m.id)}
          onShow={(id) => setDossierMedia((cur) => (cur ? { ...cur, id } : null))}
          onClose={() => setDossierMedia(null)}
          w={w}
        />
      )}
      {dialog === "qr" && <ConnectDialog accountId={account.id} onClose={() => setDialog(null)} />}
      {dialog === "settings" && <NumberDialog account={account} onClose={() => setDialog(null)} />}
      {dialog === "autoReply" && <AutoReplyDialog account={account} onClose={() => setDialog(null)} />}
      {dialog === "newChat" && (
        <NewChatDialog
          accountId={account.id}
          onClose={(id) => {
            setDialog(null);
            if (id) onPick({ account: account.id, chat: id });
          }}
        />
      )}
    </div>
  );
}

/**
 * A message's words with links and highlighted @mentions (resolved to contact/profile names when known). `room`: a
 * bubble whose time may share the words' last line keeps the time's room after them (`placeTimes` sizes it).
 */
function BubbleText({
  text,
  mentions,
  participants,
  ownPhones,
  room,
}: {
  text: string;
  mentions?: readonly WhatsAppMessageMention[];
  participants?: readonly WhatsAppParticipantCandidate[];
  ownPhones?: readonly string[];
  room?: boolean;
}) {
  const parts = useMemo(
    () => bubbleSegments(text, mentions, participants, ownPhones),
    [text, mentions, participants, ownPhones],
  );
  return (
    <span className="wa-bubble__text">
      {parts.map((part, i) =>
        part.kind === "link" ? (
          <a
            // biome-ignore lint/suspicious/noArrayIndexKey: the parts of one fixed text, by position
            key={i}
            className="ac-link"
            href={part.href}
            target="_blank"
            rel="noopener noreferrer"
          >
            {part.text}
          </a>
        ) : part.kind === "mention" ? (
          <span
            // biome-ignore lint/suspicious/noArrayIndexKey: the parts of one fixed text, by position
            key={i}
            className={part.isMe ? "ac-mention ac-mention--me wa-mention" : "ac-mention ac-mention--person wa-mention"}
            data-me={part.isMe || undefined}
          >
            {part.text}
          </span>
        ) : (
          part.text
        ),
      )}
      {room && <span className="wa-bubble__room" aria-hidden="true" />}
    </span>
  );
}
