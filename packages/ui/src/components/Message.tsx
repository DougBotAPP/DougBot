import {
  type CSSProperties,
  createContext,
  type HTMLAttributes,
  isValidElement,
  type MouseEvent,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { cx } from "../cx";
import { hoverless, movesByKeys } from "../device";
import { Icon, type IconName } from "../icons/Icon";
import { MenuAt } from "./Menu";
import { type MessageLook, MessageLookContext } from "./MessageLookContext";
import { MessageOpenContext } from "./message-open";
import { Tip } from "./Tip";

export { type MessageLook, MessageLookContext };

/** What a row's `MessageText` holds besides its words in `bubbles`: the name on top, the time at the end. */
const BubbleContext = createContext<{
  head: ReactNode;
  hasVisibleHead: boolean;
  tail: ReactNode;
  quote?: ReactNode;
  own: boolean;
  streaming: boolean;
  stampStatusKey: string;
} | null>(null);

const INLINE_END_TAGS = new Set(["P", "UL", "OL"]);

function toggleAttr(el: Element | null, name: string, on: boolean) {
  if (!el) return;
  if (on) {
    if (!el.hasAttribute(name)) el.setAttribute(name, "");
  } else if (el.hasAttribute(name)) {
    el.removeAttribute(name);
  }
}

/** Syncs structural attributes on `.ac-msg__text` so CSS avoids per-mutation `:has()` checks. */
function syncTextAttrs(el: HTMLDivElement, own: boolean, streaming: boolean, hasStamp: boolean) {
  let directMd: Element | null = null;
  let directMdNonEmpty = false;
  let lastBlockNotInline = false;
  let stampEl: Element | null = null;
  for (let child = el.firstElementChild; child; child = child.nextElementSibling) {
    if (!directMd && child.classList.contains("md")) {
      directMd = child;
      if (child.childNodes.length > 0) {
        directMdNonEmpty = true;
        const last = child.lastElementChild;
        if (last && !INLINE_END_TAGS.has(last.tagName)) lastBlockNotInline = true;
      }
    }
    if (child.classList.contains("ac-msg__stamp")) stampEl = child;
  }
  toggleAttr(el, "data-has-md", directMd !== null);
  toggleAttr(el, "data-wide", Boolean(directMd && el.querySelector(".md__table, .code-card")));
  let stampStatusNonEmpty = false;
  let stampOwnStatusVisible = false;
  if (stampEl) {
    const status = stampEl.querySelector(".ac-msg__status");
    if (status) {
      if (status.childNodes.length > 0) stampStatusNonEmpty = true;
      if (own) {
        for (let sc = status.firstElementChild; sc; sc = sc.nextElementSibling) {
          if (!sc.classList.contains("ac-visually-hidden")) {
            stampOwnStatusVisible = true;
            break;
          }
        }
      }
    }
  }
  const stampBlock =
    lastBlockNotInline ||
    (hasStamp && !directMdNonEmpty) ||
    (streaming && hasStamp) ||
    (hasStamp && !own && stampStatusNonEmpty) ||
    (hasStamp && own && stampOwnStatusVisible);
  toggleAttr(el, "data-stamp-block", stampBlock);
  toggleAttr(el, "data-stamp-status", hasStamp && !own && stampStatusNonEmpty);
  toggleAttr(el, "data-before-pill", Boolean(el.nextElementSibling?.classList.contains("ac-eventpill")));
}

/** Syncs structural attributes on `.ac-msg` and `.ac-msg__body` so CSS avoids `:has()` across message lists. */
function syncRowAttrs(rowEl: HTMLElement, bodyEl: HTMLDivElement, mine: boolean, grouped: boolean, inBubble: boolean) {
  let hasActions = false;
  let sawText = false;
  let hanging = false;
  let lastMeaningful: Element | null = null;
  for (let child = bodyEl.firstElementChild; child; child = child.nextElementSibling) {
    const cl = child.classList;
    const isActions = cl.contains("ac-msg__actions");
    const isHidden = cl.contains("ac-visually-hidden");
    const isOwnFoot = cl.contains("ac-msg__own-foot");
    if (isActions) hasActions = true;
    if (!isActions && !isHidden) lastMeaningful = child;
    if (cl.contains("ac-msg__text")) {
      sawText = true;
      toggleAttr(child, "data-before-pill", Boolean(child.nextElementSibling?.classList.contains("ac-eventpill")));
    } else if (mine && sawText && !isActions && !isOwnFoot && child.childNodes.length > 0) {
      hanging = true;
    }
  }
  toggleAttr(bodyEl, "data-has-actions", hasActions);
  toggleAttr(rowEl, "data-hanging", mine && hanging);
  const endsTalk = Boolean(
    lastMeaningful?.classList.contains("ag-rcs") && lastMeaningful.lastElementChild?.classList.contains("ag-rc--talk"),
  );
  toggleAttr(rowEl, "data-ends-talk", endsTalk);
  toggleAttr(
    rowEl,
    "data-grouped-card",
    grouped && !sawText && Boolean(bodyEl.querySelector(".rq, .mi-card, .iw-card, .brw-ac")),
  );
  toggleAttr(rowEl, "data-rq-dated", !inBubble && Boolean(bodyEl.querySelector(".rq.rq--alone.rq--dated")));
  const authorEl = rowEl.querySelector(".ac-msg__author");
  if (authorEl) {
    let hasWho = false;
    for (let c = authorEl.firstElementChild; c; c = c.nextElementSibling) {
      if (c.classList.contains("vd-who")) {
        hasWho = true;
        break;
      }
    }
    toggleAttr(authorEl, "data-who", hasWho);
    toggleAttr(rowEl, "data-who", hasWho);
  }
}

export interface MessageProps extends Omit<HTMLAttributes<HTMLElement>, "children"> {
  /** The avatar element. Omitted for grouped (continuation) messages. */
  avatar?: ReactNode;
  author: ReactNode;
  time: ReactNode;
  /**
   * A grouped row's time in its gutter, which never wraps: the clock without its day period (`formatClock`), as the
   * gutter is a face wide. `time` when absent.
   */
  gutterTime?: ReactNode;
  /**
   * Details behind the time, never in the header: "terça-feira, 14 de outubro
   * às 21:10 · sonnet 5.5 · 1.240 tokens · US$ 0,004". Shown in a tooltip on
   * hover or keyboard focus of the time (and read by screen readers).
   */
  meta?: ReactNode;
  /**
   * A faint word next to the time with a glass tip that says why (on hover
   * or keyboard focus): "entrou na conversa" on a reply nobody asked for.
   */
  note?: { label: ReactNode; tip: ReactNode };
  /** A person-facing state on the header line, with an icon (or a `mark`, e.g. a PixelSpinner): "enviando…". */
  status?: { icon?: IconName; mark?: ReactNode; label: ReactNode };
  /** A new row: slides in (opacity/transform only; none with reduced motion). */
  entering?: boolean;
  /** Same author as the previous message: hide avatar and header (text keeps its column). */
  grouped?: boolean;
  /** Agent still writing: adds the `agent` cursor at the end of the text. */
  streaming?: boolean;
  /**
   * An agent at work before its first words: only its face shows, the name and time stay for screen readers until the
   * words arrive (the same row, so nothing moves).
   */
  waiting?: boolean;
  agent?: boolean;
  /**
   * The viewer's own row: on the right in a bubble (`MessageText`), no face or name on screen (both stay for screen
   * readers); the time goes under the bubble, a sending state in its place.
   */
  own?: boolean;
  /** An own row's place in a run of the viewer's rows: the corners it shares square off, the time shows under "end". */
  run?: "solo" | "start" | "mid" | "end";
  /**
   * An own row's line above its bubble, where a conversation names who speaks (a group, the mock's "Você · 09:12"):
   * shown on the run's first row, and its time then leaves the bubble.
   */
  ownHead?: ReactNode;
  /** The message text (use `MessageText`), plus attachments or cards. */
  children: ReactNode;
  /** The message this one answers, in one line: on top of the words in a bubble, else above the row, joined to its face. */
  quote?: ReactNode;
  /** Nothing in a `MessageText` (a card, a picture): in `bubbles` its name and time stay above it, with no bubble. */
  bare?: boolean;
  /**
   * In `bubbles`, its one card (a request) is its bubble and carries its name and time: the row draws no line over it
   * (both stay for screen readers). A grouped row and my own keep theirs.
   */
  cardHead?: boolean;
  /** The name's color in `bubbles`, on a light and on a dark surface. */
  nameColor?: readonly [string, string];
  /** Lays the body out as a column (approval cards). */
  stacked?: boolean;
  /** Muted, at the end of the header's line, or in a grouped message's gutter (e.g. the receipt check). */
  aside?: ReactNode;
  /**
   * Where the message came in from, other than the app (WhatsApp): its mark right before the time, wherever the time
   * shows, and its words on hover, a tap and the keys' focus ("Enviada por Ana pelo WhatsApp").
   */
  via?: { mark: ReactNode; tip: string };
  /** A line under the message, the same on a first and a grouped one (e.g. a receipt with words). */
  foot?: ReactNode;
  /** Author line includes `.vd-who` role/time metadata (group agent row). */
  hasWho?: boolean;
  /**
   * The row's actions on touch, which has no hover: a tap on the row (not on a link or a button in it) opens these
   * items (`MenuReactions`, `MenuItem`…) in a menu beside the row, under it or over it, never on its text, and lights
   * the row while it is open. A mouse or a keyboard gets the row's bar (`.ac-msg__actions`) instead.
   */
  menu?: { label: string; items: ReactNode };
}

/** Taps on these keep doing their own thing (no menu opens), a popover's or a menu's trigger too (`aria-haspopup`). */
const INTERACTIVE =
  "a[href], button, input, textarea, select, label, summary, [role='button'], [tabindex='0'], [aria-haspopup]";

/**
 * The touch menu's reactions and most of two items (130px), 2px off the row and 8px inside the window. A row with less
 * room over and under it fills the screen, and the menu opens at the tap; with more, beside the row, and the rest of
 * its items scroll.
 */
const MENU_ROOM = 140;

/** A tap on touch on the row itself, not on a link or a button in it. */
function touchTap(e: MouseEvent<HTMLElement>) {
  if (!(navigator.maxTouchPoints > 0) || !hoverless()) return false;
  // The menu's own taps bubble here through its portal.
  if (!(e.target instanceof Element) || !e.currentTarget.contains(e.target)) return false;
  return e.target === e.currentTarget || !e.target.closest(INTERACTIVE);
}

/** Where the row's menu opens: beside the row's part on screen, or at the tap (`tap`, in the row). Null: off screen. */
function menuPlace(row: HTMLElement, tap: { x: number; y: number }) {
  const box = row.getBoundingClientRect();
  const top = Math.max(box.top, 0);
  const bottom = Math.min(box.bottom, window.innerHeight);
  if (bottom < top) return null;
  if (Math.max(top, window.innerHeight - bottom) < MENU_ROOM) return { x: box.left + tap.x, y: box.top + tap.y };
  return { x: box.left, y: top, width: box.width, height: bottom - top };
}

/** A chat line: avatar, author, time and text. Agents are told apart by the avatar only. */
export function Message({
  avatar,
  author,
  time,
  gutterTime,
  meta,
  note,
  status,
  entering,
  grouped,
  streaming,
  waiting,
  agent,
  own,
  run = "solo",
  ownHead,
  children,
  quote,
  bare,
  cardHead: headOnCard = false,
  nameColor,
  stacked,
  aside,
  via,
  foot,
  hasWho,
  menu,
  className,
  onClick,
  onFocus,
  onBlur,
  style,
  ...rest
}: MessageProps) {
  const look = useContext(MessageLookContext);
  const drawn = look?.style ?? "comfortable";
  // In `left` and `compact` a row of mine is a row like anyone's.
  const mine = own && (drawn === "comfortable" || drawn === "bubbles");
  const inBubble = drawn === "bubbles" && !bare;
  const cardHead = headOnCard && !grouped && !mine && drawn === "bubbles";
  const quoteInBubble = (inBubble || mine) && !bare;
  const tipId = useId();
  const noteId = useId();
  const row = useRef<HTMLElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const openCount = useRef(0);
  const onOpenDelta = useCallback((delta: number) => {
    openCount.current = Math.max(0, openCount.current + delta);
    const el = row.current;
    if (!el) return;
    if (openCount.current > 0) el.dataset.hasOpen = "true";
    else delete el.dataset.hasOpen;
  }, []);
  const tap = useRef({ x: 0, y: 0 });
  const [menuAt, setMenuAt] = useState<ReturnType<typeof menuPlace>>(null);
  const menuOpen = Boolean(menu) && menuAt !== null;
  const footed = mine && !inBubble && (run === "end" || run === "solo");
  // A grouped row's receipt: in the gutter, or with no faces (so no gutter) on the line under the words.
  const groupedAside = Boolean(aside) && grouped && !mine && !inBubble;
  const gutterAside = groupedAside && look?.faces !== false;
  const footAside = groupedAside && look?.faces === false;
  // The keys' focus in my row: its head is hidden, so its time's details open under its bubble.
  const [keysIn, setKeysIn] = useState(false);
  useEffect(() => {
    if (!menuOpen) return;
    // The menu follows its row and closes when the row leaves the screen: a phone's keyboard going down resizes the
    // page, the list scrolls, or a row above changes height (a reply still being written).
    let frame = requestAnimationFrame(function follow() {
      const next = row.current && menuPlace(row.current, tap.current);
      setMenuAt((at) =>
        at && next && at.x === next.x && at.y === next.y && at.width === next.width && at.height === next.height
          ? at
          : next,
      );
      frame = requestAnimationFrame(follow);
    });
    return () => cancelAnimationFrame(frame);
  }, [menuOpen]);
  const clock = meta ? (
    // Focusable so the details are reachable without a mouse. A bubble's time ends it: its details open to its left.
    <Tip
      className="ac-msg__time ac-msg__time--details"
      tip={meta}
      look="ac-msg__tip"
      align={inBubble ? "end" : "start"}
      tabIndex={grouped || mine ? -1 : 0}
      aria-describedby={tipId}
    >
      {time}
      <span id={tipId} hidden>
        {meta}
      </span>
    </Tip>
  ) : (
    <span className="ac-msg__time">{time}</span>
  );
  // Where it came in from: heard with the time in the head, seen beside the time wherever the time shows (a copy a
  // screen reader skips, as the time's own copies).
  const viaMark = (hidden: boolean) =>
    via ? (
      <Tip
        className="ac-msg__via"
        tip={via.tip}
        look="ac-msg__tip"
        align={inBubble ? "end" : "start"}
        tabIndex={hidden || grouped || mine ? -1 : 0}
        role={hidden ? undefined : "img"}
        aria-label={hidden ? undefined : via.tip}
        aria-hidden={hidden || undefined}
      >
        {via.mark}
      </Tip>
    ) : null;
  const statusNode = status && (
    <span className="ac-msg__status">
      {status.mark ?? (status.icon ? <Icon name={status.icon} size={14} /> : null)}
      {status.label}
    </span>
  );
  const headHidden = Boolean(grouped || waiting || mine || cardHead);
  const headHasMeta = Boolean(note) || (!footed && !inBubble && Boolean(statusNode));
  const head = (
    <div
      className={headHidden ? "ac-visually-hidden" : inBubble ? "ac-msg__bubble-head" : "ac-msg__head"}
      data-head-meta={headHasMeta ? "" : undefined}
    >
      <span className="ac-msg__author" data-who={hasWho ? "" : undefined}>
        {author}
      </span>
      {/* In a bubble the time is its last thing; my row's hidden head still reads it. */}
      {(!inBubble || mine) && viaMark(false)}
      {(!inBubble || mine) && clock}
      {note && (
        // Focusable so the reason is reachable without a mouse.
        <Tip
          className="ac-msg__note"
          tip={note.tip}
          look="ac-msg__note-tip ac-glass"
          align="center"
          delay={0}
          tabIndex={grouped ? -1 : 0}
          aria-describedby={noteId}
        >
          {note.label}
          <span id={noteId} hidden>
            {note.tip}
          </span>
        </Tip>
      )}
      {/* A run's earlier row of mine has no line under it once sent, so none while it sends: its hidden head
          reads the state out. */}
      {!footed && !inBubble && statusNode}
      {aside && !grouped && !mine && !inBubble && <span className="ac-msg__aside">{aside}</span>}
    </div>
  );
  // What a bubble ends with: the time, what the row is doing (a send in flight stands in the time's place, as under
  // a bubble of mine), and the receipt's mark.
  // My row's line above its bubble (a group's "Você · 09:12"): on the run's first row; the time then leaves the bubble.
  const headed = mine && inBubble && ownHead != null && !grouped;
  // A headed row of mine keeps nothing at the bubble's end (its time and receipt are on the line above it), unless it
  // is still sending or failed.
  const stamped = inBubble && !(headed && !statusNode);
  const stampHasAside = Boolean(stamped && aside);
  const stampHasVia = Boolean(stamped && !statusNode && !(mine && ownHead != null) && via);
  const hasTopReply = Boolean(quote && !quoteInBubble);
  const isMine = Boolean(mine);
  const isGrouped = Boolean(grouped);
  const isStreaming = Boolean(streaming);
  const hasFoot = Boolean(foot);
  const hasFootAside = Boolean(footAside);
  const statusLabelClass = isValidElement<{ className?: string }>(status?.label)
    ? (status.label.props.className ?? "")
    : "";
  const hasStatusLabel = status?.label != null && status?.label !== false && status?.label !== "";
  const stampStatusKey = status
    ? `${status.icon ?? ""}|${status.mark ? 1 : 0}|${hasStatusLabel ? 1 : 0}|${statusLabelClass}`
    : "";
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-sync DOM data attributes when row layout or footer presence changes
  useLayoutEffect(() => {
    const rowEl = row.current;
    const bodyEl = bodyRef.current;
    if (!rowEl || !bodyEl) return;
    syncRowAttrs(rowEl, bodyEl, isMine, isGrouped, inBubble);
  }, [isMine, isGrouped, inBubble, hasWho, hasFoot, hasFootAside]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-attach observer when footer container mounts or unmounts
  useEffect(() => {
    const rowEl = row.current;
    const bodyEl = bodyRef.current;
    if (!rowEl || !bodyEl || typeof MutationObserver === "undefined") return;
    const sync = () => syncRowAttrs(rowEl, bodyEl, isMine, isGrouped, inBubble);
    // Shallow childList observer on `.ac-msg__body` (never subtree text) catches async cards/reactions/receipts
    // without disconnecting/reconnecting or firing on streaming token updates.
    const mo = new MutationObserver(sync);
    mo.observe(bodyEl, { childList: true });
    const footEl = bodyEl.querySelector(".ac-msg__foot");
    if (footEl) mo.observe(footEl, { childList: true });
    return () => mo.disconnect();
  }, [isMine, isGrouped, inBubble, hasFoot, hasFootAside]);
  const stamp = stamped ? (
    <span className="ac-msg__stamp">
      {/* Beside the time: a later row of a headed run of mine has its time on the run's first line. */}
      {!statusNode && !(mine && ownHead != null) && viaMark(Boolean(mine))}
      {mine ? (
        (statusNode ??
        (ownHead != null ? null : (
          <Tip
            className="ac-msg__time ac-msg__time--details"
            tip={meta}
            look="ac-msg__tip"
            align="end"
            aria-hidden="true"
          >
            {time}
          </Tip>
        )))
      ) : (
        <>
          {clock}
          {statusNode}
        </>
      )}
      {aside && <span className="ac-msg__aside">{aside}</span>}
    </span>
  ) : null;
  // A time given as words, or as one element around them (`<time>`): the bubble's last line keeps exactly their room.
  const timeWords =
    typeof time === "string"
      ? time
      : isValidElement<{ children?: ReactNode }>(time) && typeof time.props.children === "string"
        ? time.props.children
        : undefined;
  const rowVars = {
    ...(inBubble && timeWords && stamp ? { "--stamp-text": JSON.stringify(timeWords) } : {}),
    ...(mine && drawn === "bubbles" ? { "--msg-mine": look?.mine } : {}),
    ...(nameColor && drawn === "bubbles" ? { "--msg-name": nameColor[0], "--msg-name-dark": nameColor[1] } : {}),
  };
  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: the tap opens on touch what the row's bar has for a keyboard
    <article
      ref={row}
      className={cx(
        "ac-msg",
        agent && "ac-msg--agent",
        mine && "ac-msg--own",
        grouped && "ac-msg--grouped",
        streaming && "ac-msg--streaming",
        waiting && "ac-msg--waiting",
        entering && "ac-msg--enter",
        className,
      )}
      aria-busy={streaming || undefined}
      style={{ ...rowVars, ...style } as CSSProperties}
      data-look={look ? drawn : undefined}
      data-own={own && !mine ? "true" : undefined}
      data-tone={mine && drawn === "bubbles" ? look?.tone : undefined}
      data-names={inBubble && look?.names === false ? "false" : undefined}
      data-faces={look?.faces === false && !mine ? "false" : undefined}
      data-run={mine || drawn === "bubbles" ? run : undefined}
      data-menu-open={menuOpen ? "true" : undefined}
      data-has-reply={hasTopReply ? "" : undefined}
      data-stamp-aside={stampHasAside ? "" : undefined}
      data-stamp-via={stampHasVia ? "" : undefined}
      data-who={hasWho ? "" : undefined}
      onFocus={(e) => {
        onFocus?.(e);
        if (footed) setKeysIn(movesByKeys());
      }}
      onBlur={(e) => {
        onBlur?.(e);
        if (!(e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget))) setKeysIn(false);
      }}
      onClick={(e) => {
        onClick?.(e);
        if (!menu || !touchTap(e)) return;
        const box = e.currentTarget.getBoundingClientRect();
        tap.current = { x: e.clientX - box.left, y: e.clientY - box.top };
        setMenuAt(menuPlace(e.currentTarget, tap.current));
      }}
      {...rest}
    >
      {quote && !quoteInBubble && <div className="ac-msg__reply">{quote}</div>}
      {drawn === "compact" && (
        <span className="ac-msg__clock" aria-hidden="true">
          {time}
        </span>
      )}
      {mine || look?.faces === false ? null : grouped ? (
        // Same width as the avatar column; the time shows here on hover (it's also in the hidden header). A grouped
        // row's receipt stands here too, always seen, the time appearing on its left: the row's bar, at its right
        // end, never covers it.
        <span
          className={cx("ac-msg__gutter", gutterAside && "ac-msg__gutter--aside")}
          aria-hidden={gutterAside ? undefined : true}
        >
          <Tip className="ac-msg__gutter-time" tip={meta} look="ac-msg__tip" aria-hidden="true">
            {gutterTime ?? time}
          </Tip>
          {gutterAside && <span className="ac-msg__aside">{aside}</span>}
        </span>
      ) : (
        <span className="ac-msg__avatar">{avatar}</span>
      )}
      <div
        ref={bodyRef}
        className="ac-msg__body"
        data-own-head={headed ? "" : undefined}
        style={stacked ? { display: "flex", flexDirection: "column" } : undefined}
      >
        {(!inBubble || mine) && head}
        {headed && (
          <div className="ac-msg__own-head" aria-hidden="true">
            {ownHead}
            {!statusNode && viaMark(true)}
            {!statusNode && aside && <span className="ac-msg__aside">{aside}</span>}
          </div>
        )}
        <MessageOpenContext.Provider value={onOpenDelta}>
          <BubbleContext.Provider
            value={useMemo(
              () =>
                inBubble || (quote && quoteInBubble)
                  ? {
                      head: inBubble && !mine ? head : null,
                      hasVisibleHead: Boolean(inBubble && !mine && !headHidden),
                      tail: inBubble ? stamp : null,
                      quote: quoteInBubble && quote,
                      own: isMine,
                      streaming: isStreaming,
                      stampStatusKey,
                    }
                  : {
                      head: null,
                      hasVisibleHead: false,
                      tail: null,
                      quote: undefined,
                      own: isMine,
                      streaming: isStreaming,
                      stampStatusKey,
                    },
              [inBubble, quote, quoteInBubble, mine, head, headHidden, stamp, isMine, isStreaming, stampStatusKey],
            )}
          >
            {children}
          </BubbleContext.Provider>
        </MessageOpenContext.Provider>
        {footed && (
          // The head (hidden) reads the time; here it is for the eye, its details on hover. One per run: its rows
          // are minutes apart at most (they group). The receipt's mark ends this line, so it never adds one. A
          // sending state stands in the same line's box, so the row keeps its size when the time takes its place.
          <div className="ac-msg__own-foot">
            {status ? (
              <span className="ac-msg__own-time ac-msg__status">
                {status.mark ?? (status.icon ? <Icon name={status.icon} size={14} /> : null)}
                {status.label}
              </span>
            ) : (
              <>
                {viaMark(true)}
                <Tip
                  className="ac-msg__own-time"
                  tip={meta}
                  look="ac-msg__tip"
                  align="end"
                  open={keysIn}
                  aria-hidden="true"
                >
                  {time}
                </Tip>
                {aside && <span className="ac-msg__aside">{aside}</span>}
              </>
            )}
          </div>
        )}
        {(foot || footAside) && (
          <div className="ac-msg__foot">
            {footAside && <span className="ac-msg__aside">{aside}</span>}
            {foot}
          </div>
        )}
      </div>
      {menu &&
        menuAt &&
        // On the page itself: the row's containment (a list's `content-visibility`) would place a fixed box in it.
        createPortal(
          <MenuAt at={menuAt} onClose={() => setMenuAt(null)} follows label={menu.label} align="end">
            {menu.items}
          </MenuAt>,
          document.body,
        )}
    </article>
  );
}

