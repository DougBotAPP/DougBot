import { Popover as RPopover } from "radix-ui";
import {
  type ComponentProps,
  type DragEvent,
  type KeyboardEvent,
  lazy,
  type ReactNode,
  type RefObject,
  Suspense,
  useEffect,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { channelQuery, insertChannelRef } from "../channel-refs";
import { cx } from "../cx";
import { composes, onScreenKeyboard } from "../device";
import { EDGE_ROOM, placeOverSelection } from "../floating";
import {
  applyFormat,
  FORMAT_KINDS,
  type FormatKind,
  formatShortcut,
  formatShortcutHint,
  insertText,
  type TextEdit,
} from "../format";
import { useScrollSides } from "../hooks/useScrollSides";
import { Icon, type IconName } from "../icons/Icon";
import { selectionRect } from "../selection-rect";
import { typedArrow } from "../typed-arrow";
import { Button } from "./Button";
import type { EmojiPickerLabels, EmojiPickerPopover as EmojiPickerPopoverType, PickerTab } from "./EmojiPicker";

const LazyEmojiPickerPopover = lazy(() => import("./EmojiPicker").then((m) => ({ default: m.EmojiPickerPopover })));

function LazyComposerEmoji({
  emoji,
  ...rest
}: {
  emoji: (EmojiPickerLabels & { button: string }) | { button: string; loadLabels: () => Promise<EmojiPickerLabels> };
} & Omit<ComponentProps<typeof EmojiPickerPopoverType>, "labels" | "align">) {
  const [resolved, setResolved] = useState<EmojiPickerLabels | null>("loadLabels" in emoji ? null : emoji);
  useEffect(() => {
    if (!("loadLabels" in emoji)) {
      setResolved(emoji);
      return;
    }
    let alive = true;
    void emoji.loadLabels().then((labels) => {
      if (alive) setResolved(labels);
    });
    return () => {
      alive = false;
    };
  }, [emoji]);
  if (!resolved) return <>{rest.trigger}</>;
  return <LazyEmojiPickerPopover {...rest} align="start" labels={resolved} />;
}

import { useAutoGrow, useLocked, useStillDefaultText } from "./Field";
import { modKey } from "./Kbd";
import { Menu, MenuItem, MenuSeparator } from "./Menu";
import { PixelStop } from "./PixelMarks";
import { Spinner } from "./Spinner";
import { VoicePlayer, type VoicePlayerLabels } from "./VoicePlayer";
import { useVoiceRecorder, type VoiceNotice, type VoiceTake, voiceRecordingSupported } from "./voice-recorder";

/** Names of the formatting buttons (also their tooltips, with the shortcut). */
export type ComposerFormatLabels = Record<FormatKind, string> & {
  /** Accessible name of the toolbar ("Formatação"). */
  toolbar: string;
  /** Put in `[…](https://)` when making a link with nothing selected ("texto"). */
  linkText?: string;
};

const FORMAT_ICON: Record<FormatKind, IconName> = {
  bold: "bold",
  italic: "italic",
  strike: "strike",
  code: "code",
  codeBlock: "codeBlock",
  link: "link",
  bulletList: "bulletList",
  numberedList: "numberedList",
  quote: "quote",
};
/** A hairline after these (inline styles | code | link | blocks). */
const FORMAT_GROUP_ENDS: FormatKind[] = ["strike", "codeBlock", "link"];

/** One "@" suggestion. `insert` is what goes after the "@" (the handle). */
export interface ComposerSuggestion {
  key: string;
  insert: string;
  label: string;
  /** "@ada · Agente · Dev". */
  description?: ReactNode;
  /** A small avatar. */
  leading?: ReactNode;
  /** "não está no canal". */
  note?: string;
  /** Consecutive items with the same group get a heading ("Neste canal", "No workspace"). */
  group?: string;
  /**
   * When true, picking this item removes the trigger token (`@…` or `[[…`) instead of inserting text, letting
   * `onPick` attach a file or switch the composer's action target.
   */
  consume?: boolean;
}

export interface ComposerMentions {
  /** Suggestions for what follows "@", already filtered and ordered. */
  search: (query: string) => ComposerSuggestion[];
  /** After an item was inserted (e.g. offer "Adicionar ao canal"). */
  onPick?: (item: ComposerSuggestion) => void;
  /** Accessible name of the list ("Pessoas e agentes"). */
  listLabel: string;
}

/** A "/" command: picking it runs `onPick` (or puts `insert` in the box). */
export interface ComposerCommand {
  key: string;
  /** "/relatório". */
  label: string;
  /** "Theo monta um documento". */
  description?: ReactNode;
  leading?: ReactNode;
  /** Text that replaces the box (e.g. "/relatório "). Defaults to `${label} `. */
  insert?: string;
  onPick?: () => void;
  /** Older or alternative names ("/rotina" for "/repetir"), never shown as items of their own. */
  aliases?: string[];
  /** Optional muted argument hint shown on the right (`"[instructions]"`). */
  hint?: string;
  /** Extra search terms matched when filtering `/…`. */
  keywords?: string[];
  /** Optional section heading when items share consecutive groups. */
  group?: string;
  /** Keep autocomplete open after picking (e.g. `/skill` inserts `/skill:` and transitions straight into skills). */
  keepOpen?: boolean;
}

export interface ComposerCommands {
  list: ComposerCommand[];
  /** Accessible name of the menu ("Comandos"). */
  listLabel: string;
}

/** An agent is working here: with an empty box, send turns into stop (a click stops right away; Esc never does). */
export interface ComposerWorking {
  /** "Parar o Theo". */
  stopLabel: string;
  onStop: () => void;
  /**
   * The conversation's pane has the stop (the redesign's "Parar", docs/adr/doug-0055-redesign-vidro.md): kept for
   * compatibility; the composer's dedicated stop stays visible either way (doug-0226).
   */
  stopInPane?: boolean;
  /** The server hasn't confirmed the stop yet: "Parando…" until it does (doug-0226). */
  stopping?: boolean;
  /** The waiting label ("Parando…"). */
  stoppingLabel?: string;
}

/**
 * Voice messages (ADR 0100). Finishing a recording attaches it; only Send calls `onTake` with the app's current draft.
 */
export interface ComposerVoice {
  /** Where this recording would go: when it changes, one under way is dropped. */
  scope: string;
  /** Asked before the microphone opens: false stops there (the app says why). */
  allowed?: () => Promise<boolean>;
  onTake: (take: VoiceTake) => void;
  /**
   * The voice eraser (ADR 0100, addendum 2026-12-15): the take's "Revisar" ends it and hands it here, to read its words
   * back before it goes, instead of `onTake`. Absent: no such button.
   */
  onReview?: (take: VoiceTake) => void;
  onNotice: (notice: VoiceNotice) => void;
  /** Each second it records, never while starting or paused: the others see "gravando áudio…". */
  onRecording?: () => void;
  labels: {
    record: string;
    /** The take's button that reads it back (`onReview`). */
    review?: string;
    recording: string;
    finish: string;
    attachment: string;
    player: VoicePlayerLabels;
    pause: string;
    resume: string;
    discard: string;
    send: string;
    listen: string;
    stopListening: string;
    /** The last seconds, counting down: "faltam 13 s". */
    left: (seconds: number) => string;
    /** Esc with text in the box asks first, in the take's row: "Apagar o áudio? O texto fica." */
    askDiscard: string;
    askDelete: string;
    askKeep: string;
  };
}

/** The clock counts down over the last seconds of the five minutes. */
const VOICE_LIMIT_S = 300;
const VOICE_COUNTDOWN_S = 15;

/** Where a key is someone else's while there is a take: another field, a menu, a picker. */
const OTHER_KEYS = "input, textarea, select, [contenteditable], [role='dialog'], [role='menu'], [role='listbox']";

function VoiceAttachment({
  take,
  labels,
  onRemove,
}: {
  take: VoiceTake;
  labels: ComposerVoice["labels"];
  onRemove: () => void;
}) {
  const [src, setSrc] = useState("");
  useLayoutEffect(() => {
    const url = URL.createObjectURL(take.blob);
    setSrc(url);
    return () => URL.revokeObjectURL(url);
  }, [take]);
  return (
    <fieldset className="ac-composer__audio" aria-label={labels.attachment}>
      {src && <VoicePlayer src={src} peaks={take.peaks} durationMs={take.durationMs} labels={labels.player} />}
      <Button
        variant="ghost"
        iconOnly
        size="sm"
        icon="close"
        aria-label={labels.discard}
        title={labels.discard}
        onClick={onRemove}
      />
    </fieldset>
  );
}

/** What takes its own click in the card; a click anywhere else in it belongs to the text box. */
const COMPOSER_CONTROLS = "button, a, input, select, textarea, label, canvas, [role='button'], [role='menuitem']";

/**
 * Dictation (docs/adr/doug-0055-redesign-vidro.md): the microphone puts what is said in the box, to read and send as
 * text. The app does the listening (its speech engine or the browser's); the box draws the button and its state.
 */
export interface ComposerDictation {
  /** Listening, or turning what was said into words. */
  state: "idle" | "listening" | "working";
  onToggle: () => void;
  labels: { start: string; stop: string; working: string };
}

/** A held "+": where the hold began, where the pointer is, and how it ended (`cancel` when the system took it). */
export interface ComposerPlusHold {
  holdMs: number;
  start: (at: { x: number; y: number }, anchor: DOMRect) => void;
  move: (at: { x: number; y: number }) => void;
  end: (cancel: boolean) => void;
}

export interface ComposerProps {
  value: string;
  onChange: (value: string) => void;
  /**
   * Called with the trimmed text on Enter (Shift+Enter adds a line) or the send button. While `working`
   * or with `agentBusy`, `opts.interrupt` says whether the person sent it with ⌘/Ctrl+Enter (stop and send).
   */
  onSend: (text: string, opts?: { interrupt?: boolean }) => void;
  /** Accessible name of the text box, e.g. "Mensagem para #eng". */
  label: string;
  placeholder?: string;
  sendLabel: string;
  attachLabel?: string;
  /** The "+" button's name when it opens a menu (attach, emoji, a voice message); `attachLabel` otherwise. */
  plusLabel?: string;
  /**
   * More things this box sends, as `MenuItem`s in the "+" menu after its own (a line between them): a row of buttons
   * over the box becomes this. With them the "+" is a menu.
   */
  plusItems?: ReactNode;
  onAttach?: () => void;
  disabled?: boolean;
  id?: string;
  className?: string;
  /** Lets the parent focus the box or insert text (e.g. "Chamar um agente"). */
  textareaRef?: React.Ref<HTMLTextAreaElement>;
  /** "@" autocomplete (combobox pattern on the text box). */
  mentions?: ComposerMentions;
  /** "/" at the start of the box opens these commands (same combobox). */
  commands?: ComposerCommands;
  /** `[[` autocompletes (e.g. wiki pages): `insert` is the title put inside `[[…]]`. */
  links?: ComposerMentions;
  /** "#" autocompletes channels: `insert` is the name put after the "#". */
  channels?: ComposerMentions;
  /** "$" or "/skill:" autocompletes skills: `insert` is the slug put after `$` or `/skill:`. */
  skills?: ComposerMentions;
  /** Context pills on a line above the text (the target agent, the active skill, a select of who answers). */
  pills?: ReactNode;
  /** The send button's tooltip, with the key hint ("Enviar ↵"). */
  sendText?: string;
  /** Formatting (bold, italic, lists…) in a bar that floats over selected text, and its ⌘/Ctrl shortcuts, writing Markdown. */
  format?: ComposerFormatLabels;
  /** The emoji button: the picker inserts at the caret. `button` names it ("Emoji"). */
  emoji?: (EmojiPickerLabels & { button: string }) | { button: string; loadLabels: () => Promise<EmojiPickerLabels> };
  /**
   * More tabs in the emoji button's picker, after Emojis (GIFs and stickers, ADR 0091): one picker with tabs, named
   * by `pickerLabels`. What a tab picks it sends itself.
   */
  pickerTabs?: PickerTab[];
  pickerLabels?: { dialog: string; tabs: string };
  /** Files picked with the attach button (when there is no `onAttach`), dropped on the box or pasted. */
  onFiles?: (files: File[]) => void;
  /**
   * Holding the "+" (the clip that goes back in time, `@dougbot/client/lib/attach-recall`): past `holdMs` the press
   * stops being a tap and the caller follows the finger until it lets go. A short press opens the "+" as before.
   */
  plusHold?: ComposerPlusHold;
  /** Inside the card, above the text (e.g. "Respondendo a Ana" with the quoted line). */
  header?: ReactNode;
  /** Inside the card, above the text's row (e.g. files being uploaded, as `ComposerFile`). */
  attachments?: ReactNode;
  /** Something is attached: the message may go without text. */
  canSendEmpty?: boolean;
  /** Not yet (e.g. uploads still running): Enter and the send button wait. */
  sendBlocked?: boolean;
  /**
   * Inside the card, above the text's row: why this text can't go and the way out (a draft past the length limit,
   * with "Enviar como arquivo"). Given together with `sendBlocked`.
   */
  notice?: ReactNode;
  /** An agent is working in this conversation (send ↔ stop). */
  working?: ComposerWorking | null;
  /**
   * An agent works here: Enter adds the message to what it is doing, ⌘/Ctrl+Enter stops it to read the message now.
   * Given on its own (without `working`) to whoever may write but not stop it: there is just no stop button.
   */
  agentBusy?: boolean;
  /**
   * Voice messages (ADR 0100). Without `dictation` the microphone records them; with it, "Gravar áudio" in the "+" menu
   * does, and the microphone dictates.
   */
  voice?: ComposerVoice;
  /** The microphone dictates (absent where neither the server nor the browser can listen: no microphone for it). */
  dictation?: ComposerDictation;
  /**
   * At the bar's right end, in the send button's place while there is nothing to send (live voice's waveform,
   * docs/adr/doug-0055-redesign-vidro.md): once there is text, Send takes its place, as in a chat app.
   */
  trailing?: ReactNode;
  /**
   * One more tool at the right, before the microphone and Send, that stays while there are words in the box (what an
   * AI can write here, as a menu): an icon `Button`, sized as the bar's others. It steps aside while a voice message
   * records.
   */
  tool?: ReactNode;
}

/**
 * A thumbnail's address: only a local object URL (`blob:`), the only kind the apps make for a picked file, through
 * `encodeURI` (which leaves such a URL as it is), so nothing from the file can reach the page as markup or as a
 * script address. Any other address shows the file's icon instead.
 */
const thumbnailSrc = (url: string | undefined) => (url?.startsWith("blob:") ? encodeURI(url) : undefined);

/** A single row even in a narrow pane. Selection follows the file through moves and upload updates. */
export function ComposerFiles({
  files,
  labels,
  onMove,
  disabled,
}: {
  files: (Omit<ComponentProps<typeof ComposerFile>, "picker"> & { key: string })[];
  labels: {
    select: (name: string, position: number) => string;
    position: (position: number) => string;
    left: string;
    right: string;
  };
  onMove: (key: string, by: -1 | 1) => void;
  disabled?: boolean;
}) {
  const [picked, setPicked] = useState<string | null>(null);
  const index = Math.max(
    0,
    files.findIndex((file) => file.key === picked),
  );
  const active = files[index];
  const selected = useRef<HTMLButtonElement>(null);
  const afterMove = useRef<"focus" | "scroll" | null>(null);
  useLayoutEffect(() => {
    if (!afterMove.current) return;
    if (afterMove.current === "focus") selected.current?.focus({ preventScroll: true });
    selected.current?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    afterMove.current = null;
  });
  if (!active) return null;
  if (files.length === 1) {
    const { key, ...file } = active;
    return <ComposerFile key={key} {...file} />;
  }
  const move = (at: number, by: -1 | 1, keyboard: boolean) => {
    const file = files[at];
    if (!file || !files[at + by] || disabled) return;
    afterMove.current = keyboard ? "focus" : "scroll";
    setPicked(file.key);
    onMove(file.key, by);
  };
  return (
    <>
      <div className="ac-composer__strip">
        {files.map(({ key, ...file }, i) => (
          <ComposerFile
            key={key}
            {...file}
            picker={(thumbnail) => (
              <button
                type="button"
                className="ac-composer__file-pick"
                ref={i === index ? selected : undefined}
                aria-pressed={i === index}
                aria-label={labels.select(file.name, i + 1)}
                disabled={disabled}
                onClick={() => setPicked(key)}
                onKeyDown={(e) => {
                  if (e.altKey || e.ctrlKey || e.metaKey || (e.key !== "ArrowLeft" && e.key !== "ArrowRight")) return;
                  e.preventDefault();
                  e.stopPropagation();
                  move(i, e.key === "ArrowLeft" ? -1 : 1, true);
                }}
              >
                {thumbnail}
                <span>{i + 1}</span>
              </button>
            )}
          />
        ))}
      </div>
      <div className="ac-composer__file-order">
        <output aria-atomic="true">
          <bdi>{active.name}</bdi>
          <span>{labels.position(index + 1)}</span>
        </output>
        <Button
          size="sm"
          icon="chevronLeft"
          aria-label={labels.left}
          disabled={disabled || index === 0}
          onClick={(e) => move(index, -1, e.detail === 0 && index === 1)}
        />
        <Button
          size="sm"
          icon="chevronRight"
          aria-label={labels.right}
          disabled={disabled || index === files.length - 1}
          onClick={(e) => move(index, 1, e.detail === 0 && index === files.length - 2)}
        />
      </div>
    </>
  );
}

/**
 * A file in the composer, as a tile beside the others: an image shows its
 * thumbnail (`preview`, a local object URL); the rest show the type, name and
 * `detail` (the size). A spinner while it uploads, remove.
 */
export function ComposerFile({
  name,
  icon = "file",
  preview,
  detail,
  status,
  statusLabel,
  removeLabel,
  retryLabel,
  onRemove,
  onRetry,
  picker,
}: {
  name: string;
  icon?: IconName;
  /** An image's thumbnail: a local object URL (`blob:`). */
  preview?: string;
  /** Under the name ("1,2 MB"). */
  detail?: string;
  status: "uploading" | "done" | "failed";
  /** Read with the name ("enviando…", "não enviado"). */
  statusLabel?: string;
  /** "Remover relatorio.pdf". */
  removeLabel: string;
  /** "Tentar de novo". */
  retryLabel?: string;
  onRemove: () => void;
  onRetry?: () => void;
  /** The selection button in a row of several, beside the separate retry and remove buttons. */
  picker?: (thumbnail?: ReactNode) => ReactNode;
}) {
  const remove = (
    <button type="button" className="ac-composer__file-remove" aria-label={removeLabel} onClick={onRemove}>
      <Icon name="close" size={14} />
    </button>
  );
  const retry =
    status === "failed" && onRetry ? (
      <button
        type="button"
        className="ac-composer__file-retry"
        aria-label={retryLabel ?? name}
        title={retryLabel}
        onClick={onRetry}
      >
        <Icon name="refresh" size={14} />
      </button>
    ) : null;
  const src = thumbnailSrc(preview);
  if (src) {
    const thumbnail = <img src={src} alt="" />;
    return (
      <span
        className="ac-composer__file ac-composer__file--image"
        data-status={status}
        aria-busy={status === "uploading" || undefined}
        title={name}
      >
        {picker ? picker(thumbnail) : thumbnail}
        {!picker && <span className="ac-visually-hidden">{name}</span>}
        {status !== "done" &&
          (status === "failed" && onRetry ? (
            <button
              type="button"
              className="ac-composer__file-state ac-composer__file-retry"
              aria-label={retryLabel ?? name}
              title={retryLabel}
              onClick={onRetry}
            >
              <Icon name="refresh" size={16} />
            </button>
          ) : (
            <span className="ac-composer__file-state" aria-hidden="true">
              {status === "uploading" ? <Spinner size={16} /> : <Icon name="alert" size={16} />}
            </span>
          ))}
        {statusLabel && <span className="ac-visually-hidden">{statusLabel}</span>}
        {remove}
      </span>
    );
  }
  return (
    <span className="ac-composer__file" data-status={status} aria-busy={status === "uploading" || undefined}>
      <span className="ac-composer__file-icon">
        {status === "uploading" ? (
          <Spinner size={16} />
        ) : (
          <Icon name={status === "failed" ? "alert" : icon} size={18} />
        )}
      </span>
      <span className="ac-composer__file-text">
        <span className="ac-composer__file-name" title={name}>
          {name}
        </span>
        {(statusLabel || detail) && (
          <span className="ac-composer__file-detail" title={statusLabel ?? detail}>
            {statusLabel ?? detail}
          </span>
        )}
      </span>
      {picker?.()}
      {retry}
      {remove}
    </span>
  );
}

/**
 * The formatting buttons, floating over the text selected in the box (`range`, null while nothing is): inside the
 * composer's card and placed from it, so it goes where the card goes, right after the text box for the Tab key. One tab stop, arrows move between them (toolbar pattern). Not in the page until the first selection, kept
 * after it to fade out.
 */
function FormatBar({
  labels,
  onFormat,
  range,
  value,
  field,
  card,
  barRef,
  onLeave,
}: {
  labels: ComposerFormatLabels;
  onFormat: (kind: FormatKind) => void;
  range: [number, number] | null;
  /** The box's text: the bar moves as the words do. */
  value: string;
  field: RefObject<HTMLTextAreaElement | null>;
  card: RefObject<HTMLDivElement | null>;
  barRef: RefObject<HTMLDivElement | null>;
  /** The focus left the bar, or Escape was pressed in it (`back`: to the text box). */
  onLeave: (to: EventTarget | null, back?: boolean) => void;
}) {
  const [focus, setFocus] = useState(0);
  const [used, setUsed] = useState(false);
  const open = range !== null;
  if (open && !used) setUsed(true);
  const start = range?.[0] ?? 0;
  const end = range?.[1] ?? 0;
  const mod = modKey();
  // biome-ignore lint/correctness/useExhaustiveDependencies: `value` is why it runs again, the words under it moved
  useLayoutEffect(() => {
    if (!open) return;
    let frame = 0;
    const place = () => {
      const el = barRef.current;
      const text = field.current;
      const column = card.current?.getBoundingClientRect();
      const origin = el?.offsetParent?.getBoundingClientRect();
      if (!el || !text || !column || !origin) return;
      el.style.maxWidth = `min(${column.width}px, 100vw - ${2 * EDGE_ROOM}px)`;
      // Its layout size: the entrance's transform would measure it smaller.
      const size = { width: el.offsetWidth, height: el.offsetHeight };
      const to = placeOverSelection(selectionRect(text, start, end), size, column, window.innerWidth);
      el.style.left = `${to.left - origin.left}px`;
      el.style.top = `${to.top - origin.top}px`;
    };
    const schedule = () => {
      if (typeof requestAnimationFrame !== "function") {
        place();
        return;
      }
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        place();
      });
    };
    const onScroll = (e: Event) => {
      const ta = field.current;
      if (!ta) return;
      const target = e.target;
      if (target === ta || (target instanceof Node && target.contains(ta))) schedule();
    };
    place();
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", schedule);
    return () => {
      if (frame) cancelAnimationFrame(frame);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", schedule);
    };
  }, [open, start, end, value, field, card, barRef]);
  if (!used) return null;
  const move = (i: number) => {
    const next = (i + FORMAT_KINDS.length) % FORMAT_KINDS.length;
    setFocus(next);
    barRef.current?.querySelectorAll<HTMLButtonElement>("button")[next]?.focus();
  };
  return (
    <div
      ref={barRef}
      className="ac-formatbar"
      role="toolbar"
      aria-label={labels.toolbar}
      data-open={open || undefined}
      aria-hidden={!open || undefined}
      inert={!open}
      // Keep the text box's focus and selection, also on the room between the buttons.
      onMouseDown={(e) => e.preventDefault()}
      onBlur={(e) => onLeave(e.relatedTarget)}
      onKeyDown={(e) => {
        if (e.key === "ArrowRight") move(focus + 1);
        else if (e.key === "ArrowLeft") move(focus - 1);
        else if (e.key === "Home") move(0);
        else if (e.key === "End") move(FORMAT_KINDS.length - 1);
        else if (e.key === "Escape") {
          e.stopPropagation();
          onLeave(null, true);
        } else return;
        e.preventDefault();
      }}
    >
      <FormatRow>
        {FORMAT_KINDS.map((kind, i) => {
          const hint = formatShortcutHint(kind, mod);
          return (
            <span
              key={kind}
              className="ac-formatbar__item"
              data-group-end={FORMAT_GROUP_ENDS.includes(kind) || undefined}
            >
              <button
                type="button"
                className="ac-formatbar__btn"
                aria-label={labels[kind]}
                title={hint ? `${labels[kind]} (${hint})` : labels[kind]}
                tabIndex={i === focus ? 0 : -1}
                onFocus={() => setFocus(i)}
                onClick={() => onFormat(kind)}
              >
                <Icon name={FORMAT_ICON[kind]} size={16} />
              </button>
            </span>
          );
        })}
      </FormatRow>
    </div>
  );
}

