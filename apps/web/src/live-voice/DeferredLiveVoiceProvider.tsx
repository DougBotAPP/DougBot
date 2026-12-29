import {
  type ComponentType,
  lazy,
  type ReactNode,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useAfterBoot } from "@/lib/after-boot";
import { IDLE_PREVIEW, type LiveVoiceApi, LiveVoiceContext } from "./live-voice-context";
import type { VoicePreviewLike } from "./preview";

const LazyLiveVoiceBridge = lazy(() => import("./LiveVoice").then((m) => ({ default: m.LiveVoiceBridge })));

/**
 * Non-remounting LiveVoice provider: supplies a stable `LiveVoiceContext` while deferring `LiveVoice.tsx`
 * (and `useLiveVoice`/`queries.ts`) until voice actions are invoked or the first screen is up (`useAfterBoot`).
 */
export function DeferredLiveVoiceProvider({
  children,
  Bridge = LazyLiveVoiceBridge,
}: {
  children: ReactNode;
  Bridge?: ComponentType<{ onSync: (api: LiveVoiceApi) => void }>;
}) {
  const booted = useAfterBoot();
  const [asked, setNeeded] = useState(false);
  const needed = booted || asked;
  const [liveApi, setLiveApi] = useState<LiveVoiceApi | null>(null);
  const liveRef = useRef<LiveVoiceApi | null>(null);
  const pendingRef = useRef<Array<(api: LiveVoiceApi) => void>>([]);
  /** Tasks that need the server's answer on live voice (`known`), not just the loaded code. */
  const knownRef = useRef<Array<(api: LiveVoiceApi) => void>>([]);
  const previewListenersRef = useRef<Set<() => void>>(new Set());

  const handleSync = useCallback((next: LiveVoiceApi) => {
    liveRef.current = next;
    setLiveApi(next);
    for (const task of pendingRef.current.splice(0)) task(next);
    if (next.known) for (const task of knownRef.current.splice(0)) task(next);
  }, []);

  useEffect(() => {
    const cur = liveApi?.preview;
    if (!cur) return;
    const unsub = cur.subscribe(() => {
      for (const listener of previewListenersRef.current) listener();
    });
    for (const listener of previewListenersRef.current) listener();
    return unsub;
  }, [liveApi?.preview]);

  const enqueue = useCallback((task: (api: LiveVoiceApi) => void, waitForAnswer = false) => {
    const cur = liveRef.current;
    if (cur && (!waitForAnswer || cur.known)) return task(cur);
    const queue = waitForAnswer ? knownRef : pendingRef;
    queue.current.push(task);
    setNeeded(true);
  }, []);

  const preview = useMemo<VoicePreviewLike>(
    () => ({
      subscribe: (fn) => {
        previewListenersRef.current.add(fn);
        return () => {
          previewListenersRef.current.delete(fn);
        };
      },
      getState: () => liveRef.current?.preview.getState() ?? IDLE_PREVIEW,
      fellBack: (agentId, voice) => liveRef.current?.preview.fellBack(agentId, voice) ?? null,
      isOn: (agentId, voice) => liveRef.current?.preview.isOn(agentId, voice) ?? false,
      toggle: (agentId, voice) => enqueue((api) => api.preview.toggle(agentId, voice)),
      stop: () => liveRef.current?.preview.stop(),
    }),
    [enqueue],
  );

  const value = useMemo<LiveVoiceApi>(
    () => ({
      available: liveApi?.available ?? false,
      known: liveApi?.known ?? false,
      room: liveApi?.room ?? null,
      roomChannel: liveApi?.roomChannel ?? null,
      agentCall: liveApi?.agentCall ?? null,
      startRoom: (channelId, agentIds, title, options) =>
        enqueue((api) => api.startRoom(channelId, agentIds, title, options)),
      callAgent: (agentId, channelId) => enqueue((api) => api.callAgent(agentId, channelId)),
      // Until the voice code loads and the server answers, "no key" is unknown, never assumed.
      callAgentOr: (agentId, channelId, needsKey) =>
        enqueue((api) => (api.available ? api.callAgent(agentId, channelId) : needsKey()), true),
      listen: (message) => enqueue((api) => api.listen(message)),
      preview,
    }),
    [liveApi, enqueue, preview],
  );

  return (
    <LiveVoiceContext.Provider value={value}>
      {children}
      {needed && (
        <Suspense fallback={null}>
          <Bridge onSync={handleSync} />
        </Suspense>
      )}
    </LiveVoiceContext.Provider>
  );
}
