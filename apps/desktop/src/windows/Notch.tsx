/**
 * The notch (on by default on a Mac, Preferências → Geral): a black
 * island over the MacBook's camera housing, its top corners curving into the menu bar as the hardware's do.
 * Closed, it grows wings: who is working on the left, the clock (or what needs you) on the right; under the
 * pointer it swells a little. When an agent needs a person, starts using this Mac (its mouse and keys) or a
 * browser, or the last work ends, it drops for a few seconds with one line; a click opens the list, with a tap of
 * the trackpad. An agent's new message to the person (a reply, a question, an approval, a failed run: `island.rs`)
 * waits small inside the notch, its face on the left and what it is on the right; the pointer swells it a little and
 * only a click opens the panel with its first lines, a field to answer it right there (the person's own message,
 * posted by the server's route), "Abrir chat", which opens the window at that conversation, and "Dispensar", which
 * lets it go until the next one. Closing the panel any other way leaves the small note. Nothing going on: hidden, and
 * nothing runs (no clock, no animation).
 * This window has its own store, as every window; Rust only finds the notch and places the window.
 */
import { Button, Icon, normalizeAppearance } from "@dougbot/ui";
import {
  type CSSProperties,
  type FormEvent,
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { useHost, useSnapshot, useStore } from "../app";
import { saidText } from "../control/activity";
import { siteLink } from "../control/browser";
import {
  finishedOf,
  type NotchHelp,
  type NotchState,
  type NotchWork,
  notchStateOf,
  oldestStart,
  startedUseOf,
} from "../control/notch";
import { homeServer } from "../control/server";
import { type Home, pairedHomes } from "../control/store";
import { agentOf, usePending } from "../hooks";
import type { IslandMessage, NotchInfo } from "../host/types";
import { AgentFace, BrandFace, Count, Spinner } from "../ui/bits";
import { useToast } from "../ui/Toast";
import { clock, elapsedClock, since } from "../ui/time";

/** Each wing beside the notch. */
const WING = 74;
const PEEK = { width: 400, extra: 50 };
const OPEN_WIDTH = 420;
/** Under the pointer the closed island swells by this much. */
const HOVER = { width: 32, height: 8 };
/** The top corners' inward curve, closed and dropped (`--dk-notch-s`); the window makes room for it. */
const SHOULDER = { closed: 6, big: 19 };
/** Transparent margin around the dropped island, for its shadow. */
const PAD = { x: 24, bottom: 36 };
/** The window shrinks this long after the island starts closing (the lab island's collapse settle). */
const SETTLE_MS = 700;
/** Leaving, the content fades this long (`dk-notch-out`); the island waits the first part of it before closing. */
const EXIT_MS = 280;
const EXIT_LEAD_MS = 90;
const PEEK_MS = { needs: 6000, use: 4500, done: 5000 };
/** A message panel stays this long while the pointer is away and nothing is typed in it. */
const MESSAGE_MS = 12_000;
/** "Enviado" shows this long before the panel goes. */
const SENT_MS = 1200;

type Mode = "closed" | "peek" | "open" | "note" | "message";
/** What the dropped island holds. */
type Panel = "peek" | "open" | "message";
/** Which of the lab's springs the island's size takes (`.dk-notch__shape[data-motion]`). */
type Motion = "open" | "close" | "hover";
interface Done {
  work: NotchWork;
  ms: number;
}

export function Notch() {
  const { t } = useTranslation();
  const host = useHost();
  const snap = useSnapshot();
  const homes = pairedHomes(snap);
  const [now, setNow] = useState(() => Date.now());
  // The clock below re-renders it while it shows, so a browser left idle drops out on its own.
  const state = notchStateOf(homes, now);
  const [info, setInfo] = useState<NotchInfo | null>(null);
  const [mode, setMode] = useState<Mode>("closed");
  const [done, setDone] = useState<Done | null>(null);
  const [using, setUsing] = useState<NotchWork | null>(null);
  const [hover, setHover] = useState(false);
  const [bodyHeight, setBodyHeight] = useState(0);
  const [message, setMessage] = useState<IslandMessage | null>(null);
  const [held, setHeld] = useState(false);
  const lastPeek = useRef<ReactNode>(null);
  const body = useRef<HTMLDivElement>(null);
  const peekTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Refresh notch geometry on mount, macOS screen parameter changes, and visibility changes instead of polling.
  useEffect(() => {
    let live = true;
    const ask = () =>
      host
        .notchInfo()
        .then((i) => live && setInfo((cur) => (same(cur, i) ? cur : i)))
        .catch(() => {});
    ask();
    const unlistenScreen = host.onNotchScreen?.(ask);
    const onVisible = () => {
      if (document.visibilityState === "visible") ask();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      live = false;
      unlistenScreen?.();
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [host]);

  const peek = (ms: number) => {
    if (peekTimer.current) clearTimeout(peekTimer.current);
    setMode((m) => (m === "open" ? m : "peek"));
    peekTimer.current = setTimeout(() => {
      setMode((m) => (m === "peek" ? "closed" : m));
      setDone(null);
      setUsing(null);
    }, ms);
  };
  const haptic = () => void host.notchHaptic().catch(() => {});

  // An agent's new message: a small note inside the notch, never the panel by itself; a click opens it.
  useEffect(
    () =>
      host.onIslandMessage((m) => {
        setMessage(m);
        setMode((cur) => (cur === "open" || cur === "message" ? cur : "note"));
      }),
    [host],
  );
  // The panel closed by the pointer leaving, a click elsewhere or Escape: the note stays.
  const closeMessage = () => {
    setMode((m) => (m === "message" ? "note" : m));
    setHeld(false);
  };
  // Answered, opened in the chat or dismissed: the note goes too, until the next message.
  const dropMessage = () => {
    setMode((m) => (m === "message" || m === "note" ? "closed" : m));
    setMessage(null);
    setHeld(false);
  };
  // It goes back to the note by itself while the pointer is away and nothing is typed.
  // biome-ignore lint/correctness/useExhaustiveDependencies: restarts with each message and each hold
  useEffect(() => {
    if (mode !== "message" || held || hover) return;
    const timer = setTimeout(closeMessage, MESSAGE_MS);
    return () => clearTimeout(timer);
  }, [mode, held, hover, message]);

  // A new request for a person drops the island; so does the end of the last work.
  const helpKeys = state.help.map((h) => h.key).join("|");
  const seenHelp = useRef<Set<string> | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when the set of requests changes
  useEffect(() => {
    const keys = new Set(state.help.map((h) => h.key));
    const fresh = seenHelp.current !== null && [...keys].some((k) => !seenHelp.current?.has(k));
    seenHelp.current = keys;
    if (fresh) peek(PEEK_MS.needs);
  }, [helpKeys]);

  // What each work uses counts too: an agent that starts using this Mac or a browser drops the island.
  const workKeys = state.work.map((w) => `${w.key}:${w.use ?? ""}`).join("|");
  const lastWork = useRef<NotchWork[] | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when the set of work changes
  useEffect(() => {
    const before = lastWork.current;
    lastWork.current = state.work;
    // What was already going on when the window opened doesn't announce itself.
    if (before === null) return;
    const ended = finishedOf(before, state.work, Date.now());
    const started = startedUseOf(before, state.work);
    if (ended && state.kind === "idle") {
      setUsing(null);
      setDone(ended);
      peek(PEEK_MS.done);
    } else if (started && state.kind !== "needs") {
      setDone(null);
      setUsing(started);
      peek(PEEK_MS.use);
    } else if (state.work.length > 0) {
      setDone(null);
    }
  }, [workKeys]);

  useEffect(
    () => () => {
      if (peekTimer.current) clearTimeout(peekTimer.current);
    },
    [],
  );

  const showDone = done !== null && state.kind === "idle";
  // The note about a use, while that agent still uses it.
  const showUse = using !== null && state.work.some((w) => w.agent?.id === using.agent?.id && w.use === using.use);
  const visible =
    info !== null &&
    (state.kind !== "idle" || showDone || mode === "open" || ((mode === "message" || mode === "note") && !!message));
  const note = mode === "note" && message ? message : null;

  // The clock on the wing ticks while it shows.
  useEffect(() => {
    if (!visible) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [visible]);

  // Closed by a click anywhere else (the window loses focus) or Escape.
  // biome-ignore lint/correctness/useExhaustiveDependencies: Escape reads the mode it closes
  useEffect(() => {
    const close = () => {
      setHover(false);
      setHeld(false);
      setMode((m) => (m === "open" ? "closed" : m === "message" ? "note" : m));
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      // Escape on the note alone lets it go; on the panel it goes back to the note.
      if (mode === "note") dropMessage();
      else close();
    };
    window.addEventListener("blur", close);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("blur", close);
      window.removeEventListener("keydown", onKey);
    };
  }, [mode]);

  // The open list's height.
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-observe the list each time it opens
  useLayoutEffect(() => {
    const el = body.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const fit = () => setBodyHeight(Math.ceil(el.getBoundingClientRect().height));
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    return () => ro.disconnect();
  }, [mode]);

  const nw = info?.width ?? 0;
  const nh = info?.height ?? 0;
  const dropping = mode === "peek" && (state.kind === "needs" || showUse || showDone);
  const panel: Panel | null = !visible
    ? null
    : mode === "open"
      ? "open"
      : mode === "message" && message
        ? "message"
        : dropping
          ? "peek"
          : null;

  // Leaving, as the lab's island: the content fades and shrinks for EXIT_MS while the island keeps its size the
  // first EXIT_LEAD_MS of it, then closes. Set before paint, so the content never blinks out.
  const [leaving, setLeaving] = useState<{ panel: Panel; holding: boolean } | null>(null);
  const lastPanel = useRef<Panel | null>(null);
  useLayoutEffect(() => {
    const was = lastPanel.current;
    lastPanel.current = panel;
    if (panel || !was) {
      setLeaving(null);
      return;
    }
    setLeaving({ panel: was, holding: true });
    const lead = setTimeout(() => setLeaving((l) => (l ? { ...l, holding: false } : l)), EXIT_LEAD_MS);
    const gone = setTimeout(() => setLeaving(null), EXIT_MS);
    return () => {
      clearTimeout(lead);
      clearTimeout(gone);
    };
  }, [panel]);
  const shown = panel ?? leaving?.panel ?? null;
  const sized = panel ?? (leaving?.holding ? leaving.panel : null);
  const showing = visible || leaving !== null;

  const swell = visible && hover && (mode === "closed" || mode === "note") && !sized;
  const island = !showing
    ? { width: nw, height: nh, radius: 10 }
    : sized === "open" || sized === "message"
      ? { width: OPEN_WIDTH, height: nh + bodyHeight, radius: 24 }
      : sized === "peek"
        ? { width: PEEK.width, height: nh + PEEK.extra, radius: 22 }
        : swell
          ? { width: nw + WING * 2 + HOVER.width, height: nh + HOVER.height, radius: 16 }
          : { width: nw + WING * 2, height: nh, radius: 14 };
  const big = showing && sized !== null;
  const shoulder = big ? SHOULDER.big : SHOULDER.closed;
  // Closed, the window keeps room to swell and for the corners' curve, so the pointer never leaves it mid-spring.
  const closedRoom = { x: (HOVER.width / 2 + SHOULDER.closed) * 2, y: HOVER.height };
  const winWidth = big ? island.width + PAD.x * 2 : nw + WING * 2 + closedRoom.x;
  const winHeight = big ? island.height + PAD.bottom : nh + closedRoom.y;

  // The spring for the size it goes to: growing opens, shrinking closes, the pointer's few points swell.
  const lastSize = useRef({ width: island.width, height: island.height, motion: "close" as Motion });
  if (island.width !== lastSize.current.width || island.height !== lastSize.current.height) {
    const dw = island.width - lastSize.current.width;
    const dh = island.height - lastSize.current.height;
    const small = Math.abs(dw) <= HOVER.width + 0.5 && Math.abs(dh) <= HOVER.height + 0.5;
    const motion: Motion = small && !big ? "hover" : dw > 0 || dh > 0 ? "open" : "close";
    lastSize.current = { width: island.width, height: island.height, motion };
  }
  const motion = lastSize.current.motion;

  // The window grows before the island springs open and shrinks after it settles, so nothing is cut;
  // hidden once the island is back to the notch's own size.
  const placed = useRef({ width: 0, height: 0 });
  useEffect(() => {
    if (!info) return;
    const place = (width: number, height: number) => {
      placed.current = { width, height };
      void host.notchPlace(width, height).catch(() => {});
    };
    const target = showing ? { width: winWidth, height: winHeight } : { width: 0, height: 0 };
    const cur = placed.current;
    if (target.width >= cur.width && target.height >= cur.height) {
      place(target.width, target.height);
      return;
    }
    if (showing) place(Math.max(cur.width, target.width), Math.max(cur.height, target.height));
    const timer = setTimeout(() => place(target.width, target.height), SETTLE_MS);
    return () => clearTimeout(timer);
  }, [host, info, showing, winWidth, winHeight]);

  const homeOf = (id: string) => homes.find((h) => h.homeId === id);
  const style = {
    "--dk-notch-w": `${island.width}px`,
    "--dk-notch-h": `${island.height}px`,
    "--dk-notch-r": `${island.radius}px`,
    "--dk-notch-s": `${shoulder}px`,
    "--dk-notch-top": `${nh}px`,
    "--dk-notch-ear": `${sized ? nh : island.height}px`,
  } as CSSProperties;
  // The dropped line, kept while it fades out (what it said may be gone by then: a timer cleared it).
  const peekNode =
    state.kind === "needs" && state.help[0] ? (
      <HelpLine home={homeOf(state.help[0].homeId)} help={state.help[0]} onAct={haptic} />
    ) : showUse && using ? (
      <UseLine home={homeOf(using.homeId)} work={using} />
    ) : done ? (
      <DoneLine home={homeOf(done.work.homeId)} done={done} />
    ) : null;
  if (peekNode && panel === "peek") lastPeek.current = peekNode;
  const use = state.work.some((w) => w.use === "computer")
    ? "computer"
    : state.work.some((w) => w.use === "browser")
      ? "browser"
      : undefined;

  return (
    <div className="dk-notch" data-theme="dark">
      <div
        className="dk-notch__shape"
        data-big={big || undefined}
        data-hover={swell || undefined}
        data-motion={motion}
        data-use={visible ? use : undefined}
        style={style}
        onPointerEnter={(e) => {
          if (e.pointerType !== "mouse") return;
          // A tap of the trackpad as the pointer reaches it, as the lab's island.
          if (visible) haptic();
          setHover(true);
        }}
        onPointerLeave={() => setHover(false)}
      >
        <Shoulder side="l" />
        <Shoulder side="r" />
        <div className="dk-notch__island">
          {visible && !sized && (
            <button
              type="button"
              className="dk-notch__hit"
              aria-label={t("desktop.notch.label")}
              onClick={() => {
                haptic();
                setMode(note ? "message" : "open");
              }}
            />
          )}
          {visible && note && !sized && (
            <NoteWings home={homes.find((h) => h.status?.org?.id === note.orgId)} note={note} />
          )}
          {visible && !(note && !sized) && sized !== "open" && sized !== "message" && (
            <Wings homes={homes} state={state} done={showDone ? done : null} now={now} peeking={sized === "peek"} />
          )}
          {shown === "peek" && (
            <div className="dk-notch__peek" data-leaving={!panel || undefined}>
              {peekNode ?? lastPeek.current}
            </div>
          )}
          {panel && panel !== "peek" && (
            <button
              type="button"
              className="dk-notch__top"
              aria-label={t("desktop.common.close")}
              onClick={() => setMode("closed")}
            />
          )}
          {shown === "message" && message && (
            <div className="dk-notch__body" ref={body} data-leaving={!panel || undefined}>
              <MessagePanel
                key={message.id}
                home={homes.find((h) => h.status?.org?.id === message.orgId)}
                message={message}
                now={now}
                onHold={setHeld}
                onAct={haptic}
                onDone={dropMessage}
              />
            </div>
          )}
          {shown === "open" && (
            <div className="dk-notch__body" ref={body} data-leaving={!panel || undefined}>
              <OpenList homes={homes} state={state} done={showDone ? done : null} now={now} onAct={haptic} />
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

/**
 * "Estrategista de Mídia respondeu": its face, when, its first lines, the reply field (a message only) and
 * "Abrir chat" with the workspace's unread count.
 */
function MessagePanel({
  home,
  message,
  now,
  onHold,
  onAct,
  onDone,
}: {
  home: Home | undefined;
  message: IslandMessage;
  now: number;
  onHold: (held: boolean) => void;
  onAct: () => void;
  onDone: () => void;
}) {
  const { t } = useTranslation();
  const host = useHost();
  const [text, setText] = useState("");
  const [sending, setSending] = useState<"idle" | "sending" | "sent" | "failed">("idle");
  const someone = { id: "", name: t("desktop.notch.someAgent") };
  const known = message.agent?.name ? message.agent : null;
  const agent = known ? { ...agentOf(home, known), ...(known.look ? { look: known.look } : {}) } : someone;
  const title = {
    message: "desktop.notch.replied",
    question: "desktop.notch.asked",
    approval: "desktop.notch.approval",
    failed: "desktop.notch.failed",
  }[message.mode];
  const when = message.at ? since(message.at, t, now) : "";
  const canReply = message.mode === "message" && !!message.channelId;
  // Aprovar and Recusar only for what the server calls routine; the rest is seen in the chat.
  const decidable = message.mode === "approval" && message.approval?.routine === true;
  const [deciding, setDeciding] = useState<
    "idle" | "approving" | "refusing" | "approved" | "refused" | "skipped" | "failed"
  >("idle");
  const busy = deciding === "approving" || deciding === "refusing";

  useEffect(() => onHold(text.trim().length > 0 || sending === "sending" || busy), [text, sending, busy, onHold]);

  const decide = (approve: boolean) => {
    const id = message.approval?.id;
    if (!id || busy) return;
    onAct();
    setDeciding(approve ? "approving" : "refusing");
    host
      .islandDecide(message, id, approve)
      .then((r) => {
        if (r === "skipped") {
          setDeciding("skipped");
          return;
        }
        setDeciding(approve ? "approved" : "refused");
        setTimeout(onDone, SENT_MS);
      })
      .catch(() => setDeciding("failed"));
  };

  const send = (e: FormEvent) => {
    e.preventDefault();
    const words = text.trim();
    if (!words || sending === "sending") return;
    onAct();
    setSending("sending");
    host
      .islandReply(message, words)
      .then(() => {
        setText("");
        setSending("sent");
        setTimeout(onDone, SENT_MS);
      })
      .catch(() => setSending("failed"));
  };
  const open = () => {
    onAct();
    void host.islandOpen(message).catch(() => {});
    onDone();
  };

  return (
    <div className="dk-notch__msg">
      <div className="dk-notch__line">
        <AgentFace agent={agent} size="md" expression={message.mode === "failed" ? undefined : "happy"} />
        <span className="dk-notch__text">
          <b>{t(title, { agent: agent.name })}</b>
          <small>{[message.label ?? message.orgName, when].filter(Boolean).join(" · ")}</small>
        </span>
      </div>
      {(message.approval?.title || message.text) && (
        <p className="dk-notch__msg-text">{message.approval?.title || message.text}</p>
      )}
      {decidable && deciding !== "approved" && deciding !== "refused" && deciding !== "skipped" && (
        <div className="dk-notch__decide">
          <Button size="sm" disabled={busy} loading={deciding === "refusing"} onClick={() => decide(false)}>
            {t("desktop.notch.refuse")}
          </Button>
          <Button
            size="sm"
            variant="primary"
            disabled={busy}
            loading={deciding === "approving"}
            onClick={() => decide(true)}
          >
            {t("desktop.notch.approve")}
          </Button>
        </div>
      )}
      {(deciding === "approved" || deciding === "refused") && (
        <p className="dk-notch__msg-note dk-notch__ok">
          {t(deciding === "approved" ? "desktop.notch.approved" : "desktop.notch.refused")}
        </p>
      )}
      {deciding === "skipped" && <p className="dk-notch__msg-note">{t("desktop.notch.seeInChat")}</p>}
      {deciding === "failed" && <p className="dk-notch__msg-note">{t("desktop.notch.decideFailed")}</p>}
      {canReply && (
        <form className="dk-notch__reply" onSubmit={send}>
          <input
            className="dk-notch__field"
            value={text}
            maxLength={4000}
            placeholder={t("desktop.notch.replyTo", { agent: agent.name })}
            aria-label={t("desktop.notch.replyTo", { agent: agent.name })}
            disabled={sending === "sending" || sending === "sent"}
            onChange={(e) => {
              setText(e.target.value);
              if (sending === "failed") setSending("idle");
            }}
          />
          <Button
            type="submit"
            size="sm"
            variant="primary"
            icon={sending === "sent" ? "check" : "send"}
            iconOnly
            aria-label={t("desktop.notch.send")}
            loading={sending === "sending"}
            disabled={!text.trim() || sending === "sent"}
          />
        </form>
      )}
      {sending === "failed" && <p className="dk-notch__msg-note">{t("desktop.notch.sendFailed")}</p>}
      {sending === "sent" && <p className="dk-notch__msg-note dk-notch__ok">{t("desktop.notch.sent")}</p>}
      <div className="dk-notch__msg-foot">
        <Button size="sm" onClick={open}>
          {t("desktop.notch.openChat")}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          onClick={() => {
            onAct();
            onDone();
          }}
        >
          {t("desktop.notch.dismiss")}
        </Button>
        {message.unread > 0 && (
          <span className="dk-notch__muted">{t("desktop.notch.unread", { count: message.unread })}</span>
        )}
      </div>
    </div>
  );
}

/** A top corner curving into the menu bar, as the notch's own do. */
function Shoulder({ side }: { side: "l" | "r" }) {
  return (
    <svg
      className={`dk-notch__shoulder dk-notch__shoulder--${side}`}
      viewBox="0 0 1 1"
      preserveAspectRatio="none"
      aria-hidden="true"
    >
      <path d={side === "l" ? "M 0 0 Q 1 0 1 1 L 1 0 Z" : "M 1 0 Q 0 0 0 1 L 0 0 Z"} />
    </svg>
  );
}

const same = (a: NotchInfo | null, b: NotchInfo | null) =>
  a === b || (!!a && !!b && a.width === b.width && a.height === b.height);

/** A message waiting for a click: its agent's face on the left, what it is on the right. */
function NoteWings({ home, note }: { home: Home | undefined; note: IslandMessage }) {
  const { t } = useTranslation();
  const known = note.agent?.name ? note.agent : null;
  const agent = known
    ? { ...agentOf(home, known), ...(known.look ? { look: known.look } : {}) }
    : { id: "", name: t("desktop.notch.someAgent") };
  // An approval or a failed run asks more of the person than a reply or a question.
  const kind =
    note.mode === "failed" || note.mode === "approval"
      ? { icon: "bell" as const, tone: "dk-notch__warn" }
      : { icon: "message" as const, tone: "dk-notch__ok" };
  return (
    <>
      <span className="dk-notch__wing dk-notch__wing--l">
        <AgentFace agent={agent} size="xs" expression={note.mode === "failed" ? undefined : "happy"} />
      </span>
      <span className="dk-notch__wing dk-notch__wing--r" data-note>
        <Icon name={kind.icon} size={14} className={kind.tone} />
        <span className="dk-notch__dot" aria-hidden="true" />
      </span>
    </>
  );
}

/** Up to two agents on the left wing; on the right, what matters now. */
function Wings({
  homes,
  state,
  done,
  now,
  peeking,
}: {
  homes: Home[];
  state: NotchState;
  done: Done | null;
  now: number;
  peeking: boolean;
}) {
  const seen = new Map<string, { home: Home | undefined; agent: { id: string; name: string } }>();
  const add = (homeId: string, agent?: { id: string; name: string }) => {
    if (agent && !seen.has(agent.id)) seen.set(agent.id, { home: homes.find((h) => h.homeId === homeId), agent });
  };
  if (state.kind === "needs") for (const h of state.help) add(h.homeId, { id: h.agentId, name: "" });
  for (const w of state.work) add(w.homeId, w.agent);
  if (done) add(done.work.homeId, done.work.agent);
  const faces = [...seen.values()].slice(0, 2);
  const first = faces[0] ? agentOf(faces[0].home, faces[0].agent) : null;
  const started = oldestStart(state.work);
  const face = state.kind === "working" ? "writing" : "waiting";
  return (
    <>
      {!peeking && (
        <span className="dk-notch__wing dk-notch__wing--l">
          {faces.map((f) => (
            <AgentFace
              key={f.agent.id}
              agent={agentOf(f.home, f.agent)}
              size="xs"
              state={done ? "idle" : face}
              expression={done ? "happy" : undefined}
            />
          ))}
        </span>
      )}
      <span className="dk-notch__wing dk-notch__wing--r">
        {state.kind === "needs" ? (
          <Icon name="pointer" size={14} className="dk-notch__warn" />
        ) : state.kind === "paused" ? (
          <Icon name="pause" size={14} className="dk-notch__muted" />
        ) : done ? (
          <Icon name="check" size={14} className="dk-notch__ok" />
        ) : (
          <>
            {state.work.some((w) => w.use === "computer") ? (
              <Icon name="computerMac" size={14} className="dk-notch__use" />
            ) : state.work.some((w) => w.use === "browser") ? (
              <Icon name="globe" size={14} className="dk-notch__use" />
            ) : (
              <Spinner size={14} color={normalizeAppearance(first?.look).color} />
            )}
            {started !== null && <span className="dk-notch__clock">{elapsedClock(now - started)}</span>}
          </>
        )}
      </span>
    </>
  );
}

/** "Bento precisa de você" with Abrir: the conversation on the site, where the person takes over. */
function HelpLine({
  home,
  help,
  row,
  onAct,
}: {
  home: Home | undefined;
  help: NotchHelp;
  row?: boolean;
  onAct?: () => void;
}) {
  const { t } = useTranslation();
  const host = useHost();
  const agent = agentOf(home, { id: help.agentId, name: t("desktop.notch.someAgent") });
  return (
    <div className={row ? "dk-notch__row" : "dk-notch__line"}>
      <AgentFace agent={agent} size="sm" state="waiting" />
      <span className="dk-notch__text">
        <b>{t("desktop.notch.needs", { agent: agent.name })}</b>
        <small>{[help.host, help.request].filter(Boolean).join(" · ")}</small>
      </span>
      <Button
        size="sm"
        variant="primary"
        onClick={(e) => {
          e.stopPropagation();
          onAct?.();
          const server = home ? homeServer(home) : null;
          if (server) void host.openExternal(siteLink(server, help.link, server)).catch(() => {});
        }}
      >
        {t("desktop.notch.open")}
      </Button>
    </div>
  );
}

/** "Dev está usando este Mac": its mouse and keys, or a browser and where it is. */
function UseLine({ home, work }: { home: Home | undefined; work: NotchWork }) {
  const { t } = useTranslation();
  const store = useStore();
  const agent = agentOf(home, work.agent ?? { id: "", name: t("desktop.notch.someAgent") });
  const computer = work.use === "computer";
  return (
    <div className="dk-notch__line">
      <AgentFace agent={agent} size="sm" state="writing" />
      <span className="dk-notch__text">
        <b>{t(computer ? "desktop.notch.usingComputer" : "desktop.notch.usingBrowser", { agent: agent.name })}</b>
        <small>{computer ? t("desktop.notch.computerHint") : work.where}</small>
      </span>
      {work.macDesktop ? (
        <Button
          size="sm"
          variant="danger"
          onClick={(e) => {
            e.stopPropagation();
            void store.request(work.homeId, { type: "desktop.stop" }).catch(() => {});
          }}
        >
          {t("desktop.notch.stop")}
        </Button>
      ) : (
        <Icon name={computer ? "computerMac" : "globe"} size={16} className="dk-notch__use" />
      )}
    </div>
  );
}

function DoneLine({ home, done, row }: { home: Home | undefined; done: Done; row?: boolean }) {
  const { t, i18n } = useTranslation();
  const agent = agentOf(home, done.work.agent ?? { id: "", name: t("desktop.notch.someAgent") });
  const what = saidText(t, done.work, (iso) => clock(iso, i18n.language, new Date()));
  return (
    <div className={row ? "dk-notch__row" : "dk-notch__line"}>
      <AgentFace agent={agent} size="sm" expression="happy" />
      <span className="dk-notch__text">
        <b>{t("desktop.notch.done", { agent: agent.name })}</b>
        <small>{[what, elapsedClock(done.ms)].filter(Boolean).join(" · ")}</small>
      </span>
    </div>
  );
}

function WorkRow({ home, work, now }: { home: Home | undefined; work: NotchWork; now: number }) {
  const { t, i18n } = useTranslation();
  const store = useStore();
  const agent = work.agent ? agentOf(home, work.agent) : null;
  const what = saidText(t, work, (iso) => clock(iso, i18n.language, new Date()));
  const color = normalizeAppearance(agent?.look).color;
  const started = work.startedAt ? Date.parse(work.startedAt) : Number.NaN;
  const who = agent?.name || t("desktop.notch.someAgent");
  const title =
    work.use === "computer"
      ? t("desktop.notch.usingComputer", { agent: who })
      : work.browser
        ? t("desktop.notch.inBrowser", { agent: who })
        : work.use === "browser"
          ? t("desktop.notch.usingBrowser", { agent: who })
          : agent
            ? `${agent.name} · ${what}`
            : what;
  return (
    <div className="dk-notch__row">
      {agent ? <AgentFace agent={agent} size="sm" state="writing" /> : <BrandFace size="sm" />}
      <span className="dk-notch__text">
        <b>{title}</b>
        <small>
          <Spinner size={14} color={color} />
          {work.where && <span>{work.where}</span>}
          {work.command && <code className="dk-code-inline">{work.command}</code>}
        </small>
      </span>
      {work.macDesktop ? (
        <Button
          size="sm"
          variant="danger"
          onClick={(e) => {
            e.stopPropagation();
            void store.request(work.homeId, { type: "desktop.stop" }).catch(() => {});
          }}
        >
          {t("desktop.notch.stop")}
        </Button>
      ) : (
        Number.isFinite(started) && <span className="dk-notch__clock">{elapsedClock(now - started)}</span>
      )}
    </div>
  );
}

function OpenList({
  homes,
  state,
  done,
  now,
  onAct,
}: {
  homes: Home[];
  state: NotchState;
  done: Done | null;
  now: number;
  onAct: () => void;
}) {
  const { t } = useTranslation();
  const host = useHost();
  const store = useStore();
  const toast = useToast();
  const homeOf = (id: string) => homes.find((h) => h.homeId === id);
  const [pending, run] = usePending<"resume">();
  const resume = () =>
    run("resume", () => store.requestAll({ type: "resume" }).catch(() => toast(t("desktop.common.error"), "alert")));
  return (
    <>
      <div className="dk-notch__head">
        {t("desktop.notch.here")} <Count n={state.work.length + state.help.length} />
      </div>
      {state.kind === "paused" && (
        <div className="dk-notch__row">
          <span className="dk-notch__text">
            <b>{t("desktop.notch.pausedTitle")}</b>
            <small>{t("desktop.notch.pausedBody")}</small>
          </span>
          <Button size="sm" variant="primary" icon="play" loading={pending === "resume"} onClick={() => void resume()}>
            {t("desktop.notch.resume")}
          </Button>
        </div>
      )}
      {state.help.map((h) => (
        <HelpLine key={h.key} home={homeOf(h.homeId)} help={h} row onAct={onAct} />
      ))}
      {state.work.map((w) => (
        <WorkRow key={w.key} home={homeOf(w.homeId)} work={w} now={now} />
      ))}
      {done && <DoneLine home={homeOf(done.work.homeId)} done={done} row />}
      <div className="dk-notch__foot">
        <button type="button" className="dk-notch__link" onClick={() => void host.showWindow("popover")}>
          {t("desktop.notch.openApp")}
        </button>
      </div>
    </>
  );
}
