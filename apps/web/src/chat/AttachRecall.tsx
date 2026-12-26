import { useArtifacts } from "@dougbot/client";
import {
  draftWithRecalled,
  RECALL_HOLD_MS,
  type RecallItem,
  type RecallKind,
  type RecallMessageLike,
  type RecallMessageSource,
  recallIndexAt,
  recallItems,
  recallStep,
} from "@dougbot/client/lib/attach-recall";
import { type ComposerPlusHold, Icon, type IconName, MenuItem } from "@dougbot/ui";
import { type KeyboardEvent, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import "./attach-recall.css";

/** Each kind's mark in the list. */
const KIND_ICON: Record<RecallKind, IconName> = {
  photo: "image",
  video: "video",
  text: "document",
  document: "file",
  message: "message",
};

/** Rows on screen at once; the list scrolls past them. */
const ROWS_SHOWN = 7;
const EMPTY_ITEMS: RecallItem[] = [];

export interface AttachRecallInput<M extends RecallMessageLike = RecallMessageSource> {
  orgId: string;
  channelId: string;
  /** The conversation's messages as the page has them (newest last or first: they are sorted here). */
  messages: readonly M[];
  /** Earlier loaded pages, joined only while the recall UI is open or active. */
  olderMessages?: readonly M[];
  /** Resolves a message's display author only for the messages selected into the recall list. */
  authorOf?: (message: M) => string | undefined;
  /** When provided, gates `items`/`files` computation to when the recall panel is open or `active` is true. */
  active?: boolean;
  /** A file brought back: attached as it is, nothing uploaded. */
  onFile: (file: NonNullable<RecallItem["file"]>) => void;
  /** A message brought back: what the draft becomes (`draftWithRecalled`). */
  onText: (join: (draft: string) => string) => void;
  /** Off where nothing can be attached (a locked box). */
  enabled?: boolean;
}

/**
 * The clip that goes back in time on the web (`@dougbot/client/lib/attach-recall`): holding the composer's "+"
 * opens this conversation's past above it, the newest nearest the finger; sliding up goes further back, letting go
 * adds the item under it, sliding down calls it off. The "+" menu's "Desta conversa" opens the same list for keys.
 * Only this conversation's own files and messages: the server lists what this person already reads here.
 */
export function useAttachRecall<M extends RecallMessageLike = RecallMessageSource>({
  orgId,
  channelId,
  messages,
  olderMessages,
  authorOf,
  active,
  onFile,
  onText,
  enabled = true,
}: AttachRecallInput<M>) {
  const { t } = useTranslation();
  // Asked for only once someone reaches for the past (or the forgotten-file question needs it).
  const [wanted, setWanted] = useState(false);
  const [open, setOpen] = useState<null | { mode: "hold" | "keys"; anchor: DOMRect; startY: number }>(null);
  const [index, setIndex] = useState<number | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const needItems = enabled && (open !== null || (active ?? wanted));
  const files = useArtifacts(orgId, { channelId, kind: "file" }, enabled && wanted);
  const items = useMemo(() => {
    if (!needItems) return EMPTY_ITEMS;
    const allMessages = olderMessages && olderMessages.length > 0 ? [...olderMessages, ...messages] : messages;
    return recallItems({
      files: (files.artifacts ?? []).map((a) => ({
        id: a.id,
        version: a.version,
        title: a.title,
        kind: a.kind,
        createdAt: a.createdAt,
      })),
      messages: allMessages,
      authorOf,
    });
  }, [needItems, files.artifacts, olderMessages, messages, authorOf]);
  const fileItems = useMemo(() => (needItems ? items.filter((i) => i.file) : EMPTY_ITEMS), [needItems, items]);
  const want = useCallback(() => setWanted(true), []);
  const live = useRef({ items, index, open });
  live.current = { items, index, open };

  const take = (item: RecallItem | undefined) => {
    setOpen(null);
    setIndex(null);
    setCancelling(false);
    if (!item) return;
    if (item.file) onFile(item.file);
    else if (item.text) {
      const text = item.text;
      onText((draft) => draftWithRecalled(draft, text));
    }
  };

  const plusHold: ComposerPlusHold | undefined = enabled
    ? {
        holdMs: RECALL_HOLD_MS,
        start: (at, anchor) => {
          setWanted(true);
          setIndex(null);
          setCancelling(false);
          setOpen({ mode: "hold", anchor, startY: at.y });
          navigator.vibrate?.(8);
        },
        move: (at) => {
          const now = live.current;
          if (!now.open) return;
          const next = recallIndexAt({ y: now.open.startY }, at, now.items.length);
          setCancelling(next === "cancel");
          const value = next === "cancel" ? null : next;
          if (value !== now.index && value !== null) navigator.vibrate?.(4);
          setIndex(value);
        },
        end: (cancel) => {
          const now = live.current;
          if (cancel || now.index === null || !now.open) {
            take(undefined);
            return;
          }
          take(now.items[now.index]);
        },
      }
    : undefined;

  const openWithKeys = (anchor: DOMRect) => {
    setWanted(true);
    setCancelling(false);
    setIndex(0);
    setOpen({ mode: "keys", anchor, startY: anchor.top });
  };

  const plusItem = enabled ? (
    <MenuItem
      icon="clock"
      onSelect={() => {
        // After the menu closed: the list takes the focus, not the closing menu.
        const plus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        const anchor = plus?.getBoundingClientRect() ?? new DOMRect(16, window.innerHeight - 80, 32, 32);
        setTimeout(() => openWithKeys(anchor), 0);
      }}
    >
      {t("attachRecall.open")}
    </MenuItem>
  ) : null;

  const panel = open ? (
    <RecallPanel
      mode={open.mode}
      anchor={open.anchor}
      items={items}
      loading={files.isLoading}
      index={index}
      cancelling={cancelling}
      onIndex={setIndex}
      onTake={take}
    />
  ) : null;

  return { plusHold, plusItem, panel, wanted, want, files: fileItems };
}

function RecallPanel({
  mode,
  anchor,
  items,
  loading,
  index,
  cancelling,
  onIndex,
  onTake,
}: {
  mode: "hold" | "keys";
  anchor: DOMRect;
  items: RecallItem[];
  loading: boolean;
  index: number | null;
  cancelling: boolean;
  onIndex: (index: number | null) => void;
  onTake: (item: RecallItem | undefined) => void;
}) {
  const { t, i18n } = useTranslation();
  const list = useRef<HTMLDivElement>(null);
  const when = useMemo(
    () =>
      new Intl.DateTimeFormat(i18n.language, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }),
    [i18n.language],
  );
  // Keys: the list holds the focus; Esc or a press outside closes it.
  useEffect(() => {
    if (mode !== "keys") return;
    list.current?.focus();
    const outside = (e: PointerEvent) => {
      if (e.target instanceof Node && list.current?.parentElement?.contains(e.target)) return;
      onTake(undefined);
    };
    document.addEventListener("pointerdown", outside, true);
    return () => document.removeEventListener("pointerdown", outside, true);
  }, [mode, onTake]);
  // The chosen row stays in view as the finger goes back in time.
  useEffect(() => {
    if (index === null) return;
    list.current?.querySelector(`[data-recall="${index}"]`)?.scrollIntoView({ block: "nearest" });
  }, [index]);

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      onTake(undefined);
      return;
    }
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      onTake(index === null ? undefined : items[index]);
      return;
    }
    const next = recallStep(index, e.key, items.length);
    if (next !== index) {
      e.preventDefault();
      onIndex(next);
    }
  };

  // Newest at the bottom, nearest the "+"; older going up, where the finger slides.
  const rows: ReactNode[] = items
    .map((item, i) => (
      // biome-ignore lint/a11y/useKeyWithClickEvents: the list's own keys choose (onKeyDown above)
      <div
        key={item.key}
        id={`attach-recall-${i}`}
        role="option"
        tabIndex={-1}
        aria-selected={i === index}
        data-recall={i}
        data-highlighted={i === index ? "" : undefined}
        className="ac-menu__item attach-recall__row"
        onPointerEnter={mode === "keys" ? () => onIndex(i) : undefined}
        onClick={mode === "keys" ? () => onTake(item) : undefined}
      >
        <span className={`attach-recall__mark attach-recall__mark--${item.kind}`} aria-hidden="true">
          <Icon name={KIND_ICON[item.kind]} size={16} />
        </span>
        <span className="attach-recall__text">
          <span className="attach-recall__label">{item.label}</span>
          <span className="attach-recall__meta">
            {t(`attachRecall.kind.${item.kind}`)}
            {item.author ? ` · ${item.author}` : ""} · {when.format(new Date(item.at))}
          </span>
        </span>
      </div>
    ))
    .reverse();

  const bottom = Math.max(8, window.innerHeight - anchor.top + 8);
  const left = Math.max(8, Math.min(anchor.left - 4, window.innerWidth - 8 - 360));
  const status =
    loading && items.length === 0 ? t("attachRecall.loading") : items.length === 0 ? t("attachRecall.empty") : null;
  const foot =
    mode === "hold"
      ? cancelling
        ? t("attachRecall.cancel")
        : index === null
          ? t("attachRecall.hint")
          : t("attachRecall.release")
      : null;

  return createPortal(
    <div
      className="attach-recall"
      data-mode={mode}
      data-cancelling={cancelling ? "" : undefined}
      style={{ bottom, left, ["--recall-rows" as string]: ROWS_SHOWN }}
    >
      <div className="attach-recall__head" aria-hidden="true">
        <Icon name="clock" size={14} />
        {t("attachRecall.listLabel")}
      </div>
      <div
        ref={list}
        className="ac-menu attach-recall__list"
        role="listbox"
        aria-label={t("attachRecall.listLabel")}
        tabIndex={-1}
        aria-activedescendant={index === null ? undefined : `attach-recall-${index}`}
        onKeyDown={onKeyDown}
      >
        {status ? <div className="attach-recall__status">{status}</div> : rows}
      </div>
      {foot && (
        <div className="attach-recall__foot" aria-live="polite">
          {foot}
        </div>
      )}
    </div>,
    document.body,
  );
}
