import { useEffect, useRef, useState } from "react";

/** One transport in absolute milliseconds. The longer cut keeps time while the other holds its last frame. */
export function usePairedVideo() {
  const players = useRef<[HTMLVideoElement | null, HTMLVideoElement | null]>([null, null]);
  const [lengths, setLengths] = useState<[number, number]>([0, 0]);
  const [playing, setPlaying] = useState(false);
  const [failed, setFailed] = useState(false);
  const [now, setNow] = useState(0);
  const [sound, setSound] = useState(1);
  const duration = Math.max(...lengths);
  const ready = lengths.every((n) => n > 0);

  function metadata(side: number, element: HTMLVideoElement) {
    if (!Number.isFinite(element.duration) || !element.duration) return setFailed(true);
    setLengths(([a, b]) =>
      side === 0 ? [Math.round(element.duration * 1000), b] : [a, Math.round(element.duration * 1000)],
    );
    element.currentTime = Math.min(element.duration, now / 1000);
  }
  function pause() {
    for (const player of players.current) if (player && !player.paused) player.pause();
    setPlaying(false);
  }
  function seek(ms: number) {
    pause();
    const at = Math.max(0, ready ? Math.min(ms, duration) : ms);
    for (const player of players.current)
      if (player && Number.isFinite(player.duration)) player.currentTime = Math.min(player.duration, at / 1000);
    setNow(at);
  }
  async function toggle() {
    if (playing) return pause();
    const [before, after] = players.current;
    if (!ready || !before || !after) return;
    if (now >= duration) seek(0);
    setPlaying(true);
    try {
      await Promise.all([before, after].map((v) => (v.currentTime < v.duration ? v.play() : undefined)));
    } catch (e) {
      if ((e as Error).name === "AbortError") return;
      pause();
      setFailed(true);
    }
  }

  useEffect(() => {
    const [before, after] = players.current;
    if (!before || !after || !playing || !ready) return;
    const longerBefore = before.duration >= after.duration;
    const leader = longerBefore ? before : after;
    const follower = longerBefore ? after : before;
    let frame = 0;
    let displayed = -1;
    function tick() {
      const ms = Math.round(leader.currentTime * 1000);
      // Correct drift every frame, redraw the clock only when its visible tenths change.
      if (displayed !== Math.floor(ms / 100) || leader.ended || leader.paused) {
        setNow(ms);
        displayed = Math.floor(ms / 100);
      }
      if (leader.ended || leader.paused) {
        follower.pause();
        setPlaying(false);
        return;
      }
      const target = Math.min(leader.currentTime, follower.duration);
      if (!follower.seeking && Math.abs(follower.currentTime - target) > 0.075) follower.currentTime = target;
      frame = requestAnimationFrame(tick);
    }
    frame = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(frame);
      if (!leader.paused) leader.pause();
      if (!follower.paused) follower.pause();
    };
  }, [playing, ready]);
  return {
    players,
    playing,
    toggle,
    metadata,
    ready,
    now,
    duration,
    lengths,
    sound,
    setSound,
    seek,
    pause,
    failed,
    setFailed,
  };
}