/**
 * The bar's one row of buttons, scrolling sideways with faded ends when the composer is narrower than it (a phone):
 * wrapped, its last row ended short of the bar's edge. Its own component so its scroller exists when the hook first
 * measures it: the bar renders nothing until the first selection.
 */
function FormatRow({ children }: { children: ReactNode }) {
  const row = useRef<HTMLDivElement>(null);
  const more = useScrollSides(row);
  return (
    <div ref={row} className="ac-formatbar__row" data-more={more}>
      {children}
    </div>
  );
}

/** "[[que" right before the caret (no "]]" or line break yet). */
export function linkQuery(text: string, caret: number): { start: number; query: string } | null {
  const before = text.slice(0, caret);
  const at = before.lastIndexOf("[[");
  if (at < 0) return null;
  const query = before.slice(at + 2);
  if (/[\]\n[]/.test(query) || query.length > 80) return null;
  return { start: at, query };
}

const CURRENCY_SKILL_QUERY_RE = /^\d+(?:[.,_]\d+)*(?:[kmb])?(?:[-–]\d+(?:[.,_]\d+)*(?:[kmb])?)?(?:\/[a-zA-Z]{1,16})?$/i;

/**
 * "$que" right before the caret (ignoring currency/quantity amounts like $50, $10k, R$100, $5-10, $20/month),
 * or "/skill:que" at the start of the composer.
 */
