import { type RefObject, useEffect } from "react";

/** One muted decoder for the visible strip, independent of the playhead. Seek serially and discard stale work. */
export function useStoryFrames(root: RefObject<HTMLElement | null>, sources: string) {
  useEffect(() => {
    const rail = root.current;
    if (!rail || typeof IntersectionObserver === "undefined") return;
    const pending = new Set<HTMLCanvasElement>();
    const video = document.createElement("video");
    video.muted = true;
    video.playsInline = true;
    video.preload = "metadata";
    let current: HTMLCanvasElement | undefined;
    let url = "";
    let timer: number;
    const next = () => {
      if (current) return;
      current = pending.values().next().value;
      if (!current) return;
      pending.delete(current);
      const source = current.dataset.src;
      timer = window.setTimeout(() => {
        // Abort the outstanding seek before recycling this decoder for the next tile.
        url = "";
        video.removeAttribute("src");
        video.load();
        finish();
      }, 8000);
      if (!source) return finish();
      if (source !== url || video.error) {
        url = source;
        video.src = source;
      } else seek();
    };
    function finish() {
      window.clearTimeout(timer);
      current = undefined;
      next();
    }
    function target() {
      return Math.max(0, Math.min(video.duration - 0.01, Number(current?.dataset.time) / 1000));
    }
    function seek() {
      if (!current || !Number.isFinite(video.duration)) return finish();
      video.currentTime = target();
    }
    video.onloadedmetadata = seek;
    video.onerror = finish;
    video.onseeked = () => {
      if (!current || video.seeking || Math.abs(video.currentTime - target()) > 0.01) return;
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
    if (sources)
      for (const canvas of rail.querySelectorAll<HTMLCanvasElement>("canvas[data-src]")) observer.observe(canvas);
    return () => {
      observer.disconnect();
      window.clearTimeout(timer);
      pending.clear();
      current = undefined;
      video.onloadedmetadata = video.onseeked = video.onerror = null;
      if (url) {
        video.removeAttribute("src");
        video.load();
      }
    };
  }, [root, sources]);
}
