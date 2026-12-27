import type { AudioPlayer, AudioSource, createAudioPlayer } from "expo-audio";
import { LOAD_WAIT_MS, loadOutcome } from "./playback-rules";

/**
 * One voice plays at a time, in the whole app: a single player that rows take turns on, so a list scrolling past
 * never holds one per message. Position goes to the row's `onProgress` directly from native `playbackStatusUpdate`
 * events, outside React and with zero JS polling timers.
 */
export interface PlayRequest {
  id: string;
  source: AudioSource;
  durationMs: number;
  from: number;
  speed: number;
  onProgress: (fraction: number) => void;
  onEnd: () => void;
  /** It didn't load or play: playback stopped, and the row says so. */
  onError: () => void;
  /** What the lock screen shows while it plays (iOS): who sent it. */
  title?: string;
}

export interface PlaybackBackend {
  createAudioPlayer: typeof createAudioPlayer;
  configureAudioMode: () => Promise<void>;
  onIos?: boolean;
}

type LoadResult = "loaded" | "failed" | "overtaken";

const fractionOf = (currentTime: number, duration: number, durationMs: number) => {
  const total = duration > 0 ? duration : durationMs / 1000;
  return total > 0 ? Math.min(1, Math.max(0, currentTime / total)) : 0;
};

/** Pure event-driven playback controller (isolated from native imports so unit tests need no module mocks). */
export function createPlaybackController(backend: PlaybackBackend) {
  const onIos = backend.onIos ?? process.env.EXPO_OS === "ios";
  let player: AudioPlayer | null = null;
  let now: PlayRequest | null = null;
  let loadWaiter: { mine: number; settle: (result: LoadResult) => void } | null = null;
  let turn = 0;
  let failedTurn = -1;
  const listeners = new Set<() => void>();
  const say = () => {
    for (const listener of listeners) listener();
  };

  const subscribePlayback = (listener: () => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };
  const playingId = () => now?.id ?? null;

  function stopPlayback() {
    turn++;
    if (loadWaiter) {
      const waiter = loadWaiter;
      loadWaiter = null;
      waiter.settle("overtaken");
    }
    player?.pause();
    if (onIos) {
      try {
        player?.setActiveForLockScreen(false);
      } catch {}
    }
    if (!now) return;
    now = null;
    say();
  }

  function makePlayer() {
    const p = backend.createAudioPlayer(null, { updateInterval: 100 });
    p.addListener("playbackStatusUpdate", (status) => {
      if (status.error) {
        failedTurn = turn;
        if (loadWaiter && loadWaiter.mine === turn) {
          const waiter = loadWaiter;
          loadWaiter = null;
          waiter.settle("failed");
        }
        if (!now) return;
        const { onError } = now;
        stopPlayback();
        onError();
        return;
      }
      if (status.isLoaded && loadWaiter && loadWaiter.mine === turn) {
        const waiter = loadWaiter;
        loadWaiter = null;
        waiter.settle("loaded");
      }
      if (!now) return;
      const at = fractionOf(status.currentTime, status.duration, now.durationMs);
      if (status.didJustFinish || at >= 0.998) {
        const { onEnd } = now;
        stopPlayback();
        onEnd();
        return;
      }
      now.onProgress(at);
    });
    return p;
  }

  function loaded(p: AudioPlayer, mine: number): Promise<LoadResult> {
    const immediate = loadOutcome({
      loaded: p.isLoaded,
      error: failedTurn === mine,
      overtaken: mine !== turn,
      waitedMs: 0,
    });
    if (immediate !== "waiting") return Promise.resolve(immediate);

    return new Promise<LoadResult>((resolve) => {
      let settled = false;
      const done = (result: LoadResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        if (loadWaiter?.mine === mine) loadWaiter = null;
        resolve(result);
      };
      const timeout = setTimeout(() => {
        const outcome = loadOutcome({
          loaded: p.isLoaded,
          error: failedTurn === mine,
          overtaken: mine !== turn,
          waitedMs: LOAD_WAIT_MS,
        });
        done(outcome === "waiting" ? "failed" : outcome);
      }, LOAD_WAIT_MS);
      loadWaiter = { mine, settle: done };
    });
  }

  async function startPlayback(request: PlayRequest) {
    stopPlayback();
    const mine = turn;
    await backend.configureAudioMode();
    if (mine !== turn) return;
    const p = player ?? makePlayer();
    player = p;
    p.replace(request.source);
    p.setPlaybackRate(request.speed);
    const state = await loaded(p, mine);
    if (state === "overtaken") return;
    if (state === "failed") {
      request.onError();
      return;
    }
    const total = p.duration > 0 ? p.duration : request.durationMs / 1000;
    if (request.from > 0 && total > 0) await p.seekTo(request.from * total);
    if (mine !== turn) return;
    now = request;
    say();
    p.play();
    if (onIos && request.title) {
      try {
        p.setActiveForLockScreen(true, { title: request.title });
      } catch {}
    }
  }

  function seekPlayback(id: string, at: number) {
    if (now?.id !== id || !player) return;
    const total = player.duration > 0 ? player.duration : now.durationMs / 1000;
    void player.seekTo(at * total);
  }

  function setPlaybackSpeed(id: string, speed: number) {
    if (now?.id === id) player?.setPlaybackRate(speed);
  }

  return { subscribePlayback, playingId, startPlayback, stopPlayback, seekPlayback, setPlaybackSpeed };
}
