import type { LiveVoiceRoom, Message } from "@dougbot/client";
import { useLiveVoice } from "@dougbot/client";
import { keys } from "@dougbot/client/boot";
import { useQueryClient } from "@tanstack/react-query";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useOrg } from "@/components/org-context";
import { useRealtimeConnection } from "@/realtime/live-context";
import type { LiveVoiceRuntimeControls, LiveVoiceRuntimeSnapshot, Ring } from "./LiveVoiceRuntime";
import { IDLE_PREVIEW, type LiveVoiceApi } from "./live-voice-context";
import type { VoicePreviewLike } from "./preview";

const LazyLiveVoiceRuntimeHost = lazy(() =>
  import("./LiveVoiceRuntime").then((m) => ({ default: m.LiveVoiceRuntimeHost })),
);

function useLiveVoiceController() {
  const { org } = useOrg();
  const qc = useQueryClient();
  const connection = useRealtimeConnection();
  const status = useLiveVoice(org.id);

  const [runtimeNeeded, setRuntimeNeeded] = useState(false);
  const [ring, setRing] = useState<Ring | null>(null);
  const [snapshot, setSnapshot] = useState<LiveVoiceRuntimeSnapshot>({
    room: null,
    roomChannel: null,
    agentCall: null,
  });

  const controlsRef = useRef<LiveVoiceRuntimeControls | null>(null);
  const pendingRef = useRef<((controls: LiveVoiceRuntimeControls) => void)[]>([]);
  const realPreviewRef = useRef<VoicePreviewLike | null>(null);
  const previewListenersRef = useRef<Set<() => void>>(new Set());
  const previewUnsubRef = useRef<(() => void) | null>(null);

  const runWithControls = useCallback((task: (controls: LiveVoiceRuntimeControls) => void) => {
    const controls = controlsRef.current;
    if (controls) {
      task(controls);
      return;
    }
    pendingRef.current.push(task);
    setRuntimeNeeded(true);
  }, []);

  const flushPending = useCallback(() => {
    const controls = controlsRef.current;
    if (!controls || pendingRef.current.length === 0) return;
    const tasks = pendingRef.current;
    pendingRef.current = [];
    for (const task of tasks) task(controls);
  }, []);

  const attachPreview = useCallback((next: VoicePreviewLike) => {
    previewUnsubRef.current?.();
    realPreviewRef.current = next;
    previewUnsubRef.current = next.subscribe(() => {
      for (const listener of previewListenersRef.current) listener();
    });
    for (const listener of previewListenersRef.current) listener();
  }, []);

  useEffect(() => () => previewUnsubRef.current?.(), []);

  useEffect(
    () =>
      connection?.onUserEvent((e) => {
        const event = e as { type: string; room?: LiveVoiceRoom; [key: string]: unknown };
        if (event.type === "live.room" && event.room) {
          const next = event.room;
          qc.setQueryData(keys.liveRoom(org.id, next.channelId), next.status === "live" ? next : null);
        } else if (event.type === "live.ring" && typeof event.channelId === "string") {
          setRuntimeNeeded(true);
          setRing({
            roomId: String(event.roomId),
            channelId: event.channelId,
            channelName: typeof event.channelName === "string" ? event.channelName : null,
            byName: typeof event.byName === "string" ? event.byName : "",
            byUserId: typeof event.byUserId === "string" ? event.byUserId : "",
          });
        }
      }),
    [connection, qc, org.id],
  );

  const preview = useMemo<VoicePreviewLike>(
    () => ({
      subscribe: (fn) => {
        previewListenersRef.current.add(fn);
        return () => {
          previewListenersRef.current.delete(fn);
        };
      },
      getState: () => realPreviewRef.current?.getState() ?? IDLE_PREVIEW,
      fellBack: (agentId, voice) => realPreviewRef.current?.fellBack(agentId, voice) ?? null,
      isOn: (agentId, voice) => realPreviewRef.current?.isOn(agentId, voice) ?? false,
      toggle: (agentId, voice) => runWithControls((c) => c.preview.toggle(agentId, voice)),
      stop: () => realPreviewRef.current?.stop(),
    }),
    [runWithControls],
  );

  const startRoom = useCallback(
    (channelId: string, agentIds: string[], title: string, options?: { topic?: string | null; invite?: string[] }) =>
      runWithControls((c) => c.startRoom(channelId, agentIds, title, options)),
    [runWithControls],
  );

  const callAgent = useCallback(
    (agentId: string, channelId: string) => runWithControls((c) => c.callAgent(agentId, channelId)),
    [runWithControls],
  );

  const listen = useCallback((message: Message) => runWithControls((c) => c.listen(message)), [runWithControls]);

  // A read that failed lets the call try: the server refuses it with its own words when there is truly no key.
  const known = status.data !== undefined || status.isError;
  const available = status.data ? status.data.state === "ok" : status.isError;
  const value = useMemo<LiveVoiceApi>(
    () => ({
      available,
      known,
      room: snapshot.room,
      roomChannel: snapshot.roomChannel,
      startRoom,
      callAgent,
      callAgentOr: (agentId, channelId, needsKey) => (available || !known ? callAgent(agentId, channelId) : needsKey()),
      agentCall: snapshot.agentCall,
      listen,
      preview,
    }),
    [available, known, snapshot, startRoom, callAgent, listen, preview],
  );

  const host = runtimeNeeded ? (
    <Suspense fallback={null}>
      <LazyLiveVoiceRuntimeHost
        ring={ring}
        onClearRing={() => setRing(null)}
        controlsRef={controlsRef}
        onSnapshot={setSnapshot}
        onPreviewReady={attachPreview}
        onReady={flushPending}
      />
    </Suspense>
  ) : null;

  return { value, host };
}

/** Lazy runtime bridge implementation kept out of the first-screen `chat` chunk. */
export function LiveVoiceBridgeImpl({ onSync }: { onSync: (api: LiveVoiceApi) => void }) {
  const { value, host } = useLiveVoiceController();
  useEffect(() => {
    onSync(value);
  }, [onSync, value]);
  return host;
}