export interface MessageTextProps extends HTMLAttributes<HTMLDivElement> {
  /** False on a second text in a row: in `bubbles` the name opens the first one only. */
  opens?: boolean;
  /** False on a first text with another under it: in `bubbles` the time ends the last one only. */
  closes?: boolean;
}

export function MessageText({ className, opens = true, closes = true, children, ...rest }: MessageTextProps) {
  const bubble = useContext(BubbleContext);
  const ref = useRef<HTMLDivElement>(null);
  const hasStamp = Boolean(closes && bubble?.tail);
  const hasBubbleHead = Boolean(opens && bubble?.hasVisibleHead);
  const own = Boolean(bubble?.own);
  const streaming = Boolean(bubble?.streaming);
  const stampStatusKey = bubble?.stampStatusKey ?? "";
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-sync data-stamp-block/data-stamp-status synchronously whenever status props (e.g. slowSend / offline) change
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    syncTextAttrs(el, own, streaming, hasStamp);
  }, [own, streaming, hasStamp, stampStatusKey]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-attach stamp observer when status structure changes
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof MutationObserver === "undefined") return;
    const observedMd = new WeakSet<Element>();
    const observedStamp = new WeakSet<Element>();
    const observeChildren = (mo: MutationObserver) => {
      for (let c = el.firstElementChild; c; c = c.nextElementSibling) {
        if (c.classList.contains("md") && !observedMd.has(c)) {
          observedMd.add(c);
          mo.observe(c, { childList: true });
        } else if (hasStamp && c.classList.contains("ac-msg__stamp") && !observedStamp.has(c)) {
          observedStamp.add(c);
          mo.observe(c, { childList: true, subtree: true, attributes: true, attributeFilter: ["class"] });
        }
      }
    };
    // Observe direct child changes on `.ac-msg__text` and `.md` (new blocks), plus `.ac-msg__stamp` subtree
    // (lazy AwayPill / status class toggles) without observing `<p>` text so streaming tokens do zero work.
    const mo = new MutationObserver(() => {
      observeChildren(mo);
      syncTextAttrs(el, own, streaming, hasStamp);
    });
    mo.observe(el, { childList: true });
    observeChildren(mo);
    return () => mo.disconnect();
  }, [own, streaming, hasStamp, stampStatusKey]);
  return (
    <div
      ref={ref}
      className={cx("ac-msg__text", className)}
      data-has-stamp={hasStamp ? "" : undefined}
      data-has-bubble-head={hasBubbleHead ? "" : undefined}
      {...rest}
    >
      {opens && bubble?.head}
      {opens && bubble?.quote && <div className="ac-msg__reply">{bubble.quote}</div>}
      {children}
      {closes && bubble?.tail}
    </div>
  );
}

/** "Hoje", "Ontem", a date. */
/** `day`: the day's ISO time, which the list's floating date reads while it scrolls (`data-day`). */
export function DayDivider({ children, day }: { children: ReactNode; day?: string }) {
  return (
    <div className="ac-divider" data-day={day}>
      {children}
    </div>
  );
}
