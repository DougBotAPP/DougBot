import type { Agent, DesktopViewState, Message } from "@dougbot/client";
import { useApi } from "@dougbot/client";
import { mayAsk } from "@dougbot/client/lib/audience";
import { errorText } from "@dougbot/client/lib/errors";
import type { FloorAgent } from "@dougbot/client/lib/live-floor";
import { can } from "@dougbot/client/lib/permissions";
import { isRightHand } from "@dougbot/client/lib/right-hand";
import { playSound } from "@dougbot/client/lib/sounds";
import { Avatar, Button, Checkbox, Dialog, DialogBody, DialogFooter, Icon, Textarea } from "@dougbot/ui";
import { Link, useNavigate } from "@tanstack/react-router";
import {
  type CSSProperties,
  lazy,
  type ReactNode,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { AgentAvatar } from "@/components/AgentAvatar";
import { useOpenComputer } from "@/components/computer/open";
import { openLivePage } from "@/components/live/open";
import { useOrg } from "@/components/org-context";
import { useDirectory } from "@/hooks/useDirectory";
import { useRealtimeConnection } from "@/realtime/context";
import { AgentCall } from "./agent-call";
import type { CallPanelAgent, CallPanelPerson } from "./CallChatPanel";
import { useFloatDrag } from "./float-drag";
import { CaptionsIcon, HandsetIcon, MicOffIcon, ScreenOffIcon, ScreenShareIcon } from "./icons";
import { ListenCall } from "./listen";
import { VoicePreview } from "./preview";
import { type Caption, RoomCall, type Who } from "./room";
import { type StageWorkView, useStageWork } from "./stage-work";
import { VoiceWave } from "./VoiceWave";
import "./live-voice.css";

const LazyAgentScreen = lazy(() => import("./AgentScreen").then((m) => ({ default: m.AgentScreen })));
const LazyCallWorkView = lazy(() => import("./CallWorkView").then((m) => ({ default: m.CallWorkView })));
const LazyCallChatPanel = lazy(() => import("./CallChatPanel").then((m) => ({ default: m.CallChatPanel })));

/*
 * Live voice in the web app (ADR doug-0006): a voice room per conversation, laid out like a video meeting (a tile per
 * person and agent, the one speaking lit), that keeps going while the person moves around the app (it shrinks to a
 * pill); and "Ouvir" on a message, a small bar while the voice tells it.
 */

interface ListenSession {
  call: ListenCall;
  agentId: string | null;
  name: string;
}

import { useLiveVoiceActions } from "./LiveVoice";

export interface Ring {
  roomId: string;
  channelId: string;
  channelName: string | null;
  byName: string;
  byUserId: string;
}

export interface LiveVoiceRuntimeControls {
  startRoom: (
    channelId: string,
    agentIds: string[],
    title: string,
    options?: { topic?: string | null; invite?: string[] },
  ) => void;
  callAgent: (agentId: string, channelId: string) => void;
  listen: (message: Message) => void;
  preview: VoicePreview;
}

export interface LiveVoiceRuntimeSnapshot {
  room: RoomCall | null;
  roomChannel: string | null;
  agentCall: AgentCall | null;
}

function speechLanguage(lang: string) {
  if (lang === "pt" || lang.startsWith("pt")) return "pt-BR";
  return lang || "pt-BR";
}

export function LiveVoiceRuntimeHost({
  ring,
  onClearRing,
  controlsRef,
  onSnapshot,
  onPreviewReady,
  onReady,
}: {
  ring: Ring | null;
  onClearRing: () => void;
  controlsRef: { current: LiveVoiceRuntimeControls | null };
  onSnapshot: (snap: LiveVoiceRuntimeSnapshot) => void;
  onPreviewReady: (preview: VoicePreview) => void;
  onReady: () => void;
}) {
  const { org, me } = useOrg();
  const api = useApi();
  const { i18n } = useTranslation();
  const connection = useRealtimeConnection();
  const dir = useDirectory(org.id);
  const [room, setRoom] = useState<{ call: RoomCall; channelId: string; title: string; n: number } | null>(null);
  const [minimized, setMinimized] = useState(false);
  const [listen, setListen] = useState<ListenSession | null>(null);
  const [agentCall, setAgentCall] = useState<{ call: AgentCall; agentId: string; channelId: string; n: number } | null>(
    null,
  );
  const [agentMinimized, setAgentMinimized] = useState(false);
  const language = speechLanguage(i18n.language);
  const floorAgents = useMemo<FloorAgent[]>(
    () => [...dir.agentById.values()].map((a) => ({ id: a.id, name: a.name, handle: a.handle })),
    [dir.agentById],
  );
  const names = useRef(dir.memberById);
  names.current = dir.memberById;

  const startRoom = useCallback(
    (channelId: string, agentIds: string[], title: string, options?: { topic?: string | null; invite?: string[] }) => {
      setMinimized(false);
      if (room && room.channelId === channelId && room.call.getState().phase === "live") return;
      void room?.call.leave();
      const call = new RoomCall({
        api,
        orgId: org.id,
        channelId,
        me: me.user.id,
        agents: floorAgents,
        connection,
        language,
      });
      call.personName = (id) => names.current.get(id)?.name;
      setRoom((was) => ({ call, channelId, title, n: (was?.n ?? 0) + 1 }));
      void call.start(agentIds, options);
    },
    [room, api, org.id, me.user.id, floorAgents, connection, language],
  );

  const callAgent = useCallback(
    (agentId: string, channelId: string) => {
      setAgentMinimized(false);
      if (agentCall && agentCall.agentId === agentId && agentCall.call.getState().phase !== "ended") return;
      void agentCall?.call.stop();
      void listen?.call.stop();
      const call = new AgentCall({ api, orgId: org.id, agentId, channelId, language, connection });
      setAgentCall((was) => ({ call, agentId, channelId, n: (was?.n ?? 0) + 1 }));
      void call.start();
    },
    [agentCall, listen, api, org.id, language, connection],
  );

  const startListen = useCallback(
    (session: Omit<ListenSession, "call">, options: ConstructorParameters<typeof ListenCall>[0]) => {
      void listen?.call.stop();
      const call = new ListenCall(options);
      setListen({ ...session, call });
      void call.start();
    },
    [listen],
  );

  useEffect(() => {
    room?.call.setAgents(floorAgents);
  }, [room, floorAgents]);

  const preview = useMemo(() => new VoicePreview({ api, orgId: org.id, language }), [api, org.id, language]);
  useEffect(() => {
    onPreviewReady(preview);
    return () => preview.stop();
  }, [preview, onPreviewReady]);

  controlsRef.current = {
    startRoom,
    callAgent,
    listen: (message: Message) => {
      const agent = message.author.type === "agent" ? dir.agentById.get(message.author.id ?? "") : undefined;
      const person = message.author.type === "person" ? dir.memberById.get(message.author.id ?? "") : undefined;
      startListen(
        { agentId: agent?.id ?? null, name: agent?.name ?? person?.name ?? "" },
        { api, orgId: org.id, kind: "listen", messageId: message.id, language },
      );
    },
    preview,
  };

  useEffect(() => {
    onReady();
  }, [onReady]);

  useEffect(() => {
    onSnapshot({
      room: room?.call ?? null,
      roomChannel: room?.channelId ?? null,
      agentCall: agentCall?.call ?? null,
    });
  }, [room, agentCall, onSnapshot]);

  return (
    <>
      {room && (
        <RoomStage
          key={room.n}
          call={room.call}
          title={room.title}
          minimized={minimized}
          onMinimize={setMinimized}
          onClose={() => setRoom(null)}
        />
      )}
      {ring && (
        <IncomingCall
          ring={ring}
          inCall={room !== null && room.channelId === ring.channelId && room.call.getState().phase === "live"}
          onJoin={() => {
            onClearRing();
            startRoom(ring.channelId, [], ring.channelName ? `#${ring.channelName}` : "");
          }}
          onClose={onClearRing}
        />
      )}
      {listen && <ListenBar session={listen} onClose={() => setListen(null)} />}
      {agentCall &&
        (agentMinimized ? (
          <AgentCallBar
            key={agentCall.n}
            call={agentCall.call}
            agentId={agentCall.agentId}
            onExpand={() => setAgentMinimized(false)}
            onClose={() => setAgentCall(null)}
          />
        ) : (
          <AgentCallStage
            key={agentCall.n}
            call={agentCall.call}
            agentId={agentCall.agentId}
            channelId={agentCall.channelId}
            onMinimize={() => setAgentMinimized(true)}
            onClose={() => setAgentCall(null)}
          />
        ))}
    </>
  );
}

// ── The room ──────────────────────────────────────────────────────────────────

function useCall(call: RoomCall) {
  return useSyncExternalStore(call.subscribe, call.getState);
}

function elapsedMs(since: number | null, now: number) {
  if (since === null || Number.isNaN(since)) return "0:00";
  const s = Math.max(0, Math.floor((now - since) / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${sec}` : `${m}:${sec}`;
}

function useNow(ms = 1000) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

/** Isolates the 1 Hz elapsed clock so call stages and participant tiles never re-render every second. */
function ElapsedClock({ startedAt, className }: { startedAt: string | number | undefined; className?: string }) {
  const now = useNow();
  const since = typeof startedAt === "number" ? startedAt : startedAt ? Date.parse(startedAt) : null;
  const text = elapsedMs(since, now);
  return className ? <span className={className}>{text}</span> : <>{text}</>;
}

const CAPTION_TTL_MS = 9000;

/** Isolates caption expiry timers so the call stage and tiles never re-render while captions age out. */
function LiveCaptions({
  captions,
  enabled,
  nameOf,
}: {
  captions: readonly Caption[];
  enabled: boolean;
  nameOf: (who: Who) => string;
}) {
  const [now, setNow] = useState(() => Date.now());
  const latestAt = captions.at(-1)?.at ?? 0;
  const refNow = latestAt > now ? latestAt : now;
  const recent = enabled ? captions.filter((c) => refNow - c.at < CAPTION_TTL_MS).slice(-2) : [];
  const oldestAt = recent[0]?.at ?? null;
  useEffect(() => {
    if (oldestAt === null) return;
    const wait = Math.max(0, oldestAt + CAPTION_TTL_MS - Date.now()) + 20;
    const id = setTimeout(() => setNow(Date.now()), wait);
    return () => clearTimeout(id);
  }, [oldestAt]);
  return (
    <div className="lv-captions" aria-live="polite">
      {recent.map((c: Caption) => (
        <p
          key={c.n ?? `${c.who}-${c.at}`}
          className={c.live ? "lv-captions__line lv-captions__line--live" : "lv-captions__line"}
        >
          <b>{nameOf(c.who)}</b> {c.text}
        </p>
      ))}
    </div>
  );
}

/** Writes how loud `who` is into the tile's `--lv-level` each frame: the glow follows the voice without re-renders. */
function useGlow(call: RoomCall | ListenCall | AgentCall, who: Who | null) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let frame = 0;
    const tick = () => {
      const level = who
        ? "level" in call
          ? (call as RoomCall).level(who)
          : who.startsWith("agent:")
            ? (call as ListenCall | AgentCall).loudness()
            : 0
        : 0;
      const el = ref.current;
      if (el) {
        el.style.setProperty("--lv-level", level.toFixed(3));
        el.toggleAttribute("data-speaking", level > 0.08);
      }
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [call, who]);
  return ref;
}

type StageSpotlight =
  | { kind: "file"; view: Extract<StageWorkView, { status: "ready" }> }
  | { kind: "screen"; agentId: string }
  | null;

/**
 * Coordinates what holds the Spotlight area when screens and/or a live file are active on a call:
 * - A newly staged live file opens in Spotlight automatically so cells/slides/text are legible.
 * - A shared agent screen renders inside its tile in grid view and expands to Spotlight when pinned (or switched to).
 * - When both a live file and a shared screen are active, the user can flip between them with one click.
 */
function useStageFocus(screenAgentIds: readonly string[], stageWorkView: StageWorkView) {
  const [pinnedScreenId, setPinnedScreenId] = useState<string | null>(null);
  const [prefer, setPrefer] = useState<"file" | "screen">("file");
  const fileId = stageWorkView.status === "ready" ? stageWorkView.work.fileId : null;
  const lastFileId = useRef<string | null>(null);

  useEffect(() => {
    if (fileId && fileId !== lastFileId.current) {
      setPrefer("file");
    }
    lastFileId.current = fileId;
  }, [fileId]);

  useEffect(() => {
    if (pinnedScreenId && !screenAgentIds.includes(pinnedScreenId)) {
      setPinnedScreenId(null);
    }
  }, [pinnedScreenId, screenAgentIds]);

  const hasFile = stageWorkView.status === "ready";
  const activeScreenId =
    pinnedScreenId && screenAgentIds.includes(pinnedScreenId) ? pinnedScreenId : (screenAgentIds[0] ?? null);
  const hasBoth = hasFile && activeScreenId !== null;

  let spotlight: StageSpotlight = null;
  if (hasFile && (!activeScreenId || prefer === "file")) {
    spotlight = { kind: "file", view: stageWorkView };
  } else if (hasFile && activeScreenId && prefer === "screen") {
    spotlight = { kind: "screen", agentId: activeScreenId };
  } else if (pinnedScreenId && screenAgentIds.includes(pinnedScreenId)) {
    spotlight = { kind: "screen", agentId: pinnedScreenId };
  }

  const toggleScreenSpotlight = useCallback(
    (agentId: string) => {
      if (spotlight?.kind === "screen" && spotlight.agentId === agentId) {
        setPinnedScreenId(null);
        if (hasFile) setPrefer("file");
      } else {
        setPinnedScreenId(agentId);
        setPrefer("screen");
      }
    },
    [spotlight, hasFile],
  );

  const selectMode = useCallback(
    (mode: "file" | "screen") => {
      setPrefer(mode);
      if (mode === "screen" && activeScreenId) setPinnedScreenId(activeScreenId);
    },
    [activeScreenId],
  );

  return { spotlight, hasBoth, activeScreenId, toggleScreenSpotlight, selectMode };
}

function StageSwitcher({ mode, onSelect }: { mode: "file" | "screen"; onSelect: (mode: "file" | "screen") => void }) {
  const { t } = useTranslation();
  return (
    <div className="lv-switch" role="tablist">
      <button
        type="button"
        role="tab"
        aria-selected={mode === "file"}
        className="lv-switch__btn"
        data-active={mode === "file" || undefined}
        onClick={() => onSelect("file")}
      >
        {t("liveVoice.room.switchToFile")}
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={mode === "screen"}
        className="lv-switch__btn"
        data-active={mode === "screen" || undefined}
        onClick={() => onSelect("screen")}
      >
        {t("liveVoice.room.switchToScreen")}
      </button>
    </div>
  );
}

export function RoomStage({
  call,
  title,
  minimized,
  onMinimize,
  onClose,
}: {
  call: RoomCall;
  /** The conversation's name, as its header says it. */
  title: string;
  minimized: boolean;
  onMinimize: (on: boolean) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const { org, me } = useOrg();
  const dir = useDirectory(org.id);
  const live = useLiveVoiceActions();
  const openComputer = useOpenComputer();
  const navigate = useNavigate();
  const state = useCall(call);
  const [captionsOn, setCaptionsOn] = useState(true);
  const [confirmEnd, setConfirmEnd] = useState(false);
  const [inviting, setInviting] = useState(false);
  const [invitingAgent, setInvitingAgent] = useState(false);
  const [sideTab, setSideTab] = useState<"chat" | "people" | null>(null);
  const room = state.room;
  const screenAgentIds = useMemo(() => room?.screenAgentIds ?? [], [room?.screenAgentIds]);
  const stageWorkView = useStageWork(org.id, room?.stageWork ?? null);
  const focus = useStageFocus(screenAgentIds, stageWorkView);

  const openAgentComputer = useCallback(
    (agentId: string) => {
      onMinimize(true);
      openComputer(agentId);
    },
    [onMinimize, openComputer],
  );
  const openStagedFile = useCallback(
    (fileId: string) => {
      onMinimize(true);
      openLivePage(navigate, org.id, fileId);
    },
    [onMinimize, navigate, org.id],
  );

  const people = room?.people.map((p) => p.userId) ?? [me.user.id];
  const ordered = [me.user.id, ...people.filter((u) => u !== me.user.id)];
  const agents = (room?.agentIds ?? []).flatMap((id) => {
    const a = dir.agentById.get(id);
    return a ? [a] : [];
  });
  const host = room?.hostUserId === me.user.id;
  const nameOf = (who: Who) => {
    const [type, id] = who.split(":");
    if (type === "agent") return dir.agentById.get(id ?? "")?.name ?? "";
    return id === me.user.id ? t("liveVoice.you") : (dir.memberById.get(id ?? "")?.name ?? "");
  };

  if (state.phase === "ended" || state.phase === "failed") {
    return createPortal(
      <div className="lv-stage lv-stage--done" role="dialog" aria-modal="true" aria-label={t("liveVoice.room.title")}>
        <div className="lv-done">
          {state.phase === "failed" ? <Icon name="alert" /> : <HandsetIcon hangUp />}
          <h2>{state.phase === "failed" ? t("liveVoice.room.failed") : t("liveVoice.room.ended")}</h2>
          <p>
            {state.phase === "failed"
              ? errorText(t, state.error)
              : room?.reportMessageId || (room?.lines.length ?? 0) > 1
                ? t("liveVoice.room.report")
                : t("liveVoice.room.noNotes")}
          </p>
          <Button variant="primary" onClick={onClose}>
            {t("common.close")}
          </Button>
        </div>
      </div>,
      document.body,
    );
  }

  if (minimized) {
    return createPortal(
      <section className="lv-pill" aria-label={t("liveVoice.room.title")}>
        <span className="lv-pill__dot" aria-hidden="true" />
        <span className="lv-pill__text">
          {t("liveVoice.room.inCall")} · <ElapsedClock startedAt={room?.startedAt} />
        </span>
        <button
          type="button"
          className="lv-round lv-round--sm"
          data-off={!state.micOn || undefined}
          aria-label={state.micOn ? t("liveVoice.room.micOff") : t("liveVoice.room.micOn")}
          aria-pressed={!state.micOn}
          onClick={() => call.toggleMic()}
        >
          {state.micOn ? <Icon name="mic" /> : <MicOffIcon />}
        </button>
        <Button
          size="sm"
          variant="ghost"
          iconOnly
          icon="expand"
          aria-label={t("liveVoice.room.open")}
          onClick={() => onMinimize(false)}
        />
        <button
          type="button"
          className="lv-round lv-round--sm lv-round--leave"
          aria-label={t("liveVoice.room.leave")}
          title={t("liveVoice.room.leave")}
          onClick={() => void call.leave()}
        >
          <HandsetIcon hangUp />
        </button>
      </section>,
      document.body,
    );
  }

  const tiles = ordered.length + agents.length;
  const columns = tiles <= 1 ? 1 : tiles <= 4 ? 2 : tiles <= 9 ? 3 : 4;
  const spotlightAgent =
    focus.spotlight?.kind === "screen" ? (dir.agentById.get(focus.spotlight.agentId) ?? null) : null;

  const panelPeople: CallPanelPerson[] = ordered.map((userId) => {
    const person = dir.memberById.get(userId);
    return {
      id: userId,
      name: userId === me.user.id ? t("liveVoice.you") : (person?.name ?? ""),
      image: person?.image,
      isMe: userId === me.user.id,
      isHost: room?.hostUserId === userId,
      muted: userId === me.user.id && !state.micOn,
    };
  });
  const panelAgents: CallPanelAgent[] = agents.map((agent) => ({
    id: agent.id,
    name: agent.name,
    role: agent.role,
    sharing: screenAgentIds.includes(agent.id),
    working: state.working[agent.id],
    holder: state.holder === agent.id,
    voice: host ? state.agentVoices[agent.id] : undefined,
  }));

  const participantTiles = (compact: boolean) => (
    <>
      {ordered.map((userId) => {
        const person = dir.memberById.get(userId);
        return (
          <Tile
            key={userId}
            call={call}
            who={`person:${userId}`}
            name={userId === me.user.id ? t("liveVoice.you") : (person?.name ?? "")}
            muted={userId === me.user.id && !state.micOn}
            compact={compact}
            face={
              <Avatar name={person?.name ?? ""} imageUrl={person?.image ?? undefined} size={compact ? "md" : "xl"} />
            }
          />
        );
      })}
      {agents.map((agent) => {
        const sharing = screenAgentIds.includes(agent.id);
        const inSpotlight = focus.spotlight?.kind === "screen" && focus.spotlight.agentId === agent.id;
        return (
          <Tile
            key={agent.id}
            call={call}
            who={`agent:${agent.id}`}
            name={agent.name}
            role={compact ? undefined : agent.role}
            holder={state.holder === agent.id}
            working={state.working[agent.id]}
            voice={host ? state.agentVoices[agent.id] : undefined}
            compact={compact}
            screen={sharing && !inSpotlight && !compact ? { agentId: agent.id, on: true } : undefined}
            sharing={sharing}
            spotlighted={inSpotlight}
            face={<AgentAvatar agentId={agent.id} name={agent.name} size={compact ? "md" : "xl"} />}
            onToggleScreen={
              room && !compact ? () => void call.setAgentScreen(agent.id, !sharing).catch(() => {}) : undefined
            }
            onSpotlight={sharing ? () => focus.toggleScreenSpotlight(agent.id) : undefined}
            onOpenComputer={sharing && !compact ? () => openAgentComputer(agent.id) : undefined}
            onGive={!compact ? () => call.give(state.holder === agent.id ? null : agent.id) : undefined}
            onRemove={!compact ? () => void call.removeAgent(agent.id).catch(() => {}) : undefined}
          />
        );
      })}
    </>
  );

  return createPortal(
    <div
      className="lv-stage"
      data-side={sideTab !== null || undefined}
      role="dialog"
      aria-modal="true"
      aria-label={t("liveVoice.room.title")}
    >
      <header className="lv-top ac-actline">
        <span className="lv-top__title">
          {title || t("liveVoice.room.title")}
          <ElapsedClock startedAt={room?.startedAt} className="lv-top__time" />
          {focus.hasBoth && focus.spotlight && (
            <StageSwitcher mode={focus.spotlight.kind} onSelect={focus.selectMode} />
          )}
        </span>
        <span className="lv-top__acts">
          {state.phase === "joining" && <span className="lv-top__note">{t("liveVoice.room.joining")}</span>}
          {room && (
            <>
              <Button
                size="sm"
                variant="ghost"
                icon="agent"
                className="lv-top__invite"
                aria-label={t("liveVoice.room.inviteAgent")}
                title={t("liveVoice.room.inviteAgent")}
                onClick={() => setInvitingAgent(true)}
              >
                <span className="lv-top__btn-text">{t("liveVoice.room.inviteAgent")}</span>
              </Button>
              <Button
                size="sm"
                variant="ghost"
                icon="personAdd"
                className="lv-top__invite"
                aria-label={t("liveVoice.room.invite")}
                title={t("liveVoice.room.invite")}
                onClick={() => setInviting(true)}
              >
                <span className="lv-top__btn-text">{t("liveVoice.room.invite")}</span>
              </Button>
            </>
          )}
          <Button
            size="sm"
            variant="ghost"
            iconOnly
            icon="members"
            className="lv-top__toggle"
            data-active={sideTab === "people" || undefined}
            aria-pressed={sideTab === "people"}
            aria-label={t("liveVoice.room.people")}
            title={t("liveVoice.room.people")}
            onClick={() => setSideTab((cur) => (cur === "people" ? null : "people"))}
          />
          <Button
            size="sm"
            variant="ghost"
            iconOnly
            icon="sidebar"
            className="lv-top__toggle"
            data-active={sideTab === "chat" || undefined}
            aria-pressed={sideTab === "chat"}
            aria-label={t("liveVoice.room.sideChat")}
            title={t("liveVoice.room.sideChat")}
            onClick={() => setSideTab((cur) => (cur === "chat" ? null : "chat"))}
          />
          <Button
            size="sm"
            variant="ghost"
            iconOnly
            icon="fullscreenExit"
            aria-label={t("liveVoice.room.minimize")}
            title={t("liveVoice.room.minimize")}
            onClick={() => onMinimize(true)}
          />
        </span>
      </header>
      <div className="lv-body" data-side={sideTab !== null || undefined}>
        <div className="lv-main">
          {focus.spotlight ? (
            <div className="lv-spotlight">
              <div className="lv-spotlight__stage">
                {focus.spotlight.kind === "file" ? (
                  <Suspense fallback={null}>
                    <LazyCallWorkView
                      key={focus.spotlight.view.work.fileId}
                      work={focus.spotlight.view.work}
                      artifact={focus.spotlight.view.artifact}
                      kind={focus.spotlight.view.kind}
                      agentName={dir.anyAgent(focus.spotlight.view.work.agentId)?.name ?? ""}
                      onOpenFile={openStagedFile}
                      onClose={() => void call.clearStage().catch(() => {})}
                    />
                  </Suspense>
                ) : spotlightAgent ? (
                  <ScreenSpotlight
                    agent={spotlightAgent}
                    working={state.working[spotlightAgent.id]}
                    onGrid={() => focus.toggleScreenSpotlight(spotlightAgent.id)}
                    onOpenComputer={() => openAgentComputer(spotlightAgent.id)}
                    onStopScreen={() => void call.setAgentScreen(spotlightAgent.id, false).catch(() => {})}
                  />
                ) : null}
              </div>
              <div className="lv-spotlight__rail">{participantTiles(true)}</div>
            </div>
          ) : (
            <div className="lv-grid" style={{ "--lv-cols": columns } as CSSProperties}>
              {participantTiles(false)}
            </div>
          )}
        </div>
        {sideTab && (
          <Suspense fallback={null}>
            <LazyCallChatPanel
              channelId={call.channelId}
              tab={sideTab}
              onTab={setSideTab}
              onClose={() => setSideTab(null)}
              people={panelPeople}
              agents={panelAgents}
              onToggleScreen={room ? (agentId, on) => void call.setAgentScreen(agentId, on).catch(() => {}) : undefined}
              onOpenComputer={openAgentComputer}
              onGiveWord={(agentId) => call.give(state.holder === agentId ? null : agentId)}
              onRemoveAgent={(agentId) => void call.removeAgent(agentId).catch(() => {})}
              onInvitePeople={room ? () => setInviting(true) : undefined}
              onInviteAgent={room ? () => setInvitingAgent(true) : undefined}
            />
          </Suspense>
        )}
      </div>
      <VoiceWave read={call.spectrum} className="lv-wave--stage" />
      <LiveCaptions captions={state.captions} enabled={captionsOn} nameOf={nameOf} />
      <footer className="lv-bar">
        <span className="lv-bar__side">
          {state.holder
            ? t("liveVoice.room.hasWord", { name: dir.agentById.get(state.holder)?.name ?? "" })
            : agents.length
              ? t("liveVoice.room.agentsListen")
              : ""}
        </span>
        <span className="lv-bar__main">
          <button
            type="button"
            className="lv-round"
            data-off={!state.micOn || undefined}
            aria-pressed={!state.micOn}
            aria-label={state.micOn ? t("liveVoice.room.micOff") : t("liveVoice.room.micOn")}
            title={state.micOn ? t("liveVoice.room.micOff") : t("liveVoice.room.micOn")}
            onClick={() => call.toggleMic()}
          >
            {state.micOn ? <Icon name="mic" /> : <MicOffIcon />}
          </button>
          <button
            type="button"
            className="lv-round"
            data-on={captionsOn || undefined}
            aria-pressed={captionsOn}
            aria-label={t("liveVoice.room.captions")}
            title={t("liveVoice.room.captions")}
            onClick={() => setCaptionsOn((v) => !v)}
          >
            <CaptionsIcon />
          </button>
          {agents.length > 0 && (
            <button
              type="button"
              className="lv-round"
              disabled={!state.holder}
              aria-label={t("liveVoice.room.quiet")}
              title={t("liveVoice.room.quiet")}
              onClick={() => call.give(null)}
            >
              <Icon name="pause" />
            </button>
          )}
          <button
            type="button"
            className="lv-round lv-round--leave"
            aria-label={t("liveVoice.room.leave")}
            title={t("liveVoice.room.leave")}
            onClick={() => void call.leave()}
          >
            <HandsetIcon hangUp />
          </button>
        </span>
        <span className="lv-bar__side lv-bar__side--end">
          {room && (
            <Button size="sm" variant="danger" onClick={() => setConfirmEnd(true)}>
              {t("liveVoice.room.endAll")}
            </Button>
          )}
        </span>
      </footer>
      {inviting && <InviteDialog call={call} onClose={() => setInviting(false)} />}
      {invitingAgent && (
        <InviteAgentDialog call={call} available={live?.available ?? false} onClose={() => setInvitingAgent(false)} />
      )}
      <Dialog
        open={confirmEnd}
        onOpenChange={setConfirmEnd}
        title={t("liveVoice.room.endTitle")}
        description={t("liveVoice.room.endText")}
        closeLabel={t("common.close")}
        width={440}
      >
        <DialogFooter>
          <Button onClick={() => setConfirmEnd(false)}>{t("common.cancel")}</Button>
          <Button
            variant="danger"
            onClick={() => {
              setConfirmEnd(false);
              void call.endForAll();
            }}
          >
            {t("liveVoice.room.endAll")}
          </Button>
        </DialogFooter>
      </Dialog>
    </div>,
    document.body,
  );
}

function ScreenSpotlight({
  agent,
  working,
  onGrid,
  onOpenComputer,
  onStopScreen,
}: {
  agent: Agent;
  working?: boolean;
  onGrid: () => void;
  onOpenComputer: () => void;
  onStopScreen: () => void;
}) {
  const { t } = useTranslation();
  const [viewState, setViewState] = useState<DesktopViewState | null>(null);
  const live = viewState === "live";
  const failed = viewState === "forbidden" || viewState === "unavailable" || viewState === "outdated";

  return (
    <section className="lv-screen-spot" aria-label={t("liveVoice.room.stageScreen", { name: agent.name })}>
      <header className="lv-screen-spot__bar ac-actline">
        <span className="lv-screen-spot__info">
          <AgentAvatar agentId={agent.id} name={agent.name} size="xs" running={working} />
          <span className="lv-screen-spot__title">{t("liveVoice.room.stageScreen", { name: agent.name })}</span>
          {working && <span className="lv-screen-spot__chip">{t("liveVoice.room.working")}</span>}
        </span>
        <span className="lv-screen-spot__acts ac-acts">
          <Button size="sm" variant="ghost" icon="grid" onClick={onGrid}>
            {t("liveVoice.room.grid")}
          </Button>
          <Button size="sm" variant="ghost" icon="external" className="lv-screen-spot__open" onClick={onOpenComputer}>
            {t("liveVoice.room.openComputer")}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            iconOnly
            aria-label={t("liveVoice.room.hideScreen")}
            title={t("liveVoice.room.hideScreen")}
            onClick={onStopScreen}
          >
            <ScreenOffIcon />
          </Button>
        </span>
      </header>
      <div className="lv-screen-spot__body">
        <div className="lv-tile__screen" data-live={live || undefined}>
          <Suspense fallback={null}>
            <LazyAgentScreen agentId={agent.id} name={agent.name} working={working} onView={setViewState} />
          </Suspense>
        </div>
        {!live && (
          <div className="lv-screen-spot__fallback">
            <AgentAvatar agentId={agent.id} name={agent.name} size="xl" running={working} />
            <span className="lv-screen-spot__status">
              {failed ? t("liveVoice.room.screenUnavailable") : t("liveVoice.room.connectingScreen")}
            </span>
          </div>
        )}
      </div>
    </section>
  );
}

function Tile({
  call,
  who,
  name,
  role,
  face,
  muted,
  holder,
  working,
  voice,
  compact = false,
  screen,
  sharing = false,
  spotlighted = false,
  onToggleScreen,
  onSpotlight,
  onOpenComputer,
  onGive,
  onRemove,
}: {
  call: RoomCall | AgentCall;
  who: Who;
  name: string;
  role?: string;
  face: ReactNode;
  muted?: boolean;
  holder?: boolean;
  /** Working on something asked during the call. */
  working?: boolean;
  voice?: "connecting" | "live" | "failed";
  compact?: boolean;
  screen?: { agentId: string; on: boolean };
  sharing?: boolean;
  spotlighted?: boolean;
  onToggleScreen?: () => void;
  onSpotlight?: () => void;
  onOpenComputer?: () => void;
  onGive?: () => void;
  onRemove?: () => void;
}) {
  const { t } = useTranslation();
  const ref = useGlow(call, who);
  const [screenState, setScreenState] = useState<DesktopViewState | null>(null);
  const screenActive = Boolean(screen?.on);

  useEffect(() => {
    if (!screenActive) setScreenState(null);
  }, [screenActive]);

  const screenLive = screenActive && screenState === "live";
  const screenFailed =
    screenActive && (screenState === "forbidden" || screenState === "unavailable" || screenState === "outdated");

  return (
    <div
      ref={ref}
      className="lv-tile"
      data-holder={holder || undefined}
      data-voice={voice}
      data-compact={compact || undefined}
      data-screen={screenLive || undefined}
    >
      {screenActive && screen && (
        <div className="lv-tile__screen" data-live={screenLive || undefined}>
          <Suspense fallback={null}>
            <LazyAgentScreen agentId={screen.agentId} name={name} working={working} onView={setScreenState} />
          </Suspense>
        </div>
      )}
      {!screenLive && <div className="lv-tile__face">{face}</div>}
      <div className="lv-tile__name">
        {muted && (
          <span className="lv-tile__muted" role="img" aria-label={t("liveVoice.room.muted")}>
            <MicOffIcon />
          </span>
        )}
        {screenLive ? (
          <span className="lv-tile__screen-badge">
            <span className="lv-tile__live-dot" aria-hidden="true" />
            <span>{name}</span>
            <span className="lv-tile__sep" aria-hidden="true">
              ·
            </span>
            <span className="lv-tile__screen-word">{t("liveVoice.room.screenShared")}</span>
          </span>
        ) : (
          <>
            <span className="lv-tile__badge">{name}</span>
            {role && !compact && <span className="lv-tile__role">{role}</span>}
            {sharing && compact && <span className="lv-tile__screen-pill">{t("liveVoice.room.switchToScreen")}</span>}
          </>
        )}
      </div>
      <div className="lv-tile__tools">
        {holder && <span className="lv-tile__chip">{t("liveVoice.room.word")}</span>}
        {working && !holder && (
          <span className="lv-tile__chip lv-tile__chip--muted">{t("liveVoice.room.working")}</span>
        )}
        {screenActive && !screenLive && !screenFailed && !holder && !working && (
          <span className="lv-tile__chip lv-tile__chip--muted">{t("liveVoice.room.connectingScreen")}</span>
        )}
        {screenFailed && (
          <span className="lv-tile__chip lv-tile__chip--bad">{t("liveVoice.room.screenUnavailable")}</span>
        )}
        {voice === "connecting" && (
          <span className="lv-tile__chip lv-tile__chip--muted">{t("liveVoice.room.connecting")}</span>
        )}
        {voice === "failed" && (
          <span className="lv-tile__chip lv-tile__chip--bad">{t("liveVoice.room.voiceFailed")}</span>
        )}
        {(onToggleScreen || onSpotlight || onOpenComputer || onGive || onRemove) && (
          <span className="lv-tile__acts">
            {onSpotlight && (
              <button
                type="button"
                className="lv-tile__icon"
                aria-label={spotlighted ? t("liveVoice.room.grid") : t("liveVoice.room.spotlight")}
                title={spotlighted ? t("liveVoice.room.grid") : t("liveVoice.room.spotlight")}
                onClick={onSpotlight}
              >
                <Icon name={spotlighted ? "grid" : "expand"} />
              </button>
            )}
            {onOpenComputer && (
              <button
                type="button"
                className="lv-tile__icon"
                aria-label={t("liveVoice.room.openComputer")}
                title={t("liveVoice.room.openComputer")}
                onClick={onOpenComputer}
              >
                <Icon name="external" />
              </button>
            )}
            {onToggleScreen && (
              <button
                type="button"
                className="lv-tile__icon"
                data-on={sharing || undefined}
                aria-pressed={sharing}
                aria-label={sharing ? t("liveVoice.room.hideScreen") : t("liveVoice.room.shareScreen")}
                title={sharing ? t("liveVoice.room.hideScreen") : t("liveVoice.room.shareScreen")}
                onClick={onToggleScreen}
              >
                {sharing ? <ScreenOffIcon /> : <ScreenShareIcon />}
              </button>
            )}
            {onGive && (
              <button type="button" className="lv-tile__give" onClick={onGive}>
                {holder ? t("liveVoice.room.takeWord") : t("liveVoice.room.giveWord")}
              </button>
            )}
            {onRemove && (
              <button
                type="button"
                className="lv-tile__remove"
                aria-label={t("liveVoice.room.removeAgent", { name })}
                title={t("liveVoice.room.removeAgent", { name })}
                onClick={onRemove}
              >
                <Icon name="close" />
              </button>
            )}
          </span>
        )}
      </div>
    </div>
  );
}

// ── Ouvir ─────────────────────────────────────────────────────────────────────

function ListenBar({ session, onClose }: { session: ListenSession; onClose: () => void }) {
  const { t } = useTranslation();
  const state = useSyncExternalStore(session.call.subscribe, session.call.getState);
  const ref = useGlow(session.call, "agent:listen");
  useEffect(() => {
    if (state.phase !== "ended") return;
    const timer = setTimeout(onClose, 1200);
    return () => clearTimeout(timer);
  }, [state.phase, onClose]);
  const line =
    state.phase === "failed"
      ? errorText(t, state.error)
      : state.phase === "connecting"
        ? t("liveVoice.listen.connecting")
        : state.phase === "ended" || state.phase === "waiting"
          ? t("liveVoice.listen.done")
          : state.asking
            ? t("liveVoice.listen.asking")
            : t("liveVoice.listen.telling", { name: session.name || t("liveVoice.listen.narrator") });
  return createPortal(
    <div className="lv-listen" role="status">
      <div ref={ref} className="lv-listen__face">
        {session.agentId ? (
          <AgentAvatar agentId={session.agentId} name={session.name} size="sm" />
        ) : (
          <Icon name="sound" />
        )}
      </div>
      <span className="lv-listen__text">{line}</span>
      <VoiceWave read={session.call.spectrum} pitch={5} className="lv-wave--bar" />
      {state.phase !== "failed" && state.phase !== "ended" && !state.asking && (
        <Button size="sm" variant="ghost" icon="mic" onClick={() => void session.call.ask()}>
          {t("liveVoice.listen.ask")}
        </Button>
      )}
      <Button
        size="sm"
        variant="ghost"
        iconOnly
        icon={state.phase === "failed" || state.phase === "ended" ? "close" : "stop"}
        aria-label={t("liveVoice.listen.stop")}
        onClick={() => {
          void session.call.stop();
          onClose();
        }}
      />
    </div>,
    document.body,
  );
}

/** Rings for this long, then goes (the mention stays in the conversation and the inbox). */
const RING_MS = 45_000;

function IncomingCall({
  ring,
  inCall,
  onJoin,
  onClose,
}: {
  ring: Ring;
  /** Already in that call: nothing to answer. */
  inCall: boolean;
  onJoin: () => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const dir = useDirectory(org.id);
  const navigate = useNavigate();
  const by = dir.memberById.get(ring.byUserId);
  useEffect(() => {
    if (inCall) return onClose();
    playSound("attention");
    const again = setInterval(() => playSound("attention"), 4000);
    const stop = setTimeout(onClose, RING_MS);
    return () => {
      clearInterval(again);
      clearTimeout(stop);
    };
  }, [inCall, onClose]);
  if (inCall) return null;
  const name = by?.name ?? ring.byName;
  return createPortal(
    <section className="lv-ring" role="alertdialog" aria-label={t("liveVoice.ring.title", { name })}>
      <Avatar name={name} imageUrl={by?.image ?? undefined} size="md" />
      <span className="lv-ring__text">
        <b>{t("liveVoice.ring.title", { name })}</b>
        <span>{t("liveVoice.ring.where", { channel: ring.channelName ? `#${ring.channelName}` : "" })}</span>
      </span>
      <Button size="sm" onClick={onClose}>
        {t("liveVoice.ring.decline")}
      </Button>
      <Button
        size="sm"
        variant="primary"
        onClick={() => {
          void navigate({ to: "/org/$orgId/c/$channelId", params: { orgId: org.id, channelId: ring.channelId } });
          onJoin();
        }}
      >
        <HandsetIcon />
        {t("liveVoice.ring.join")}
      </Button>
    </section>,
    document.body,
  );
}

/** The workspace's people to call, but those left out (oneself, who's already on the call). */
function PeoplePicker({
  except,
  picked,
  onChange,
}: {
  except: string[];
  picked: string[];
  onChange: (ids: string[]) => void;
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const dir = useDirectory(org.id);
  const people = dir.members.filter((m) => !except.includes(m.userId));
  if (!people.length) return <p className="lv-pick__none">{t("liveVoice.invite.none")}</p>;
  return (
    <div className="lv-pick">
      {people.map((person) => {
        const on = picked.includes(person.userId);
        return (
          <div key={person.userId} className="lv-pick__row">
            <Checkbox
              id={`lv-person-${person.userId}`}
              checked={on}
              disabled={!on && picked.length >= 10}
              onCheckedChange={(next) =>
                onChange(next ? [...picked, person.userId] : picked.filter((id) => id !== person.userId))
              }
            />
            <label htmlFor={`lv-person-${person.userId}`} className="lv-pick__label">
              <Avatar name={person.name ?? ""} imageUrl={person.image ?? undefined} size="sm" />
              <span className="lv-pick__name">{person.name}</span>
            </label>
          </div>
        );
      })}
    </div>
  );
}

function InviteDialog({ call, onClose }: { call: RoomCall; onClose: () => void }) {
  const { t } = useTranslation();
  const { org, me } = useOrg();
  const dir = useDirectory(org.id);
  const state = useCall(call);
  const [picked, setPicked] = useState<string[]>([]);
  const [sending, setSending] = useState(false);
  const [refused, setRefused] = useState<string[]>([]);
  const [error, setError] = useState<unknown>(null);
  const here = [me.user.id, ...(state.room?.people.map((p) => p.userId) ?? [])];
  const send = async () => {
    setSending(true);
    setError(null);
    try {
      const out = await call.invite(picked);
      if (out.refused.length) {
        setRefused(out.refused);
        setPicked([]);
      } else onClose();
    } catch (e) {
      setError(e);
    } finally {
      setSending(false);
    }
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={t("liveVoice.invite.title")}
      description={t("liveVoice.invite.lead")}
      closeLabel={t("common.close")}
      width={400}
    >
      <DialogBody>
        <PeoplePicker except={here} picked={picked} onChange={setPicked} />
        {refused.length > 0 && (
          <p className="lv-pick__none" role="alert">
            {t("liveVoice.invite.refused", {
              names: refused.map((id) => dir.memberById.get(id)?.name ?? "").join(", "),
            })}
          </p>
        )}
        {error ? (
          <p className="lv-pick__none" role="alert">
            {errorText(t, error)}
          </p>
        ) : null}
      </DialogBody>
      <DialogFooter>
        <Button onClick={onClose}>{t("common.cancel")}</Button>
        <Button variant="primary" disabled={!picked.length || sending} onClick={() => void send()}>
          {t("liveVoice.invite.send")}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}

const MAX_ROOM_AGENTS = 5;

function InviteAgentDialog({ call, available, onClose }: { call: RoomCall; available: boolean; onClose: () => void }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const dir = useDirectory(org.id);
  const state = useCall(call);
  const [picked, setPicked] = useState<string[]>([]);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const inCallIds = state.room?.agentIds;
  const slots = Math.max(0, MAX_ROOM_AGENTS - (inCallIds?.length ?? 0));
  const canTalkAtAll = can(org, "talk_to_agents");
  const agents = useMemo(() => {
    const inCall = new Set(inCallIds ?? []);
    return [...dir.agentById.values()]
      .filter((a) => a.listed !== false && mayAsk(org, a) && !inCall.has(a.id))
      .sort((a, b) => Number(isRightHand(b)) - Number(isRightHand(a)));
  }, [dir.agentById, org, inCallIds]);
  const send = async () => {
    setSending(true);
    setError(null);
    try {
      await call.addAgents(picked);
      onClose();
    } catch (e) {
      setError(e);
    } finally {
      setSending(false);
    }
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={t("liveVoice.inviteAgent.title")}
      description={available ? t("liveVoice.inviteAgent.lead") : undefined}
      closeLabel={t("common.close")}
      width={420}
    >
      <DialogBody>
        {!available ? (
          <KeyWhere />
        ) : !canTalkAtAll ? (
          <p className="lv-pick__none">{t("liveVoice.inviteAgent.noPermission")}</p>
        ) : slots === 0 ? (
          <p className="lv-pick__none">{t("liveVoice.inviteAgent.full", { max: MAX_ROOM_AGENTS })}</p>
        ) : !agents.length ? (
          <p className="lv-pick__none">{t("liveVoice.inviteAgent.none")}</p>
        ) : (
          <div className="lv-pick">
            {agents.map((agent) => {
              const on = picked.includes(agent.id);
              return (
                <div key={agent.id} className="lv-pick__row">
                  <Checkbox
                    id={`lv-agent-${agent.id}`}
                    checked={on}
                    disabled={!on && picked.length >= slots}
                    onCheckedChange={(next) =>
                      setPicked((p) => (next ? [...p, agent.id] : p.filter((id) => id !== agent.id)))
                    }
                  />
                  <label htmlFor={`lv-agent-${agent.id}`} className="lv-pick__label">
                    <AgentAvatar agentId={agent.id} name={agent.name} size="sm" />
                    <span className="lv-pick__name">{agent.name}</span>
                    {agent.role && <span className="lv-pick__role">{agent.role}</span>}
                  </label>
                </div>
              );
            })}
          </div>
        )}
        {error ? (
          <p className="lv-pick__none" role="alert">
            {errorText(t, error)}
          </p>
        ) : null}
      </DialogBody>
      <DialogFooter>
        <Button onClick={onClose}>
          {available && canTalkAtAll && slots > 0 ? t("common.cancel") : t("common.close")}
        </Button>
        {available && canTalkAtAll && slots > 0 && agents.length > 0 && (
          <Button variant="primary" disabled={!picked.length || sending} onClick={() => void send()}>
            {t("liveVoice.inviteAgent.send")}
          </Button>
        )}
      </DialogFooter>
    </Dialog>
  );
}

export function StartCallDialog({
  agents,
  available,
  onClose,
  onStart,
}: {
  agents: Agent[];
  available: boolean;
  onClose: () => void;
  onStart: (agentIds: string[], options: { topic: string | null; invite: string[] }) => void;
}) {
  const { t } = useTranslation();
  const { me } = useOrg();
  const [people, setPeople] = useState<string[]>([]);
  const [topic, setTopic] = useState("");
  const canPick = available;
  // The Doug first when it is here (docs/adr/doug-0055-redesign-vidro.md: live voice talks with the Doug by default),
  // then the room's first agents.
  const [picked, setPicked] = useState<string[]>(() =>
    available
      ? [...agents]
          .sort((a, b) => Number(isRightHand(b)) - Number(isRightHand(a)))
          .slice(0, 3)
          .map((a) => a.id)
      : [],
  );
  const max = 5;
  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={t("liveVoice.call.title")}
      description={t("liveVoice.call.lead")}
      closeLabel={t("common.close")}
      width={440}
    >
      <DialogBody>
        <div className="lv-pick">
          {agents.map((agent) => {
            const on = picked.includes(agent.id);
            return (
              <div key={agent.id} className="lv-pick__row">
                <Checkbox
                  id={`lv-pick-${agent.id}`}
                  checked={on}
                  disabled={!canPick || (!on && picked.length >= max)}
                  onCheckedChange={(next) =>
                    setPicked((p) => (next ? [...p, agent.id] : p.filter((id) => id !== agent.id)))
                  }
                />
                <label htmlFor={`lv-pick-${agent.id}`} className="lv-pick__label">
                  <AgentAvatar agentId={agent.id} name={agent.name} size="sm" />
                  <span className="lv-pick__name">{agent.name}</span>
                  {agent.role && <span className="lv-pick__role">{agent.role}</span>}
                </label>
              </div>
            );
          })}
        </div>
        {canPick && picked.length > 0 && (
          <div className="lv-topic">
            <label className="lv-topic__label" htmlFor="lv-topic">
              {t("liveVoice.call.topic")}
            </label>
            <Textarea
              id="lv-topic"
              value={topic}
              rows={2}
              maxLength={500}
              placeholder={t("liveVoice.call.topicHint")}
              onChange={(e) => setTopic(e.target.value)}
            />
          </div>
        )}
        {!canPick && <KeyWhere />}
        <div className="lv-topic">
          <span className="lv-topic__label">{t("liveVoice.call.people")}</span>
          <PeoplePicker except={[me.user.id]} picked={people} onChange={setPeople} />
        </div>
      </DialogBody>
      <DialogFooter>
        <Button onClick={onClose}>{t("common.cancel")}</Button>
        <Button
          variant="primary"
          onClick={() => onStart(canPick ? picked : [], { topic: topic.trim() || null, invite: people })}
        >
          {picked.length ? t("liveVoice.call.startWith", { count: picked.length }) : t("liveVoice.call.peopleOnly")}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}

// ── A call with one agent ─────────────────────────────────────────────────────

/**
 * Full-stage 1:1 call with one agent: pairs the two tiles (you + agent, with live computer screen and Spotlight
 * live-file stage) beside a collapsible conversation panel so you can watch the agent work and read its reports
 * without leaving the call. Minimizes into the draggable `AgentCallBar` pill whenever you want to browse the app.
 */
export function AgentCallStage({
  call,
  agentId,
  channelId,
  onMinimize,
  onClose,
}: {
  call: AgentCall;
  agentId: string;
  channelId: string;
  onMinimize: () => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const { org, me } = useOrg();
  const dir = useDirectory(org.id);
  const openComputer = useOpenComputer();
  const navigate = useNavigate();
  const state = useSyncExternalStore(call.subscribe, call.getState);
  const [captionsOn, setCaptionsOn] = useState(true);
  const [sideTab, setSideTab] = useState<"chat" | "people" | null>(() =>
    typeof window !== "undefined" && window.innerWidth >= 1024 ? "chat" : null,
  );
  const agent = dir.agentById.get(agentId);
  const name = agent?.name ?? "";
  const screenAgentIds = useMemo(() => (state.screenOn ? [agentId] : []), [state.screenOn, agentId]);
  const stageWorkView = useStageWork(org.id, state.stageWork);
  const focus = useStageFocus(screenAgentIds, stageWorkView);

  useEffect(() => {
    if (state.phase !== "ended") return;
    const timer = setTimeout(onClose, 1200);
    return () => clearTimeout(timer);
  }, [state.phase, onClose]);

  const openAgentComputer = useCallback(() => {
    onMinimize();
    openComputer(agentId);
  }, [onMinimize, openComputer, agentId]);

  const openStagedFile = useCallback(
    (fileId: string) => {
      onMinimize();
      openLivePage(navigate, org.id, fileId);
    },
    [onMinimize, navigate, org.id],
  );

  if (state.phase === "ended" || state.phase === "failed") {
    return createPortal(
      <div
        className="lv-stage lv-stage--done"
        role="dialog"
        aria-modal="true"
        aria-label={t("liveVoice.agentCall.title", { name })}
      >
        <div className="lv-done">
          {state.phase === "failed" ? <Icon name="alert" /> : <HandsetIcon hangUp />}
          <h2>{state.phase === "failed" ? t("liveVoice.room.failed") : t("liveVoice.room.ended")}</h2>
          {state.phase === "failed" && <p>{errorText(t, state.error)}</p>}
          <Button variant="primary" onClick={onClose}>
            {t("common.close")}
          </Button>
        </div>
      </div>,
      document.body,
    );
  }

  const mePerson = dir.memberById.get(me.user.id);
  const inSpotlight = focus.spotlight?.kind === "screen" && focus.spotlight.agentId === agentId;
  const captionWho = (who: Who) => (who.startsWith("agent:") ? name : t("liveVoice.you"));

  const panelPeople: CallPanelPerson[] = [
    {
      id: me.user.id,
      name: t("liveVoice.you"),
      image: mePerson?.image,
      isMe: true,
      muted: !state.micOn,
    },
  ];
  const panelAgents: CallPanelAgent[] = [
    {
      id: agentId,
      name,
      role: agent?.role,
      sharing: state.screenOn,
    },
  ];

  const participantTiles = (compact: boolean) => (
    <>
      <Tile
        call={call}
        who={`person:${me.user.id}`}
        name={t("liveVoice.you")}
        muted={!state.micOn}
        compact={compact}
        face={
          <Avatar name={mePerson?.name ?? ""} imageUrl={mePerson?.image ?? undefined} size={compact ? "md" : "xl"} />
        }
      />
      <Tile
        call={call}
        who={`agent:${agentId}`}
        name={name}
        role={compact ? undefined : agent?.role}
        compact={compact}
        screen={state.screenOn && !inSpotlight && !compact ? { agentId, on: true } : undefined}
        sharing={state.screenOn}
        spotlighted={inSpotlight}
        face={<AgentAvatar agentId={agentId} name={name} size={compact ? "md" : "xl"} />}
        onToggleScreen={state.sessionId && !compact ? () => void call.setScreen(!state.screenOn) : undefined}
        onSpotlight={state.screenOn ? () => focus.toggleScreenSpotlight(agentId) : undefined}
        onOpenComputer={state.screenOn && !compact ? openAgentComputer : undefined}
      />
    </>
  );

  return createPortal(
    <div
      className="lv-stage"
      data-side={sideTab !== null || undefined}
      role="dialog"
      aria-modal="true"
      aria-label={t("liveVoice.agentCall.title", { name })}
    >
      <header className="lv-top ac-actline">
        <span className="lv-top__title">
          {t("liveVoice.agentCall.title", { name })}
          {state.phase === "live" && <ElapsedClock startedAt={state.startedAt} className="lv-top__time" />}
          {focus.hasBoth && focus.spotlight && (
            <StageSwitcher mode={focus.spotlight.kind} onSelect={focus.selectMode} />
          )}
        </span>
        <span className="lv-top__acts">
          {state.phase === "connecting" && (
            <span className="lv-top__note">{t("liveVoice.agentCall.connecting", { name })}</span>
          )}
          <Button
            size="sm"
            variant="ghost"
            iconOnly
            icon="members"
            className="lv-top__toggle"
            data-active={sideTab === "people" || undefined}
            aria-pressed={sideTab === "people"}
            aria-label={t("liveVoice.room.people")}
            title={t("liveVoice.room.people")}
            onClick={() => setSideTab((cur) => (cur === "people" ? null : "people"))}
          />
          <Button
            size="sm"
            variant="ghost"
            iconOnly
            icon="sidebar"
            className="lv-top__toggle"
            data-active={sideTab === "chat" || undefined}
            aria-pressed={sideTab === "chat"}
            aria-label={t("liveVoice.room.sideChat")}
            title={t("liveVoice.room.sideChat")}
            onClick={() => setSideTab((cur) => (cur === "chat" ? null : "chat"))}
          />
          <Button
            size="sm"
            variant="ghost"
            iconOnly
            icon="fullscreenExit"
            aria-label={t("liveVoice.room.minimize")}
            title={t("liveVoice.room.minimize")}
            onClick={onMinimize}
          />
        </span>
      </header>
      <div className="lv-body" data-side={sideTab !== null || undefined}>
        <div className="lv-main">
          {focus.spotlight ? (
            <div className="lv-spotlight">
              <div className="lv-spotlight__stage">
                {focus.spotlight.kind === "file" ? (
                  <Suspense fallback={null}>
                    <LazyCallWorkView
                      key={focus.spotlight.view.work.fileId}
                      work={focus.spotlight.view.work}
                      artifact={focus.spotlight.view.artifact}
                      kind={focus.spotlight.view.kind}
                      agentName={name}
                      onOpenFile={openStagedFile}
                      onClose={() => void call.clearStage()}
                    />
                  </Suspense>
                ) : agent ? (
                  <ScreenSpotlight
                    agent={agent}
                    onGrid={() => focus.toggleScreenSpotlight(agentId)}
                    onOpenComputer={openAgentComputer}
                    onStopScreen={() => void call.setScreen(false)}
                  />
                ) : null}
              </div>
              <div className="lv-spotlight__rail">{participantTiles(true)}</div>
            </div>
          ) : (
            <div
              className="lv-grid lv-grid--duo"
              data-has-screen={state.screenOn || undefined}
              style={{ "--lv-cols": 1 } as CSSProperties}
            >
              {participantTiles(false)}
            </div>
          )}
        </div>
        {sideTab && (
          <Suspense fallback={null}>
            <LazyCallChatPanel
              channelId={channelId}
              tab={sideTab}
              onTab={setSideTab}
              onClose={() => setSideTab(null)}
              people={panelPeople}
              agents={panelAgents}
              onToggleScreen={state.sessionId ? (_id, on) => void call.setScreen(on) : undefined}
              onOpenComputer={openAgentComputer}
            />
          </Suspense>
        )}
      </div>
      <VoiceWave read={call.spectrum} className="lv-wave--stage" />
      <LiveCaptions captions={state.captions} enabled={captionsOn} nameOf={captionWho} />
      <footer className="lv-bar">
        <span className="lv-bar__side">
          {state.phase === "connecting"
            ? t("liveVoice.agentCall.connecting", { name })
            : state.micOn
              ? t("liveVoice.agentCall.listening")
              : t("liveVoice.room.muted")}
        </span>
        <span className="lv-bar__main">
          <button
            type="button"
            className="lv-round"
            data-off={!state.micOn || undefined}
            aria-pressed={!state.micOn}
            aria-label={state.micOn ? t("liveVoice.room.micOff") : t("liveVoice.room.micOn")}
            title={state.micOn ? t("liveVoice.room.micOff") : t("liveVoice.room.micOn")}
            onClick={() => call.toggleMic()}
          >
            {state.micOn ? <Icon name="mic" /> : <MicOffIcon />}
          </button>
          {state.sessionId && (
            <button
              type="button"
              className="lv-round"
              data-on={state.screenOn || undefined}
              aria-pressed={state.screenOn}
              aria-label={state.screenOn ? t("liveVoice.room.hideScreen") : t("liveVoice.room.shareScreen")}
              title={state.screenOn ? t("liveVoice.room.hideScreen") : t("liveVoice.room.shareScreen")}
              onClick={() => void call.setScreen(!state.screenOn)}
            >
              {state.screenOn ? <ScreenOffIcon /> : <ScreenShareIcon />}
            </button>
          )}
          <button
            type="button"
            className="lv-round"
            data-on={captionsOn || undefined}
            aria-pressed={captionsOn}
            aria-label={t("liveVoice.room.captions")}
            title={t("liveVoice.room.captions")}
            onClick={() => setCaptionsOn((v) => !v)}
          >
            <CaptionsIcon />
          </button>
          <button
            type="button"
            className="lv-round lv-round--leave"
            aria-label={t("liveVoice.agentCall.hangUp")}
            title={t("liveVoice.agentCall.hangUp")}
            onClick={() => {
              void call.stop();
              onClose();
            }}
          >
            <HandsetIcon hangUp />
          </button>
        </span>
        <span className="lv-bar__side lv-bar__side--end" />
      </footer>
    </div>,
    document.body,
  );
}

/**
 * The minimized call bar of a call with one agent: small, draggable, so the person can browse the rest of the app
 * while talking and expand back to the full stage at any time.
 */
export function AgentCallBar({
  call,
  agentId,
  onExpand,
  onClose,
}: {
  call: AgentCall;
  agentId: string;
  onExpand?: () => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const dir = useDirectory(org.id);
  const state = useSyncExternalStore(call.subscribe, call.getState);
  const ref = useGlow(call, "agent:call");
  const float = useFloatDrag<HTMLElement>("dougbot.callbar.offset");
  const agent = dir.agentById.get(agentId);
  const name = agent?.name ?? "";
  useEffect(() => {
    if (state.phase !== "ended") return;
    const timer = setTimeout(onClose, 1200);
    return () => clearTimeout(timer);
  }, [state.phase, onClose]);
  const line =
    state.phase === "failed"
      ? errorText(t, state.error)
      : state.phase === "connecting"
        ? t("liveVoice.agentCall.connecting", { name })
        : state.phase === "ended"
          ? t("liveVoice.room.ended")
          : state.caption
            ? state.caption.text
            : state.screenOn
              ? t("liveVoice.room.screenShared")
              : state.micOn
                ? t("liveVoice.agentCall.listening")
                : t("liveVoice.room.muted");
  const done = state.phase === "failed" || state.phase === "ended";
  return createPortal(
    <section
      ref={float.ref}
      className="lv-callbar ac-mediarow ac-mediarow--row"
      data-dragging={float.dragging || undefined}
      style={float.style}
      {...float.handlers}
      aria-label={t("liveVoice.agentCall.title", { name })}
    >
      {!done && <VoiceWave read={call.spectrum} pitch={5} className="lv-wave--bar" />}
      <div ref={ref} className="lv-callbar__face ac-mediarow__face">
        <AgentAvatar agentId={agentId} name={name} size="sm" />
      </div>
      <span className="ac-mediarow__head">
        <b>{name}</b>
        {state.phase === "live" && <ElapsedClock startedAt={state.startedAt} className="lv-callbar__time" />}
      </span>
      <span className="ac-mediarow__end">
        {!done && onExpand && (
          <Button
            size="sm"
            variant="ghost"
            iconOnly
            icon="expand"
            aria-label={t("liveVoice.room.open")}
            title={t("liveVoice.room.open")}
            onClick={onExpand}
          />
        )}
        {!done && (
          <button
            type="button"
            className="lv-round lv-round--sm"
            data-off={!state.micOn || undefined}
            aria-pressed={!state.micOn}
            aria-label={state.micOn ? t("liveVoice.room.micOff") : t("liveVoice.room.micOn")}
            title={state.micOn ? t("liveVoice.room.micOff") : t("liveVoice.room.micOn")}
            onClick={() => call.toggleMic()}
          >
            {state.micOn ? <Icon name="mic" /> : <MicOffIcon />}
          </button>
        )}
        <button
          type="button"
          className={done ? "lv-round lv-round--sm" : "lv-round lv-round--sm lv-round--leave"}
          aria-label={done ? t("common.close") : t("liveVoice.agentCall.hangUp")}
          title={done ? t("common.close") : t("liveVoice.agentCall.hangUp")}
          onClick={() => {
            void call.stop();
            onClose();
          }}
        >
          {done ? <Icon name="close" /> : <HandsetIcon hangUp />}
        </button>
      </span>
      <div className="ac-mediarow__body">
        <span
          className="lv-callbar__line"
          data-who={state.caption?.who}
          aria-live={state.phase === "failed" ? "assertive" : "off"}
        >
          {line}
        </span>
      </div>
    </section>,
    document.body,
  );
}

/** Where the workspace's GPT-Live key goes, with the way there for who may put it. */
function KeyWhere() {
  const { t } = useTranslation();
  const { org } = useOrg();
  return (
    <p className="lv-keywhere">
      {t("liveVoice.call.keyWhere")}{" "}
      {can(org, "configure") ? (
        <Link className="ac-link" to="/org/$orgId/settings/$section" params={{ orgId: org.id, section: "voice" }}>
          {t("liveVoice.call.keyOpen")}
        </Link>
      ) : (
        t("liveVoice.call.keyAsk")
      )}
    </p>
  );
}

export function NeedsKeyDialog({ name, onClose }: { name: string; onClose: () => void }) {
  const { t } = useTranslation();
  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={t("liveVoice.call.needsKeyTitle", { name })}
      closeLabel={t("common.close")}
      width={440}
    >
      <DialogBody>
        <KeyWhere />
      </DialogBody>
      <DialogFooter>
        <Button onClick={onClose}>{t("common.close")}</Button>
      </DialogFooter>
    </Dialog>
  );
}