export function skillQuery(text: string, caret: number): { start: number; query: string } | null {
  const safeCaret = Math.max(0, Math.min(caret, text.length));
  const before = text.slice(0, safeCaret);
  const dollar = /(?:^|[\s([{"'“‘])\$([^\s]*)$/.exec(before);
  if (!dollar) return null;
  const query = dollar[1] ?? "";
  if (query && (/^\d/.test(query) || CURRENCY_SKILL_QUERY_RE.test(query))) return null;
  const start = before.lastIndexOf("$");
  return start < 0 ? null : { start, query };
}

const stripLeadingSlash = (s: string) => (s.startsWith("/") ? s.slice(1) : s).toLowerCase();

function rankSlashCommandItems(list: readonly ComposerCommand[], rawQuery: string): ComposerCommand[] {
  const q = stripLeadingSlash(rawQuery.trim());
  if (!q) return [...list];
  const scored: { item: ComposerCommand; score: number; index: number }[] = [];
  for (let i = 0; i < list.length; i++) {
    const c = list[i];
    if (!c) continue;
    const primary = stripLeadingSlash(c.label);
    const aliases = (c.aliases ?? []).map(stripLeadingSlash);
    const keywords = (c.keywords ?? []).map((k) => k.toLowerCase());
    const desc = typeof c.description === "string" ? c.description.toLowerCase() : "";
    let score = 0;
    if (primary === q) score = 1000;
    else if (aliases.includes(q)) score = 950;
    else if (primary.startsWith(q)) score = 850;
    else if (aliases.some((a) => a.startsWith(q))) score = 800;
    else if (primary.includes(q)) score = 650;
    else if (aliases.some((a) => a.includes(q))) score = 600;
    else if (keywords.some((k) => k.startsWith(q))) score = 450;
    else if (keywords.some((k) => k.includes(q))) score = 350;
    else if (desc.includes(q)) score = 200;
    if (score > 0) scored.push({ item: c, score, index: i });
  }
  scored.sort((a, b) => b.score - a.score || a.index - b.index);
  return scored.map((s) => s.item);
}

/** "@que" right before the caret (start of text or after a space or bracket). */
export function mentionQuery(text: string, caret: number): { start: number; query: string } | null {
  const m = text.slice(0, caret).match(/(^|[\s(])@([\p{L}\p{N}_-]{0,32})$/u);
  if (!m) return null;
  const query = m[2] ?? "";
  return { start: caret - query.length - 1, query };
}

/**
 * The placeholder on one line, whatever the box's width (a phone, a task's side panel): the tip after its " · " goes
 * when all of it doesn't fit, and what's left ends in "…" (CSS) if even that doesn't. Measured, not guessed from the
 * window, because a focused field never ends it in "…" (the browser drops the ellipsis while editing).
 */
function useOneLinePlaceholder(ref: RefObject<HTMLTextAreaElement | null>, placeholder: string | undefined) {
  const [fits, setFits] = useState(true);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || !placeholder?.includes(" · ")) return;
    const pen = document.createElement("canvas").getContext("2d");
    if (!pen) return;
    let live = true;
    const measure = () => {
      // Hidden (a closed panel): it keeps the last answer.
      if (!live || !el.clientWidth) return;
      const s = getComputedStyle(el);
      pen.font = `${s.fontStyle} ${s.fontWeight} ${s.fontSize} ${s.fontFamily}`;
      // A style not computed yet gives "" (NaN), which would read as no room at all.
      const room = el.clientWidth - (Number.parseFloat(s.paddingLeft) || 0) - (Number.parseFloat(s.paddingRight) || 0);
      setFits(pen.measureText(placeholder).width + 2 <= room);
    };
    measure();
    // The web font may land after the first measure, a little wider than the fallback.
    void document.fonts?.ready.then(measure);
    const watch = typeof ResizeObserver === "function" ? new ResizeObserver(measure) : null;
    watch?.observe(el);
    return () => {
      live = false;
      watch?.disconnect();
    };
  }, [ref, placeholder]);
  return fits ? placeholder : placeholder?.split(" · ")[0];
}

/**
 * The chat message box, one row: attach and emoji, the text, the microphone and send (primary, icon only). The row
 * grows with the text, its buttons staying at the bottom. Formatting floats over selected text. Focus on the whole box.
 */
export function Composer({
  value,
  onChange,
  onSend,
  label,
  placeholder,
  sendLabel,
  attachLabel,
  plusLabel,
  plusItems,
  onAttach,
  disabled: off,
  id,
  className,
  textareaRef,
  mentions,
  commands,
  links,
  channels,
  skills,
  pills,
  sendText,
  format,
  emoji,
  pickerTabs,
  pickerLabels,
  onFiles,
  plusHold,
  header,
  attachments,
  notice,
  canSendEmpty,
  sendBlocked,
  working,
  agentBusy,
  voice,
  dictation,
  trailing,
  tool,
}: ComposerProps) {
  const locked = useLocked();
  const disabled = off || locked;
  const ref = useRef<HTMLTextAreaElement>(null);
  const shownPlaceholder = useOneLinePlaceholder(ref, placeholder);
  const wave = useRef<HTMLCanvasElement>(null);
  const [audio, setAudio] = useState<VoiceTake | null>(null);
  // Esc with text in the box: the take's row asks before deleting the audio.
  const [asking, setAsking] = useState(false);
  const keyOwner = useRef<(e: globalThis.KeyboardEvent) => boolean>(() => false);
  const rec = useVoiceRecorder(
    voice && { ...voice, onTake: setAudio, onKey: (event) => keyOwner.current(event) },
    wave,
  );
  const [emojiOpen, setEmojiOpen] = useState(false);
  const [emojiLoaded, setEmojiLoaded] = useState(false);
  if (emojiOpen && !emojiLoaded) setEmojiLoaded(true);
  const recording = rec.active;
  if (asking && !recording && !audio) setAsking(false);
  const { discard } = rec;
  const scope = voice?.scope;
  // biome-ignore lint/correctness/useExhaustiveDependencies: `scope` is why it runs
  useLayoutEffect(() => {
    setAudio(null);
    setAsking(false);
    return () => discard(false);
  }, [scope, discard]);
  const box = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!audio || onScreenKeyboard()) return;
    if (document.activeElement === document.body || box.current?.contains(document.activeElement))
      ref.current?.focus({ preventScroll: true });
  }, [audio]);
  const fileInput = useRef<HTMLInputElement>(null);
  const bar = useRef<HTMLDivElement>(null);
  // The text selected in the box, while the box (or the formatting bar over it) has the focus.
  const [selected, setSelected] = useState<[number, number] | null>(null);
  const notePicked = (start: number, end: number) =>
    setSelected((was) => (start === end ? null : was?.[0] === start && was[1] === end ? was : [start, end]));
  const listId = useId();
  useImperativeHandle(textareaRef, () => ref.current as HTMLTextAreaElement, []);
  useStillDefaultText(ref);
  // The "@…" being typed, and the one the person closed with Esc.
  const [token, setToken] = useState<{ start: number; query: string } | null>(null);
  // `[[que` being typed (wiki links).
  const [linkToken, setLinkToken] = useState<{ start: number; query: string } | null>(null);
  // "#que" being typed (channels).
  const [channelToken, setChannelToken] = useState<{ start: number; query: string } | null>(null);
  // "$que" being typed (skills).
  const [skillToken, setSkillToken] = useState<{ start: number; query: string } | null>(null);
  const [dismissed, setDismissed] = useState<number | null>(null);
  const pickedSlash = useRef<string | null>(null);
  const [active, setActive] = useState(0);
  const [dragging, setDragging] = useState(false);
  const caretAfter = useRef<number | null>(null);
  // A selection to restore after the text changes (formatting, an emoji).
  const selectAfter = useRef<[number, number] | null>(null);

  useAutoGrow(ref, value);
  // Once the text is in: the caret after an inserted mention, or a selection put back.
  useLayoutEffect(() => {
    // The box emptied without a keystroke (the message went out, a draft was cleared): no list stays open over it.
    if (!value) {
      setToken(null);
      setLinkToken(null);
      setChannelToken(null);
      setSkillToken(null);
      if (pickedSlash.current !== null) {
        pickedSlash.current = null;
        setDismissed((d) => (d === -1 ? null : d));
      }
      setDismissed((d) => (d === -2 ? null : d));
    }
    const el = ref.current;
    if (!el) return;
    if (caretAfter.current !== null) {
      el.setSelectionRange(caretAfter.current, caretAfter.current);
      caretAfter.current = null;
    }
    if (selectAfter.current) {
      el.focus();
      el.setSelectionRange(...selectAfter.current);
      selectAfter.current = null;
    }
  }, [value]);

  /** Replaces the text and selection (formatting, emoji), keeping the focus in the box. */
  const edit = (next: TextEdit) => {
    const el = ref.current;
    notePicked(next.start, next.end);
    if (next.value === value) {
      el?.focus();
      el?.setSelectionRange(next.start, next.end);
      return;
    }
    selectAfter.current = [next.start, next.end];
    onChange(next.value);
  };
  const selection = () => {
    const el = ref.current;
    return { start: el?.selectionStart ?? value.length, end: el?.selectionEnd ?? value.length };
  };
  const applyKind = (kind: FormatKind) => {
    const { start, end } = selection();
    edit(applyFormat(value, start, end, kind, { link: format?.linkText }));
  };
  const insertEmoji = (e: string) => {
    const { start, end } = selection();
    edit(insertText(value, start, end, e));
  };
  const files = (list: FileList | null | undefined) => Array.from(list ?? []);
  const hasFiles = (e: DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes("Files");

  // "/" commands: only while the box is "/command" (letters, digits, accents or hyphens; no space or colon yet).
  const slash = commands ? /^\/([\p{L}\p{N}_-]*)$/u.exec(value) : null;
  const slashItems: ComposerSuggestion[] =
    slash && dismissed !== -1
      ? rankSlashCommandItems(commands?.list ?? [], slash[1] ?? "").map((c) => ({
          key: c.key,
          insert: c.insert ?? `${c.label} `,
          label: c.label,
          description: c.description,
          leading: c.leading,
          ...(c.hint ? { note: c.hint } : {}),
          ...(c.group ? { group: c.group } : {}),
        }))
      : [];
  const slashSkill = skills && dismissed !== -2 ? /^\/skill:([a-zA-Z0-9_-]*)$/.exec(value) : null;
  const skillItems = skills
    ? slashSkill
      ? skills.search(slashSkill[1] ?? "")
      : skillToken && skillToken.start !== dismissed
        ? skills.search(skillToken.query)
        : []
    : [];
  const mentionItems = mentions && token && token.start !== dismissed ? mentions.search(token.query) : [];
  const linkItems = links && linkToken && linkToken.start !== dismissed ? links.search(linkToken.query) : [];
  const channelItems =
    channels && channelToken && channelToken.start !== dismissed ? channels.search(channelToken.query) : [];
  const items =
    slashItems.length > 0
      ? slashItems
      : skillItems.length > 0
        ? skillItems
        : linkItems.length > 0
          ? linkItems
          : channelItems.length > 0
            ? channelItems
            : mentionItems;
  const isSlash = slashItems.length > 0;
  const isSkill = !isSlash && skillItems.length > 0;
  const isLink = !isSlash && !isSkill && linkItems.length > 0;
  const isChannel = !isSlash && !isSkill && !isLink && channelItems.length > 0;
  const open = !recording && items.length > 0;
  const current = Math.min(active, Math.max(0, items.length - 1));

  const track = (text: string, caret: number) => {
    if (links) {
      const nextLink = linkQuery(text, caret);
      const nextLinkStart = nextLink?.start;
      const nextLinkQuery = nextLink?.query;
      const curLinkStart = linkToken?.start;
      const curLinkQuery = linkToken?.query;
      if (nextLinkStart !== curLinkStart || nextLinkQuery !== curLinkQuery) {
        setLinkToken(nextLink);
        setActive(0);
      }
    }
    const nextChannel = channels ? channelQuery(text, caret) : null;
    const nextChannelStart = nextChannel?.start;
    const nextChannelQuery = nextChannel?.query;
    const curChannelStart = channelToken?.start;
    const curChannelQuery = channelToken?.query;
    if (channels && (nextChannelStart !== curChannelStart || nextChannelQuery !== curChannelQuery)) {
      setChannelToken(nextChannel);
      setActive(0);
    }
    const nextSkill = skills ? skillQuery(text, caret) : null;
    const nextSkillStart = nextSkill?.start;
    const nextSkillQuery = nextSkill?.query;
    const curSkillStart = skillToken?.start;
    const curSkillQuery = skillToken?.query;
    if (skills && (nextSkillStart !== curSkillStart || nextSkillQuery !== curSkillQuery)) {
      setSkillToken(nextSkill);
      setActive(0);
    }
    if (!mentions) {
      if (
        dismissed !== null &&
        dismissed !== -1 &&
        dismissed !== -2 &&
        nextChannelStart !== dismissed &&
        nextSkillStart !== dismissed
      ) {
        setDismissed(null);
      }
      return;
    }
    const next = mentionQuery(text, caret);
    const nextStart = next?.start;
    const nextQuery = next?.query;
    const curStart = token?.start;
    const curQuery = token?.query;
    if (nextStart !== curStart || nextQuery !== curQuery) {
      setToken(next);
      setActive(0);
    }
    // A closed "@", "#" or "$" list stays closed while its token is still being typed.
    if (
      dismissed !== null &&
      dismissed !== -1 &&
      dismissed !== -2 &&
      nextStart !== dismissed &&
      nextChannelStart !== dismissed &&
      nextSkillStart !== dismissed
    ) {
      setDismissed(null);
    }
  };

  const pick = (item: ComposerSuggestion) => {
    if (isSlash) {
      const command = commands?.list.find((c) => c.key === item.key);
      caretAfter.current = item.insert.length;
      if (command?.keepOpen) {
        pickedSlash.current = null;
        setDismissed(null);
        setActive(0);
      } else if (!command?.onPick) {
        pickedSlash.current = item.insert;
        setDismissed(-1);
      }
      onChange(item.insert);
      command?.onPick?.();
      return;
    }
    if (isSkill) {
      if (slashSkill) {
        const inserted = `/skill:${item.insert} `;
        const next = inserted + value.slice(slashSkill[0].length).replace(/^ /, "");
        caretAfter.current = inserted.length;
        setSkillToken(null);
        onChange(next);
        skills?.onPick?.(item);
        return;
      }
      if (skillToken) {
        const caret = skillToken.start + 1 + skillToken.query.length;
        const inserted = `$${item.insert} `;
        const next = value.slice(0, skillToken.start) + inserted + value.slice(caret).replace(/^ /, "");
        caretAfter.current = skillToken.start + inserted.length;
        setSkillToken(null);
        onChange(next);
        skills?.onPick?.(item);
        return;
      }
    }
    if (isLink && linkToken) {
      const end = linkToken.start + 2 + linkToken.query.length;
      const tail = value.slice(end).replace(/^\]\]\s?/, "");
      const inserted = item.consume ? "" : `[[${item.insert}]] `;
      const next = value.slice(0, linkToken.start) + inserted + tail;
      caretAfter.current = linkToken.start + inserted.length;
      setLinkToken(null);
      onChange(next);
      links?.onPick?.(item);
      return;
    }
    if (isChannel && channelToken) {
      const next = insertChannelRef(value, channelToken, item.insert);
      caretAfter.current = next.caret;
      setChannelToken(null);
      onChange(next.text);
      channels?.onPick?.(item);
      return;
    }
    if (!token) return;
    const caret = token.start + 1 + token.query.length;
    const tail = value.slice(caret).replace(/^ /, "");
    const inserted = item.consume ? "" : `@${item.insert} `;
    const next = value.slice(0, token.start) + inserted + tail;
    caretAfter.current = token.start + inserted.length;
    setToken(null);
    onChange(next);
    mentions?.onPick?.(item);
  };

  const typed = Boolean(value.trim());
  const hasDraft = typed || canSendEmpty || Boolean(audio);
  const ready = hasDraft && !disabled && !sendBlocked && !recording;
  // An agent at work has its own dedicated stop control, whatever the box holds or shows (doug-0226: also with a
  // draft, a recording, an attached audio or the DM pane open). It never replaces the send button.
  const canStopHere = Boolean(working);
  const [pressed, setPressed] = useState(false);
  // Each send pops the button where it is with a soft lime glow (docs/adr/doug-0060-animations.md): the count's parity
  // names the animation, so a send right after another plays it again.
  const [sent, setSent] = useState(0);
  // The press flash; cleared if the composer goes away first (a stop that ends the run unmounts it).
  const pressTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => clearTimeout(pressTimer.current ?? undefined), []);
  const press = () => {
    setPressed(true);
    clearTimeout(pressTimer.current ?? undefined);
    pressTimer.current = setTimeout(() => setPressed(false), 160);
  };
  const stop = () => {
    if (!working || working.stopping) return;
    press();
    working.onStop();
  };
  const send = (alt = false) => {
    if (!ready) return;
    if (audio && voice) {
      setAudio(null);
      voice.onTake(audio);
    } else if (working || agentBusy) onSend(value.trim(), { interrupt: Boolean(agentBusy) && alt });
    else onSend(value.trim());
    setSent((n) => n + 1);
    // Keep typing: focus stays in the box (also after clicking the send button).
    ref.current?.focus();
  };

  const dismiss = () =>
    setDismissed(
      isSlash
        ? -1
        : isSkill
          ? slashSkill
            ? -2
            : (skillToken?.start ?? null)
          : isLink
            ? (linkToken?.start ?? null)
            : isChannel
              ? (channelToken?.start ?? null)
              : (token?.start ?? null),
    );

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    // Choosing and confirming a word in an input method takes Enter, Tab, Esc and the arrows: none is the box's.
    if (composes(e.nativeEvent)) return;
    // A layer above already closed on this Esc: the suggestions, or a card that opened under the pointer and left the
    // focus here. It is spent: it stops no agent, and the page's own Esc (an inbox reply closes on it) never sees it.
    if (e.key === "Escape" && e.defaultPrevented) {
      e.stopPropagation();
      return;
    }
    const kind = format ? formatShortcut(e) : null;
    // ⌘K links the selected words; with none selected it opens the command palette, as everywhere else.
    if (kind && !(kind === "link" && e.currentTarget.selectionStart === e.currentTarget.selectionEnd)) {
      e.preventDefault();
      e.stopPropagation();
      applyKind(kind);
      return;
    }
    if (open) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const step = e.key === "ArrowDown" ? 1 : -1;
        setActive((current + step + items.length) % items.length);
        return;
      }
      const item = items[current];
      // The first Enter picks, even on a name typed in full ("oi @ada"): people press it to choose, and a message
      // holding only the name went out by mistake. With the list closed by the pick, the next Enter sends.
      if (e.key === "Tab" || e.key === "Enter") {
        e.preventDefault();
        if (item) pick(item);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        dismiss();
        return;
      }
    }
    if (audio && asking && (e.key === "Escape" || e.key === "Enter")) {
      e.preventDefault();
      e.stopPropagation();
      keepTake();
      return;
    }
    if (e.key === "Escape" && audio) {
      e.preventDefault();
      e.stopPropagation();
      if (typed) setAsking(true);
      else removeTake();
      return;
    }
    // On-screen keyboards: Enter is a new line; the send button sends.
    if (e.key === "Enter" && !e.shiftKey && !onScreenKeyboard()) {
      e.preventDefault();
      if (!audio || !e.repeat) send(e.metaKey || e.ctrlKey);
    }
  };

  const removeTake = () => {
    if (audio) {
      setAudio(null);
      voice?.onNotice("deleted");
    } else discard(true);
    if (!onScreenKeyboard()) ref.current?.focus();
  };
  const keepTake = () => {
    setAsking(false);
    if (!recording) ref.current?.focus();
  };
  useLayoutEffect(() => {
    keyOwner.current = (e) => {
      const target = e.target instanceof Element ? e.target : null;
      if (asking) {
        if (e.key === "Escape" || (e.key === "Enter" && !target?.closest(".ac-composer__voice-ask button"))) {
          e.preventDefault();
          e.stopPropagation();
          keepTake();
        }
        return true;
      }
      if (target?.closest("button, a") && e.key !== "Escape") return true;
      const layer = target?.closest(OTHER_KEYS);
      if (layer && layer !== ref.current && !layer.contains(box.current)) return true;
      if (e.key === "Escape" && typed) {
        e.preventDefault();
        e.stopPropagation();
        if (rec.phase === "rec" && !rec.hold) rec.togglePause();
        setAsking(true);
        return true;
      }
      return false;
    };
  });
  const hasMic = Boolean(voice) && !disabled && !audio && voiceRecordingSupported();
  const showRecordButton = hasMic && !dictation;
  const showDictation = dictation && !disabled && !recording;
  // With dictation on the microphone, a voice message starts from the "+" menu.
  const recordInMenu = hasMic && Boolean(dictation) && !recording;
  const emojiOn = Boolean(emoji) && !disabled;
  const morePlus = Boolean(plusItems) && !disabled;
  const plusMenu = Boolean(attachLabel) && (emojiOn || recordInMenu || morePlus);
  const canAttach = Boolean(onAttach || onFiles);
  const triggerAttach = () => {
    if (onAttach) onAttach();
    else if (onFiles) fileInput.current?.click();
  };
  // The held "+": a pointer press is taken before the menu sees it (Radix opens on pointerdown), so a short one opens
  // it on release and a long one becomes the hold. Keys still open it as always.
  const [plusOpen, setPlusOpen] = useState(false);
  const plusPress = useRef<{ timer: number; held: boolean } | null>(null);
  const endPlusPress = (cancel: boolean) => {
    const press = plusPress.current;
    plusPress.current = null;
    if (!press) return null;
    window.clearTimeout(press.timer);
    if (press.held) plusHold?.end(cancel);
    return press;
  };
  // biome-ignore lint/correctness/useExhaustiveDependencies: a hold still down when the box goes ends with it, once
  useEffect(() => () => void endPlusPress(true), []);
  const plusHoldProps = plusHold
    ? {
        className: "ac-composer__plus-hold",
        onPointerDownCapture: (e: React.PointerEvent<HTMLSpanElement>) => {
          if (disabled || e.button !== 0 || e.ctrlKey || e.metaKey) return;
          e.preventDefault();
          endPlusPress(true);
          const el = e.currentTarget;
          try {
            el.setPointerCapture(e.pointerId);
          } catch {}
          const at = { x: e.clientX, y: e.clientY };
          const press = { timer: 0, held: false };
          press.timer = window.setTimeout(() => {
            press.held = true;
            plusHold.start(at, el.getBoundingClientRect());
          }, plusHold.holdMs);
          plusPress.current = press;
        },
        onPointerMove: (e: React.PointerEvent<HTMLSpanElement>) => {
          if (plusPress.current?.held) plusHold.move({ x: e.clientX, y: e.clientY });
        },
        onPointerUp: () => {
          const press = endPlusPress(false);
          if (!press || press.held) return;
          if (plusMenu) setPlusOpen(true);
          else if (canAttach) triggerAttach();
        },
        onPointerCancel: () => void endPlusPress(true),
        // The click after a pointer press was handled on release; a key's click (detail 0) goes on.
        onClickCapture: (e: React.MouseEvent<HTMLSpanElement>) => {
          if (e.detail === 0) return;
          e.preventDefault();
          e.stopPropagation();
        },
        // A long touch is the hold, not the page's own menu.
        onContextMenu: (e: React.MouseEvent<HTMLSpanElement>) => e.preventDefault(),
      }
    : null;
  const dictationLabel = dictation
    ? dictation.state === "listening"
      ? dictation.labels.stop
      : dictation.state === "working"
        ? dictation.labels.working
        : dictation.labels.start
    : "";
  const countdown = VOICE_LIMIT_S - rec.seconds;
  const counting = recording && countdown <= VOICE_COUNTDOWN_S;
  const paused = rec.phase === "paused";
  const pauseLabel = paused ? voice?.labels.resume : voice?.labels.pause;
  const listenLabel = rec.listening ? voice?.labels.stopListening : voice?.labels.listen;

  const take = (voice: ComposerVoice) =>
    asking ? (
      // biome-ignore lint/a11y/useSemanticElements: a question and its two answers, named as one
      <div className="ac-composer__voice-ask ac-actline" role="group" aria-label={voice.labels.attachment}>
        <span aria-live="polite">{voice.labels.askDiscard}</span>
        <span className="ac-acts">
          <Button variant="ghost" size="sm" className="ac-composer__voice-trash" onClick={removeTake}>
            {voice.labels.askDelete}
          </Button>
          <Button size="sm" onClick={keepTake}>
            {voice.labels.askKeep}
          </Button>
        </span>
      </div>
    ) : audio ? (
      <VoiceAttachment take={audio} labels={voice.labels} onRemove={removeTake} />
    ) : (
      // biome-ignore lint/a11y/useSemanticElements: a recording's controls, named as one
      <div
        className="ac-composer__row ac-composer__voice"
        role="group"
        aria-label={paused ? voice.labels.listen : voice.labels.recording}
      >
        {paused ? (
          <Button
            size="sm"
            iconOnly
            icon={rec.listening ? "pause" : "play"}
            className="ac-composer__listen"
            aria-label={listenLabel}
            title={listenLabel}
            aria-keyshortcuts="Space"
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => void rec.toggleListening()}
          />
        ) : (
          <span className="ac-composer__voice-dot" aria-hidden="true" />
        )}
        <span className="ac-composer__voice-clock">
          <span ref={rec.timer} className="ac-composer__voice-time">
            0:00
          </span>
          {counting && (
            <span className="ac-composer__voice-left" role="timer" aria-label={voice.labels.left(countdown)}>
              <span>{voice.labels.left(countdown)}</span>
              <span aria-hidden="true">−0:{String(countdown).padStart(2, "0")}</span>
            </span>
          )}
        </span>
        <canvas ref={wave} className="ac-composer__wave" onPointerDown={rec.onWavePointerDown} />
        {voice.onReview && voice.labels.review && (
          <Button
            variant="ghost"
            size="sm"
            icon="edit"
            className="ac-composer__voice-review"
            aria-label={voice.labels.review}
            title={voice.labels.review}
            onClick={() => void rec.send("review")}
          >
            {voice.labels.review}
          </Button>
        )}
        <Button
          variant="ghost"
          iconOnly
          size="sm"
          icon="trash"
          className="ac-composer__voice-trash"
          aria-label={voice.labels.discard}
          aria-keyshortcuts="Escape"
          title={voice.labels.discard}
          onClick={() => rec.discard(true)}
        />
        {!rec.hold && (
          <>
            <Button
              size="sm"
              iconOnly
              icon={paused ? "mic" : "pause"}
              aria-label={pauseLabel}
              title={pauseLabel}
              onMouseDown={(event) => event.preventDefault()}
              onClick={rec.togglePause}
            />
            <Button
              variant="primary"
              size="sm"
              iconOnly
              icon="check"
              aria-label={voice.labels.finish}
              aria-keyshortcuts="Enter"
              title={voice.labels.finish}
              onClick={() => void rec.send()}
            />
          </>
        )}
      </div>
    );

  const optionId = (i: number) => `${listId}-${i}`;
  // Arrow keys move the highlight through a list that scrolls: keep it in view.
  useEffect(() => {
    if (open) document.getElementById(`${listId}-${current}`)?.scrollIntoView?.({ block: "nearest" });
  }, [open, current, listId]);
  const textarea = (
    <textarea
      ref={ref}
      id={id}
      rows={1}
      aria-label={label}
      placeholder={shownPlaceholder}
      value={value}
      disabled={disabled}
      onChange={(e) => {
        if (
          dismissed === -1 &&
          (!e.target.value.startsWith("/") || (pickedSlash.current !== null && e.target.value !== pickedSlash.current))
        ) {
          pickedSlash.current = null;
          setDismissed(null);
        }
        if (dismissed === -2 && !e.target.value.startsWith("/skill:")) {
          setDismissed(null);
        }
        // Doug: "->" typed becomes "→" (outside code), the caret right after it.
        const arrow = typedArrow(value, e.target.value, e.target.selectionStart ?? 0);
        if (arrow) {
          caretAfter.current = arrow.start;
          onChange(arrow.value);
          return;
        }
        onChange(e.target.value);
        track(e.target.value, e.target.selectionStart ?? e.target.value.length);
        notePicked(e.target.selectionStart ?? 0, e.target.selectionEnd ?? 0);
      }}
      onSelect={(e) => {
        track(e.currentTarget.value, e.currentTarget.selectionStart ?? 0);
        notePicked(e.currentTarget.selectionStart ?? 0, e.currentTarget.selectionEnd ?? 0);
      }}
      onFocus={(e) => {
        notePicked(e.currentTarget.selectionStart ?? 0, e.currentTarget.selectionEnd ?? 0);
      }}
      // To the formatting bar (the Tab key): the selection is still what it formats.
      onBlur={(e) => {
        if (!(e.relatedTarget instanceof Node && bar.current?.contains(e.relatedTarget))) setSelected(null);
      }}
      onKeyDown={onKeyDown}
      onPaste={(e) => {
        const pasted = files(e.clipboardData?.files);
        if (!onFiles || pasted.length === 0) return;
        e.preventDefault();
        onFiles(pasted);
      }}
      {...(mentions || commands || links || channels || skills
        ? {
            role: "combobox",
            "aria-autocomplete": "list" as const,
            "aria-expanded": open,
            "aria-controls": open ? listId : undefined,
            "aria-activedescendant": open ? optionId(current) : undefined,
          }
        : {})}
    />
  );

  const sendTitle = audio && voice ? voice.labels.send : sendText ? `${sendText} ↵` : undefined;

  // What its buttons show, said on the box itself: the sheets read these attributes instead of a `:has()` over the
  // buttons, which the engine checks again on every change inside the box.
  const sendable = ready;
  const stopLabel = working?.stopping ? (working.stoppingLabel ?? working.stopLabel) : working?.stopLabel;
  const stopButton =
    canStopHere && working && stopLabel ? (
      <button
        type="button"
        className="ac-composer__stop"
        aria-label={stopLabel}
        title={stopLabel}
        onClick={stop}
        data-mode="stop"
        data-stopping={working.stopping || undefined}
        disabled={Boolean(working.stopping)}
      >
        <PixelStop size={16} animated={!working.stopping} dim={Boolean(working.stopping)} />
      </button>
    ) : null;
  const micShown = showRecordButton || showDictation;
  return (
    // biome-ignore lint/complexity/noUselessFragments: the popover and its conditional content return as one tree.
    <>
      <RPopover.Root
        open={open}
        onOpenChange={(o) => {
          if (!o && open) dismiss();
        }}
      >
        <RPopover.Anchor asChild>
          {/* biome-ignore lint/a11y/noStaticElementInteractions: files dropped anywhere on the card (the attach button is the accessible way), and its empty room is part of the text box, as a mouse sees it */}
          <div
            ref={box}
            className={cx("ac-composer", className)}
            data-trailing={trailing ? "" : undefined}
            data-typed={typed || undefined}
            data-sendable={sendable || undefined}
            data-mic={micShown || undefined}
            data-disabled={disabled || undefined}
            data-dragging={dragging || undefined}
            data-voice={recording ? rec.phase : undefined}
            data-esc-layer={recording || audio || attachments ? "" : undefined}
            onMouseDown={(e) => {
              if (recording || (e.target as HTMLElement).closest(COMPOSER_CONTROLS)) return;
              // Keeps the caret where it was.
              e.preventDefault();
              ref.current?.focus();
            }}
            onDragOver={
              onFiles
                ? (e) => {
                    if (!hasFiles(e) || disabled) return;
                    e.preventDefault();
                    setDragging(true);
                  }
                : undefined
            }
            onDragLeave={
              onFiles
                ? (e) => {
                    if (!(e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget)))
                      setDragging(false);
                  }
                : undefined
            }
            onDrop={
              onFiles
                ? (e) => {
                    setDragging(false);
                    const dropped = files(e.dataTransfer?.files);
                    if (dropped.length === 0 || disabled) return;
                    e.preventDefault();
                    onFiles(dropped);
                  }
                : undefined
            }
          >
            {voice && recording && take(voice)}
            {recording && stopButton && <div className="ac-composer__stop-row">{stopButton}</div>}
            {!recording && header && <div className="ac-composer__header">{header}</div>}
            {!recording && pills && <div className="ac-composer__pills">{pills}</div>}
            {!recording && (attachments || (voice && audio)) && (
              <div className="ac-composer__attachments">
                {voice && audio && take(voice)}
                {attachments}
              </div>
            )}
            {!recording && notice && (
              <div className="ac-composer__notice" role="alert">
                {notice}
              </div>
            )}
            <div className="ac-composer__row" hidden={recording}>
              <div className="ac-composer__tools">
                {attachLabel && !plusMenu && (
                  <PlusHold hold={plusHoldProps}>
                    <Button
                      variant="ghost"
                      iconOnly
                      size="sm"
                      // A round glass + where the clip was; it still attaches.
                      icon="plus"
                      className="ac-composer__plus"
                      aria-label={attachLabel}
                      onClick={canAttach ? triggerAttach : undefined}
                      disabled={!canAttach || disabled}
                    />
                  </PlusHold>
                )}
                {plusMenu && (
                  <PlusHold hold={plusHoldProps}>
                    <Menu
                      side="top"
                      align="start"
                      label={plusLabel ?? attachLabel}
                      {...(plusHold ? { open: plusOpen, onOpenChange: setPlusOpen } : {})}
                      trigger={
                        <Button
                          variant="ghost"
                          iconOnly
                          size="sm"
                          icon="plus"
                          className="ac-composer__plus"
                          aria-label={plusLabel ?? attachLabel ?? ""}
                          disabled={disabled}
                        />
                      }
                    >
                      {attachLabel && canAttach && (
                        <MenuItem icon="attach" onSelect={triggerAttach}>
                          {attachLabel}
                        </MenuItem>
                      )}
                      {emoji && emojiOn && (
                        // After the menu has closed: the picker opens over the box, not under the closing menu.
                        <MenuItem icon="smile" onSelect={() => setTimeout(() => setEmojiOpen(true), 0)}>
                          {emoji.button}
                        </MenuItem>
                      )}
                      {recordInMenu && voice && (
                        <MenuItem icon="mic" onSelect={() => rec.begin()}>
                          {voice.labels.record}
                        </MenuItem>
                      )}
                      {morePlus && (
                        <>
                          {((attachLabel && canAttach) || emojiOn || recordInMenu) && <MenuSeparator />}
                          {plusItems}
                        </>
                      )}
                    </Menu>
                  </PlusHold>
                )}
                {onFiles && !onAttach && (
                  <input
                    ref={fileInput}
                    type="file"
                    multiple
                    hidden
                    tabIndex={-1}
                    aria-label={attachLabel}
                    onChange={(e) => {
                      const picked = files(e.target.files);
                      e.target.value = "";
                      if (picked.length > 0) onFiles(picked);
                    }}
                  />
                )}
                {emoji &&
                  emojiOn &&
                  (() => {
                    const trigger = plusMenu ? (
                      <span className="ac-composer__emoji-anchor" aria-hidden="true" />
                    ) : (
                      // No "+" to hold it (a box that attaches nothing): its own button, as before.
                      <Button
                        variant="ghost"
                        iconOnly
                        size="sm"
                        icon="smile"
                        aria-label={emoji.button}
                        onClick={() => {
                          if (!emojiLoaded) setEmojiOpen(true);
                        }}
                      />
                    );
                    if (!emojiLoaded) return trigger;
                    return (
                      <Suspense fallback={trigger}>
                        <LazyComposerEmoji
                          emoji={emoji}
                          onPick={insertEmoji}
                          tabs={pickerTabs}
                          tabLabels={pickerLabels}
                          open={emojiOpen}
                          onOpenChange={setEmojiOpen}
                          onCloseAutoFocus={(e) => {
                            e.preventDefault();
                            ref.current?.focus();
                          }}
                          trigger={trigger}
                        />
                      </Suspense>
                    );
                  })()}
              </div>
              <div className="ac-composer__text">
                {textarea}
                {format && !disabled && (
                  <FormatBar
                    labels={format}
                    onFormat={applyKind}
                    range={open || recording ? null : selected}
                    value={value}
                    field={ref}
                    card={box}
                    barRef={bar}
                    onLeave={(to, back) => {
                      if (back) ref.current?.focus();
                      else if (to !== ref.current && !(to instanceof Node && bar.current?.contains(to)))
                        setSelected(null);
                    }}
                  />
                )}
              </div>
              <div className="ac-composer__tools">
                {tool && !disabled && !recording && <span className="ac-composer__tool">{tool}</span>}
                {showDictation && (
                  <Button
                    variant="ghost"
                    iconOnly
                    size="sm"
                    icon="mic"
                    className="ac-composer__mic ac-composer__dictate"
                    data-state={dictation.state}
                    aria-pressed={dictation.state !== "idle"}
                    aria-label={dictationLabel}
                    title={dictationLabel}
                    disabled={dictation.state === "working"}
                    onClick={dictation.onToggle}
                  />
                )}
                {showRecordButton && voice && (
                  <Button
                    variant="ghost"
                    iconOnly
                    size="sm"
                    icon="mic"
                    className="ac-composer__mic"
                    aria-label={voice.labels.record}
                    title={voice.labels.record}
                    {...rec.micProps}
                  />
                )}
                {!recording && stopButton}
                {/* The compact primary square (32px): dim until there is something to send. */}
                {working !== undefined ? (
                  <Button
                    variant="primary"
                    size="sm"
                    className="ac-composer__send ac-btn--icon"
                    data-ready={sendable ? "" : undefined}
                    data-mode="send"
                    data-press={pressed || undefined}
                    data-sent={sent ? (sent % 2 ? "a" : "b") : undefined}
                    aria-label={audio && voice ? voice.labels.send : sendLabel}
                    title={sendTitle}
                    onClick={() => {
                      press();
                      send();
                    }}
                    disabled={!sendable}
                  >
                    <span className="ac-composer__glyph ac-composer__glyph--send" aria-hidden="true">
                      <Icon name="send" />
                    </span>
                  </Button>
                ) : (
                  <Button
                    variant="primary"
                    size="sm"
                    iconOnly
                    icon="send"
                    className="ac-composer__send"
                    data-ready={ready ? "" : undefined}
                    data-sent={sent ? (sent % 2 ? "a" : "b") : undefined}
                    aria-label={audio && voice ? voice.labels.send : sendLabel}
                    title={sendTitle}
                    onClick={() => send()}
                    disabled={!ready}
                  />
                )}
                {trailing && <span className="ac-composer__trailing">{trailing}</span>}
              </div>
            </div>
          </div>
        </RPopover.Anchor>
        {(mentions || commands || links || channels || skills) && (
          <RPopover.Portal>
            <RPopover.Content
              className={cx("ac-menu ac-suggest", isSlash && "ac-suggest--commands")}
              side="top"
              align="start"
              sideOffset={6}
              collisionPadding={EDGE_ROOM}
              // Focus stays in the text box (combobox).
              onOpenAutoFocus={(e) => e.preventDefault()}
              onCloseAutoFocus={(e) => e.preventDefault()}
              onInteractOutside={(e) => {
                if (e.target instanceof Node && box.current?.contains(e.target)) e.preventDefault();
              }}
            >
              <div
                role="listbox"
                id={listId}
                aria-label={
                  isSlash
                    ? (commands?.listLabel ?? "")
                    : isSkill
                      ? (skills?.listLabel ?? "")
                      : isLink
                        ? (links?.listLabel ?? "")
                        : isChannel
                          ? (channels?.listLabel ?? "")
                          : (mentions?.listLabel ?? "")
                }
              >
                {items.map((item, i) => {
                  const heading = item.group && item.group !== items[i - 1]?.group;
                  return (
                    <div key={item.key} role="presentation">
                      {heading && (
                        <div className="ac-menu__heading" role="presentation">
                          {item.group}
                        </div>
                      )}
                      <div
                        id={optionId(i)}
                        role="option"
                        tabIndex={-1}
                        aria-selected={i === current}
                        data-active={i === current || undefined}
                        className="ac-menu__item ac-suggest__item"
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => pick(item)}
                        onKeyDown={() => {}}
                      >
                        {item.leading && (
                          <span className="ac-menu__leading" aria-hidden="true">
                            {item.leading}
                          </span>
                        )}
                        <span className="ac-menu__label">
                          <span>
                            {item.label}
                            {isSlash && item.note && <span className="ac-suggest__note">{item.note}</span>}
                          </span>
                          {item.description && <span className="ac-menu__desc">{item.description}</span>}
                        </span>
                        {!isSlash && item.note && <span className="ac-suggest__note">{item.note}</span>}
                      </div>
                    </div>
                  );
                })}
              </div>
            </RPopover.Content>
          </RPopover.Portal>
        )}
      </RPopover.Root>
    </>
  );
}

/** The "+" as it is, or wrapped to take a hold (`ComposerPlusHold`). */
function PlusHold({
  hold,
  children,
}: {
  hold: (React.HTMLAttributes<HTMLSpanElement> & { className: string }) | null;
  children: ReactNode;
}) {
  if (!hold) return <>{children}</>;
  return <span {...hold}>{children}</span>;
}
