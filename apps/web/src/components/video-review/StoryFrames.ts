import { type RefObject, useEffect, useRef } from "react";

/** Prefer a queued tile matching the decoder's loaded source to avoid repeated metadata teardown on multi-source cuts. */
export function pickNextCanvas(pending: Set<HTMLCanvasElement>, currentUrl: string): HTMLCanvasElement | undefined {
  if (currentUrl) {
    for (const canvas of pending) {
      if (canvas.dataset.src === currentUrl) return canvas;
    }
  }
  return pending.values().next().value;
}

/** One muted decoder for the visible strip, independent of the playhead. Seek serially and discard stale work. */
export function useStoryFrames(root: RefObject<HTMLElement | null>, sources: string) {
  const decoder = useRef<{ video: HTMLVideoElement; url: string } | null>(null);

  useEffect(
    () => () => {
      const active = decoder.current;
      if (!active) return;
      decoder.current = null;
      active.video.onloadedmetadata = active.video.onseeked = active.video.onerror = null;
      if (active.url) {
        active.video.removeAttribute("src");
        active.video.load();
      }
    },
    [],
  );

  useEffect(() => {
    const rail = root.current;
    if (!rail || !sources || typeof IntersectionObserver === "undefined") return;
    const pending = new Set<HTMLCanvasElement>();
    let state = decoder.current;
    if (!state) {
      const video = document.createElement("video");
      video.muted = true;
      video.playsInline = true;
      video.preload = "metadata";
      state = { video, url: "" };
      decoder.current = state;
    }
    const { video } = state;
    const activeState = state;
    let current: HTMLCanvasElement | undefined;
    let timer: number;
    const next = () => {
      if (current) return;
      current = pickNextCanvas(pending, video.error ? "" : activeState.url);
      if (!current) return;
      pending.delete(current);
      const source = current.dataset.src;
      timer = window.setTimeout(() => {
        // Abort the outstanding seek before recycling this decoder for the next tile.
        activeState.url = "";
        video.removeAttribute("src");
        video.load();
        finish();
      }, 8000);
      if (!source) return finish();
      if (source !== activeState.url || video.error) {
        activeState.url = source;
        video.src = source;
      } else if (video.readyState >= 1 && Number.isFinite(video.duration)) {
        seek();
      }
    };
    function finish() {
      window.clearTimeout(timer);
      current = undefined;
      next();
    }
    function target() {
      return Math.max(0, Math.min(video.duration - 0.01, Number(current?.dataset.time) / 1000));
    }
    function draw() {
      if (!current) return;
      const ctx = current.getContext("2d");
      if (ctx && video.videoWidth && video.videoHeight) {
        const scale = Math.max(current.width / video.videoWidth, current.height / video.videoHeight);
        const w = video.videoWidth * scale,
          h = video.videoHeight * scale;
        ctx.drawImage(video, (current.width - w) / 2, (current.height - h) / 2, w, h);
        current.dataset.ready = "true";
        observer.unobserve(current);
      }
      finish();
    }
    function seek() {
      if (!current || !Number.isFinite(video.duration)) return finish();
      const to = target();
      if (
        video.readyState >= 2 &&
        !video.seeking &&
        video.videoWidth &&
        video.videoHeight &&
        Math.abs(video.currentTime - to) <= 0.01
      ) {
        draw();
        return;
      }
      video.currentTime = to;
    }
    video.onloadedmetadata = seek;
    video.onerror = () => {
      activeState.url = "";
      finish();
    };
    video.onseeked = () => {
      if (!current || video.seeking || Math.abs(video.currentTime - target()) > 0.01) return;
      draw();
    };
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const canvas = entry.target as HTMLCanvasElement;
          if (!entry.isIntersecting) pending.delete(canvas);
          else if (canvas !== current && !canvas.dataset.ready) pending.add(canvas);
        }
        next();
      },
      { root: rail, rootMargin: "0px 120px" },
    );
    // The effect follows the ordered source/time list, independent of playback, approvals and notes.
    for (const canvas of rail.querySelectorAll<HTMLCanvasElement>("canvas[data-src]")) observer.observe(canvas);
    return () => {
      observer.disconnect();
      window.clearTimeout(timer);
      pending.clear();
      current = undefined;
      video.onloadedmetadata = video.onseeked = video.onerror = null;
    };
  }, [root, sources]);
}
