import {
  useApi,
  useReadWhatsAppChat,
  useRetryWhatsAppMessage,
  useSendWhatsApp,
  useSendWhatsAppFile,
  useSendWhatsAppSticker,
  useTranscribeWhatsAppMessage,
  useUpdateWhatsApp,
  useWhatsApp,
  useWhatsAppChatAgent,
  useWhatsAppChatContact,
  useWhatsAppChats,
  useWhatsAppClients,
  useWhatsAppMessages,
  useWhatsAppOlderHistory,
  useWhatsAppQuickReplies,
  useWhatsAppStickers,
  useWhatsAppTyping,
  type WhatsAppAccount,
  type WhatsAppChat,
  type WhatsAppChatFilter,
  type WhatsAppMessage,
  type WhatsAppMessagePix,
  whatsappFileUrl,
  whatsappPhotoUrl,
  whatsappThumbUrl,
} from "@dougbot/client";
import { formatBytes } from "@dougbot/client/lib/files";
import { clockAt, dayLabel, formatTime } from "@dougbot/client/lib/format";
import { linkParts } from "@dougbot/client/lib/text-links";
import {
  Avatar,
  Button,
  Chip,
  Composer,
  ComposerFile,
  type ComposerVoice,
  CountBadge,
  DayDivider,
  Dialog,
  DialogBody,
  DialogFooter,
  EmptyState,
  Icon,
  InfoHint,
  Menu,
  MenuItem,
  MenuSeparator,
  QrCode,
  SearchInput,
  Segmented,
  Select,
  Spinner,
  SwapLabel,
  type VoiceNotice,
} from "@dougbot/ui";
import { type DragEvent, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { WhatsAppCrmPanel } from "@/components/kanban/WhatsAppCrmPanel";
import { ErrorState } from "@/components/Loading";
import { useOrg } from "@/components/org-context";
import { useEmojiLabels } from "@/components/Reactions";
import { AutoReplyDialog } from "@/components/whatsapp/AutoReplyDialog";
import { ComposerExtras } from "@/components/whatsapp/ComposerExtras";
import { ContactDossierPanel } from "@/components/whatsapp/ContactDossierPanel";
import { fillQuickReply, quickReplyFor } from "@/components/whatsapp/composer-rules";
import { GroupAutopilotButton } from "@/components/whatsapp/GroupAutopilotPanel";
import { SuggestionCard } from "@/components/whatsapp/SuggestionCard";
import { ConnectDialog, NewChatDialog, NumberDialog } from "@/components/whatsapp/WhatsAppDialogs";
import { WhatsAppMark } from "@/components/whatsapp/WhatsAppMark";
import { WhatsAppVoice } from "@/components/whatsapp/WhatsAppVoice";
import { useWhatsAppError } from "@/components/whatsapp/whatsapp-errors";
import { showPhone, useWords, type WhatsAppWords } from "@/components/whatsapp/words";
import { useDirectory } from "@/hooks/useDirectory";
import { copyText } from "@/lib/context-menu";
import { useToast } from "@/lib/toast";
import "./whatsapp.css";

/** What a conversation is called: the name WhatsApp told, else its number, else what kind it is. */
const chatTitle = (chat: WhatsAppChat, w: WhatsAppWords) =>
  chat.name || showPhone(chat.phone) || (chat.group ? w.group : w.unknown);

/** A message's words for the list: its text, or its kind's name when it has none. */
const preview = (kind: string, text: string, w: WhatsAppWords) =>
  text || (kind in w.kind ? w.kind[kind as keyof WhatsAppWords["kind"]] : kind === "text" ? "" : w.kind.other);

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

/**
 * Who the contact is (docs/adr/doug-0004-whatsapp-bridge.md, addendum 2026-11-15): a member of the team (their messages
 * go to their conversation with the number's agent, which answers with all it has), a client of the approval portal
 * (the answers read their own work), or someone outside.
 */
function ContactWho({
  account,
  chatId,
  member,
  client,
  w,
}: {
  account: WhatsAppAccount;
  chatId: string;
  member: string | null;
  client: string | null;
  w: WhatsAppWords;
}) {
  const { org } = useOrg();
  const dir = useDirectory(org.id);
  const clients = useWhatsAppClients(org.id);
  const set = useWhatsAppChatContact(org.id, account.id);
  const say = useWhatsAppError();
  const toast = useToast();
  const value = member ? `m:${member}` : client ? `c:${client}` : "none";
  const people = [...dir.memberById.values()];
  const options = [
    { value: "none", label: w.who.none },
    ...people.map((m) => ({ value: `m:${m.userId}`, label: w.who.member(m.name) })),
    ...(clients.data?.clients ?? []).map((c) => ({ value: `c:${c}`, label: w.who.client(c) })),
  ];
  // One set before the lists load still shows as itself.
  if (!options.some((o) => o.value === value)) {
    options.push({ value, label: member ? w.who.member(member) : w.who.client(client ?? "") });
  }
  return (
    <Select
      className="wa-conv__who-is"
      size="sm"
      aria-label={w.who.label}
      // A person's mark before who they are: on a phone the mark alone (whatsapp.css), so the contact's name and
      // number read whole; the list keeps the words.
      renderValue={(o) => (
        <span className="wa-who-is__value">
          <Icon name="person" size={16} />
          <span className="wa-who-is__label">{o.label}</span>
        </span>
      )}
      value={value}
      disabled={set.isPending}
      options={options}
      onValueChange={(next) =>
        set.mutate(
          {
            chatId,
            member: next.startsWith("m:") ? next.slice(2) : null,
            client: next.startsWith("c:") ? next.slice(2) : null,
          },
          { onError: (e) => toast.show(say(e), "error") },
        )
      }
    />
  );
}

const kindIconOf = (kind: string) => (kind in KIND_ICONS ? KIND_ICONS[kind as keyof typeof KIND_ICONS] : null);
const kindName = (kind: string, w: WhatsAppWords) =>
  kind in w.kind ? w.kind[kind as keyof WhatsAppWords["kind"]] : w.kind.other;

/** The agent left it to a person. A server that doesn't say so apart tells it by where the agent stands. */
const waitsForPerson = (chat: WhatsAppChat) => chat.needsPerson ?? chat.agent === "person";

/** One conversation in the list. */
function ChatRow({
  chat,
  photo,
  active,
  suggestMode,
  onOpen,
  w,
}: {
  chat: WhatsAppChat;
  photo: string | null;
  active: boolean;
  suggestMode?: boolean;
  onOpen: () => void;
  w: WhatsAppWords;
}) {
  const { i18n } = useTranslation();
  const title = chatTitle(chat, w);
  const kindIcon = kindIconOf(chat.lastKind);
  const showLastTick = chat.lastFromMe && chat.lastStatus && chat.lastStatus !== "received";
  const rowTags = chat.tags?.slice(0, 2) ?? [];
  return (
    <button type="button" className="wa-chat" data-active={active} data-unread={chat.unread > 0} onClick={onOpen}>
      <Avatar name={title} size="md" imageUrl={photo ?? undefined} />
      <span className="wa-chat__text">
        <span className="wa-chat__top">
          <span className="wa-chat__name">{title}</span>
          {chat.agent === "on" && (
            <span
              className="wa-chat__ai"
              data-state="on"
              title={suggestMode ? w.handoff.suggesting : w.handoff.active}
              aria-hidden="true"
            >
              <Icon name="agent" size={14} />
            </span>
          )}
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
            {showLastTick && (
              <span className="wa-tick wa-chat__tick" data-status={chat.lastStatus} aria-hidden="true">
                <Icon
                  name={chat.lastStatus === "failed" ? "alert" : chat.lastStatus === "sent" ? "check" : "checks"}
                  size={14}
                />
              </span>
            )}
            {chat.lastFromMe && <span className="wa-chat__you">{w.you}: </span>}
            {kindIcon && <Icon name={kindIcon} size={14} />}
            <span className="wa-chat__words">{preview(chat.lastKind, chat.lastText, w)}</span>
          </span>
          {waitsForPerson(chat) && (
            <Chip className="wa-chat__turn" tone="waiting">
              {w.agent.yourTurn}
            </Chip>
          )}
          {chat.suggestion && (
            <Chip className="wa-chat__suggestion" tone="info" icon="sparkle">
              {w.suggestion.badge}
            </Chip>
          )}
          {chat.awaitingReply && chat.unread === 0 && !waitsForPerson(chat) && !chat.suggestion && (
            <Chip className="wa-chat__awaiting" tone="info">
              {w.dossier.awaitingBadge}
            </Chip>
          )}
          {chat.unread > 0 && (
            <CountBadge className="wa-chat__count">{chat.unread > 99 ? "99+" : chat.unread}</CountBadge>
          )}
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
}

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

/** A file waiting in the composer to be sent. */
interface Pending {
  key: string;
  file: File;
  /** A picture's local address, for its thumbnail. */
  preview?: string;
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
  const [gone, setGone] = useState(false);
  const [transcriptOpen, setTranscriptOpen] = useState(true);
  const kind = message.kind as keyof typeof KIND_ICONS;
  const name = message.media?.fileName ?? w.kind[kind as keyof WhatsAppWords["kind"]];
  if (message.file && !gone && (kind === "image" || kind === "sticker")) {
    return (
      <button type="button" className="wa-bubble__pic" data-kind={kind} aria-label={w.openPicture} onClick={onOpen}>
        <img src={url} alt={name} loading="lazy" onError={() => setGone(true)} />
      </button>
    );
  }
  if (message.file && !gone && kind === "audio") {
    return (
      <div className="wa-audio">
        <WhatsAppVoice message={message} url={url} onGone={() => setGone(true)} />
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
        onError={() => setGone(true)}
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
  if (message.kind === "video") {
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
  w,
}: {
  items: WhatsAppMessage[];
  messageId: string;
  fileUrlOf: (m: WhatsAppMessage) => string;
  thumbUrlOf: (m: WhatsAppMessage) => string;
  onShow: (messageId: string) => void;
  onClose: () => void;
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
      title={kindName(item.kind, w)}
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
            <BubbleText text={item.body} />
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

/** One message as a bubble: ours on the right with its ticks, theirs on the left. */
function Bubble({
  message,
  fileUrl,
  thumbUrl,
  onOpenFile,
  onReply,
  onRetry,
  retrying,
  onTranscribe,
  transcribing,
  group,
  answered,
  author,
  w,
}: {
  message: WhatsAppMessage;
  fileUrl: string;
  thumbUrl?: string;
  onOpenFile: () => void;
  onReply: () => void;
  onRetry?: () => void;
  retrying?: boolean;
  onTranscribe?: () => void;
  transcribing?: boolean;
  group: boolean;
  answered: WhatsAppMessage | undefined;
  author: string | undefined;
  w: WhatsAppWords;
}) {
  const { i18n } = useTranslation();
  const file = message.kind !== "text" && message.kind in KIND_ICONS;
  const failed = message.status === "failed";
  const tick = message.fromMe ? w.tick[message.status] : "";
  const originTag = message.autoRule
    ? { kind: "auto", label: w.message.autoBadge }
    : message.sentByAgentId
      ? { kind: "ai", label: w.message.aiBadge }
      : message.fromMe && !message.sentByUserId
        ? { kind: "phone", label: w.message.phoneBadge }
        : null;
  return (
    <div className="wa-msg" data-mine={message.fromMe} data-failed={failed || undefined} data-msg-id={message.id}>
      <Button
        className="wa-msg__reply"
        variant="ghost"
        size="sm"
        iconOnly
        icon="reply"
        aria-label={w.reply}
        onClick={onReply}
      />
      <div className="wa-bubble">
        {group && !message.fromMe && (
          <span className="wa-bubble__who">{message.senderName || showPhone(message.senderPhone) || w.unknown}</span>
        )}
        {answered && <span className="wa-bubble__reply">{preview(answered.kind, answered.body, w)}</span>}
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
        {message.body && !saidByCard(message) && <BubbleText text={message.body} />}
        {failed && (
          <div className="wa-msg__failed" role="alert">
            <span className="wa-msg__failed-text">
              <Icon name="alert" size={14} />
              <span>{message.errorText || w.message.failed}</span>
            </span>
            {onRetry && (
              <Button variant="default" size="sm" icon="refresh" loading={retrying} onClick={onRetry}>
                {retrying ? w.message.retrying : w.message.retry}
              </Button>
            )}
          </div>
        )}
        <span className="wa-bubble__meta">
          {originTag && (
            <span className="wa-bubble__tag" data-kind={originTag.kind}>
              {originTag.label}
            </span>
          )}
          {message.fromMe && author && <span className="wa-bubble__by">{w.sentBy(author)}</span>}
          <time dateTime={message.at}>{formatTime(i18n.language, message.at)}</time>
          {message.fromMe && (
            <span className="wa-tick" data-status={message.status} title={tick} role="img" aria-label={tick}>
              <Icon name={failed ? "alert" : message.status === "sent" ? "check" : "checks"} size={16} />
            </span>
          )}
        </span>
      </div>
    </div>
  );
}

/** A conversation: its header, its messages from the oldest down, and where to write. */
function Conversation({
  account,
  chatId,
  text,
  onTextChange,
  showPixBar,
  onShowPixBarChange,
  dossierOpen,
  onToggleDossier,
  crmOpen,
  onToggleCrm,
  onBack,
  w,
}: {
  account: WhatsAppAccount;
  chatId: string;
  text: string;
  onTextChange: (value: string) => void;
  showPixBar: boolean;
  onShowPixBarChange: (open: boolean) => void;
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
  const query = useWhatsAppMessages(org.id, account.id, chatId);
  const send = useSendWhatsApp(org.id, account.id);
  const setAgent = useWhatsAppChatAgent(org.id, account.id);
  const older = useWhatsAppOlderHistory(org.id, account.id);
  const read = useReadWhatsAppChat(org.id, account.id);
  const retryMessage = useRetryWhatsAppMessage(org.id, account.id);
  const transcribeMessage = useTranscribeWhatsAppMessage(org.id, account.id);
  const say = useWhatsAppError();
  const toast = useToast();
  const sendFile = useSendWhatsAppFile(org.id, account.id);
  const sendSticker = useSendWhatsAppSticker(org.id, account.id);
  const emoji = useEmojiLabels();
  const [files, setFiles] = useState<Pending[]>([]);
  const [sending, setSending] = useState(false);
  const [dropping, setDropping] = useState(false);
  const [quote, setQuote] = useState<WhatsAppMessage | null>(null);
  const [viewingId, setViewingId] = useState<string | null>(null);
  const box = useRef<HTMLTextAreaElement>(null);
  const canRetry = Boolean(api.whatsapp?.retryMessage);
  const canTranscribe = Boolean(api.whatsapp?.transcribeMessage);
  /** Meta's Cloud API takes no message back, sends none of these stickers and has no phone to ask for older ones. */
  const onMeta = account.provider === "meta";
  const quickReplies = useWhatsAppQuickReplies(
    org.id,
    account.id,
    account.status === "connected" && Boolean(api.whatsapp?.quickReplies),
  );
  const addFiles = (picked: File[]) => {
    const fit = picked.filter((file) => file.size > 0 && file.size <= FILE_MAX);
    if (fit.length < picked.length) toast.show(w.fileTooLarge, "error");
    setFiles((list) =>
      [
        ...list,
        ...fit.map((file) => ({
          key: `${file.name}:${file.size}:${file.lastModified}:${Math.random()}`,
          file,
          preview: file.type.startsWith("image/") ? URL.createObjectURL(file) : undefined,
        })),
      ].slice(0, FILES_MAX),
    );
  };
  const dropFile = (key: string) =>
    setFiles((list) => {
      const gone = list.find((f) => f.key === key);
      if (gone?.preview) URL.revokeObjectURL(gone.preview);
      return list.filter((f) => f.key !== key);
    });
  const typing = useWhatsAppTyping(org.id, account.id, chatId);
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
    () => messages.filter((m) => (m.kind === "image" || m.kind === "video") && m.file),
    [messages],
  );
  const latestInboundId = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i];
      if (m && !m.fromMe && m.status !== "failed") return m.id;
    }
    return null;
  }, [messages]);
  const last = messages.at(-1)?.id;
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
  useEffect(() => {
    if (unread > 0) markRead(chatId);
  }, [unread, chatId, markRead]);

  const connected = account.status === "connected";
  /** The files go one after the other, the words as the first one's caption; with no file, the words alone. */
  const submit = async (body: string) => {
    if (sending || !connected || (!body && files.length === 0)) return;
    // Enter on a shortcut writes its reply, to be read and sent: the customer never gets "/price".
    const typed = files.length === 0 ? quickReplyFor(body, quickReplies.data?.replies ?? [], account.id) : null;
    if (typed) {
      onTextChange(fillQuickReply(typed.body, chat));
      return;
    }
    setSending(true);
    try {
      if (files.length === 0) {
        const res = await send.mutateAsync({
          chatId,
          text: body,
          replyToId: quote?.id ?? null,
          ...(canRetry ? { keepFailed: true } : {}),
        });
        if (res?.failed) toast.show(res.error || w.message.failed, "error");
      } else {
        let caption = body;
        let replyToId = quote?.id ?? null;
        for (const pending of files) {
          await sendFile.mutateAsync({
            chatId,
            file: pending.file,
            fileName: pending.file.name,
            caption,
            replyToId,
          });
          caption = "";
          replyToId = null;
          setQuote(null);
          dropFile(pending.key);
        }
      }
      onTextChange("");
      setQuote(null);
      typing.stopped();
    } catch (e) {
      toast.show(say(e), "error");
    } finally {
      setSending(false);
    }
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
        labels: {
          record: t("voice.record"),
          recording: t("voice.recording"),
          pause: t("voice.pause"),
          resume: t("voice.resume"),
          discard: t("voice.discard"),
          send: t("voice.send"),
          listen: t("voice.listen"),
          stopListening: t("voice.stopListening"),
          keys: t("voice.keys"),
          keysHold: t("voice.keysHold"),
          keysPaused: t("voice.keysPaused"),
          left: (seconds) => t("voice.left", { seconds }),
          askDiscard: t("voice.askDiscard"),
          askDelete: t("voice.askDelete"),
          askKeep: t("voice.askKeep"),
        },
      }
    : undefined;
  /** A file dragged over the conversation, anywhere in it, is one to send. */
  const onDrop = (event: DragEvent) => {
    if (!connected || event.dataTransfer.files.length === 0) return;
    event.preventDefault();
    setDropping(false);
    addFiles([...event.dataTransfer.files]);
  };

  if (query.isError && !query.data) return <ErrorState error={query.error} onRetry={() => void query.refetch()} />;
  const title = chat ? chatTitle(chat, w) : "";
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
  /** The header's name has a line under it: the face then lines up with the name, else it centers on it. */
  const twoLines = Boolean(chat?.agent || (chat?.name && chat.phone));
  let day = "";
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
          <span className={twoLines ? "wa-conv__face ac-faceline" : "wa-conv__face"}>
            {chat && (
              <Avatar name={title} size="md" imageUrl={whatsappPhotoUrl(org.id, account.id, chat) ?? undefined} />
            )}
            <span className="wa-conv__who">
              <strong className={twoLines ? "wa-conv__name ac-captop" : "wa-conv__name"}>{title}</strong>
              {chat?.agent ? (
                <span className="wa-conv__phone" data-agent={chat.agent}>
                  {chat.agent === "quiet" && pauseUntil
                    ? w.agent.quiet(formatTime(i18n.language, pauseUntil))
                    : chat.agent === "on" && suggestMode
                      ? w.agent.suggesting
                      : w.agent[chat.agent === "quiet" ? "on" : chat.agent]}
                </span>
              ) : (
                chat?.name && chat.phone && <span className="wa-conv__phone">{showPhone(chat.phone)}</span>
              )}
            </span>
          </span>
          <div className="wa-conv__actions">
            {chat?.group && <GroupAutopilotButton chatId={chatId} />}
            {chat && !chat.group && !dossierOpen && (
              <ContactWho
                account={account}
                chatId={chatId}
                member={chat.member ?? null}
                client={chat.client ?? null}
                w={w}
              />
            )}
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
            {chat?.agent && (
              <Menu
                align="end"
                label={w.handoff.menuLabel}
                trigger={
                  <Button
                    className="wa-conv__handoff"
                    data-state={chat.agent}
                    variant="default"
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
              </Menu>
            )}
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
        <div className="wa-conv__scroll" ref={scroller}>
          {query.isPending ? (
            <span className="wa-conv__wait" role="status">
              <Spinner />
            </span>
          ) : (
            <div className="wa-conv__list">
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
              {messages.map((message) => {
                const label = dayLabel(t, i18n.language, message.at);
                const divider = label !== day;
                day = label;
                return (
                  <div key={message.id} className="wa-conv__item">
                    {divider && <DayDivider day={message.at}>{label}</DayDivider>}
                    <Bubble
                      message={message}
                      fileUrl={whatsappFileUrl(org.id, account.id, message.id)}
                      thumbUrl={whatsappThumbUrl(org.id, account.id, message.id)}
                      onOpenFile={() => setViewingId(message.id)}
                      onReply={() => {
                        setQuote(message);
                        box.current?.focus();
                      }}
                      onRetry={
                        // Only words go again: a file is attached anew.
                        canRetry && connected && message.status === "failed" && message.kind === "text"
                          ? () => retryMessage.mutate(message.id, { onError: (e) => toast.show(say(e), "error") })
                          : undefined
                      }
                      retrying={retryMessage.isPending && retryMessage.variables === message.id}
                      onTranscribe={
                        canTranscribe && message.kind === "audio" && message.file && !message.body
                          ? () => transcribeMessage.mutate(message.id, { onError: (e) => toast.show(say(e), "error") })
                          : undefined
                      }
                      transcribing={transcribeMessage.isPending && transcribeMessage.variables === message.id}
                      group={chat?.group ?? false}
                      answered={message.replyToId ? byId.get(message.replyToId) : undefined}
                      author={
                        message.sentByAgentId
                          ? dir.agentById.get(message.sentByAgentId)?.name
                          : message.sentByUserId
                            ? dir.memberById.get(message.sentByUserId)?.name
                            : undefined
                      }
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
                onTextChange(value);
                box.current?.focus();
              }}
              w={w}
            />
          )}
          <ComposerExtras
            account={account}
            chat={chat}
            chatId={chatId}
            text={text}
            onChangeText={(value) => {
              onTextChange(value);
              box.current?.focus();
            }}
            connected={connected}
            showPixBar={showPixBar}
            onShowPixBarChange={onShowPixBarChange}
            w={w}
          />
          <Composer
            id={`wa-composer-${chatId}`}
            textareaRef={box}
            value={text}
            onChange={(value) => {
              onTextChange(value);
              // The other side sees "typing…" while there are words here, as in WhatsApp's own apps.
              if (value.trim()) typing.typing();
              else typing.stopped();
            }}
            onSend={(body) => void submit(body)}
            label={w.composer.placeholder}
            placeholder={connected ? w.composer.placeholder : w.composer.offline}
            sendLabel={w.composer.send}
            attachLabel={w.composer.attach}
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
            canSendEmpty={files.length > 0}
            sendBlocked={sending}
            header={
              quote ? (
                <div className="wa-quote">
                  <Icon name="reply" size={16} />
                  <span className="wa-quote__words">{preview(quote.kind, quote.body, w)}</span>
                  <Button
                    variant="ghost"
                    size="sm"
                    iconOnly
                    icon="close"
                    aria-label={w.cancelReply}
                    onClick={() => setQuote(null)}
                  />
                </div>
              ) : undefined
            }
            attachments={
              files.length > 0
                ? files.map((pending) => (
                    <ComposerFile
                      key={pending.key}
                      name={pending.file.name}
                      preview={pending.preview}
                      detail={formatBytes(i18n.language, pending.file.size)}
                      status={sending ? "uploading" : "done"}
                      removeLabel={w.removeFile(pending.file.name)}
                      onRemove={() => dropFile(pending.key)}
                    />
                  ))
                : undefined
            }
          />
        </footer>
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
            w={w}
          />
        )}
      </section>
      {crmOpen && chat && !chat.group && (
        <WhatsAppCrmPanel
          chatId={chatId}
          fallbackName={chat.name}
          fallbackPhone={chat.phone}
          fallbackJid={chatId}
          onClose={onToggleCrm}
        />
      )}
    </div>
  );
}

const DOSSIER_STORAGE_KEY = "dougbot.wa.dossier";
const CHAT_FILTERS: readonly WhatsAppChatFilter[] = [
  "all",
  "suggestions",
  "needs_person",
  "unread",
  "awaiting_reply",
  "clients",
  "groups",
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

function matchesChatFilter(chat: WhatsAppChat, chatFilter: WhatsAppChatFilter): boolean {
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

/**
 * WhatsApp: pick a number, see its conversations, read and answer them. `accountId` and `chatId` come from the
 * address, so a number and a conversation can be linked and survive a reload.
 */
export function WhatsAppPage({
  accountId,
  chatId,
  onPick,
}: {
  accountId?: string;
  chatId?: string;
  onPick: (next: { account?: string; chat?: string }) => void;
}) {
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
  const [dialog, setDialog] = useState<"connect" | "settings" | "newChat" | "qr" | "autoReply" | null>(null);
  const [dossierOpen, setDossierOpen] = useState<boolean>(readDossierPref);
  const [crmOpen, setCrmOpen] = useState(false);
  const [composerText, setComposerText] = useState("");
  const [showPixBar, setShowPixBar] = useState(false);
  const [dossierMedia, setDossierMedia] = useState<{ id: string; items: WhatsAppMessage[] } | null>(null);

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedQ(filter.trim()), 250);
    return () => window.clearTimeout(timer);
  }, [filter]);

  // Reset composer draft, Pix drawer, and mobile panels when switching conversations.
  const prevChatIdRef = useRef(chatId);
  useEffect(() => {
    if (prevChatIdRef.current === chatId) return;
    prevChatIdRef.current = chatId;
    setComposerText("");
    setShowPixBar(false);
    setDossierMedia(null);
    setCrmOpen(false);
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

  const toggleDossier = () => {
    if (crmOpen) {
      setCrmOpen(false);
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
      try {
        localStorage.setItem(DOSSIER_STORAGE_KEY, next ? "1" : "0");
      } catch {
        // Ignore storage write failures.
      }
      return next;
    });
  };

  const toggleCrm = () => {
    setCrmOpen((prev) => !prev);
  };

  const chats = useWhatsAppChats(org.id, account?.mine ? account.id : null, {
    q: debouncedQ || undefined,
    filter: chatFilter,
  });
  // Shares React Query cache with Conversation so deep-linked chats populate the dossier immediately.
  const openMessages = useWhatsAppMessages(org.id, account?.mine ? account.id : null, chatId);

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
              <Button variant="primary" onClick={() => setDialog("connect")}>
                {w.empty.connect}
              </Button>
            ) : undefined
          }
        >
          {overview.data.on ? (manage ? w.empty.noneText : w.empty.noneAsk) : undefined}
        </EmptyState>
        {dialog === "connect" && (
          <ConnectDialog
            onClose={(id) => {
              setDialog(null);
              if (id) onPick({ account: id });
            }}
          />
        )}
      </div>
    );
  }

  const waiting = account.status !== "connected";
  const activeChat = chatId ? (openMessages.data?.pages[0]?.chat ?? all.find((c) => c.id === chatId) ?? null) : null;
  const showDossier = dossierOpen && !crmOpen && Boolean(activeChat) && account.mine;
  const filtered = Boolean(needle) || chatFilter !== "all";
  return (
    <div className="wa" data-open={chatId ? "chat" : "list"} data-dossier={showDossier ? "open" : undefined}>
      <aside className="wa-side" aria-label={w.title}>
        <header className="wa-side__head">
          <h1 className="wa-side__title">
            <WhatsAppMark size={20} />
            {w.title}
          </h1>
          <Menu
            align="end"
            label={w.more}
            trigger={<Button variant="ghost" size="sm" iconOnly icon="more" aria-label={w.more} />}
          >
            {account.mine && account.status === "connected" && (
              <MenuItem icon="edit" onSelect={() => setDialog("newChat")}>
                {w.newChat}
              </MenuItem>
            )}
            {account.manage && account.agentId && (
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
            {account.manage && account.autoReply !== undefined && (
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
              <MenuItem icon="plus" onSelect={() => setDialog("connect")}>
                {w.connectAnother}
              </MenuItem>
            )}
          </Menu>
        </header>
        <div className="wa-side__tools">
          <Select
            aria-label={w.account}
            value={account.id}
            onValueChange={(id) => onPick({ account: id })}
            options={accounts.map((a) => ({
              value: a.id,
              label: a.label,
              description: a.status === "connected" ? showPhone(a.phone) : w.status[a.status],
              leading: <StatusDot status={a.status} />,
            }))}
          />
          <SearchInput
            value={filter}
            // As long as the server takes a search.
            maxLength={200}
            onChange={(e) => setFilter(e.target.value)}
            placeholder={w.search}
            aria-label={w.search}
          />
          {/* biome-ignore lint/a11y/useSemanticElements: compact horizontal filter chip strip */}
          <div className="wa-filters" role="group" aria-label={w.filters.label}>
            {CHAT_FILTERS.map((key) => {
              const badge =
                key === "suggestions"
                  ? (account.suggestionsCount ?? 0)
                  : key === "needs_person"
                    ? (account.needsPersonCount ?? 0)
                    : key === "unread"
                      ? (account.unreadCount ?? 0)
                      : 0;
              return (
                <button
                  key={key}
                  type="button"
                  className="wa-filter"
                  data-active={chatFilter === key || undefined}
                  aria-pressed={chatFilter === key}
                  onClick={() => setChatFilter(key)}
                >
                  <span>{w.filters[key]}</span>
                  {badge > 0 && <CountBadge>{badge > 99 ? "99+" : badge}</CountBadge>}
                </button>
              );
            })}
          </div>
        </div>
        {account.manage && !waiting && account.teamDoug !== undefined && (
          <div className="wa-side__doug ac-actline">
            <span className="ac-hintline">
              <span>{w.doug.ask}</span>
              <InfoHint name={w.doug.about}>{w.doug.hint}</InfoHint>
            </span>
            <Segmented
              size="sm"
              label={w.doug.ask}
              value={account.teamDoug ? "yes" : "no"}
              disabled={update.isPending}
              options={[
                { value: "yes", label: w.doug.yes },
                { value: "no", label: w.doug.no },
              ]}
              onValueChange={(v) =>
                update.mutate(
                  { accountId: account.id, teamDoug: v === "yes" },
                  {
                    onSuccess: (saved) => toast.show(saved.teamDoug ? w.doug.on : w.doug.off),
                    onError: (e) => toast.show(say(e), "error"),
                  },
                )
              }
            />
          </div>
        )}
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
        <div className="wa-side__list">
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
          ) : shown.length === 0 ? (
            <EmptyState size="inline" title={filtered ? w.empty.noMatch : w.empty.noChatsTitle}>
              {filtered ? undefined : w.empty.noChatsText}
            </EmptyState>
          ) : (
            <>
              {shown.map((chat) => (
                <ChatRow
                  key={chat.id}
                  chat={chat}
                  photo={whatsappPhotoUrl(org.id, account.id, chat)}
                  active={chat.id === chatId}
                  suggestMode={account.agentMode === "suggest"}
                  onOpen={() => onPick({ account: account.id, chat: chat.id })}
                  w={w}
                />
              ))}
              {chats.hasNextPage && (!needle || answered) && (
                <Button
                  className="wa-side__more"
                  variant="ghost"
                  size="sm"
                  loading={chats.isFetchingNextPage}
                  onClick={() => void chats.fetchNextPage()}
                >
                  {w.loadMoreChats}
                </Button>
              )}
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
            text={composerText}
            onTextChange={setComposerText}
            showPixBar={showPixBar}
            onShowPixBarChange={setShowPixBar}
            dossierOpen={showDossier}
            onToggleDossier={toggleDossier}
            crmOpen={crmOpen}
            onToggleCrm={toggleCrm}
            onBack={() => onPick({ account: account.id })}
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
            aria-label={w.dossier.backdropClose}
            onClick={toggleDossier}
          />
          <ContactDossierPanel
            key={activeChat.id}
            account={account}
            chat={activeChat}
            onInsertText={(inserted) =>
              setComposerText((prev) => (prev.trim() ? `${prev.trimEnd()}\n${inserted}` : inserted))
            }
            onOpenPix={() => setShowPixBar(true)}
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
      {dialog === "connect" && (
        <ConnectDialog
          onClose={(id) => {
            setDialog(null);
            if (id) onPick({ account: id });
          }}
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

/** A message's words with the addresses in it as links, opened in a new tab (the same rule as the phone's). */
function BubbleText({ text }: { text: string }) {
  const parts = useMemo(() => linkParts(text), [text]);
  return (
    <span className="wa-bubble__text">
      {parts.map((part, i) =>
        part.href ? (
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
        ) : (
          part.text
        ),
      )}
    </span>
  );
}
