import { useEffect, useRef, useState } from "react";

/** What the browser records the screen in, the first it can: WebM everywhere but Safari, which writes MP4. */
function recordingType(): { mime: string; ext: string } {
  const choices = [
    { mime: "video/webm;codecs=vp9", ext: "webm" },
    { mime: "video/webm", ext: "webm" },
    { mime: "video/mp4", ext: "mp4" },
  ];
  return choices.find((c) => MediaRecorder.isTypeSupported(c.mime)) ?? { mime: "", ext: "webm" };
}

/** This browser can record the screen (a phone's can't). */
export const canShareScreen = () =>
  typeof navigator !== "undefined" && typeof navigator.mediaDevices?.getDisplayMedia === "function";

export const canRecordScreen = () => canShareScreen() && typeof MediaRecorder !== "undefined";

/** Seconds as "1:05". */
export const clock = (seconds: number) => `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;

/**
 * Records the screen until the person stops it here or in the browser's own bar, then hands the video over as a file.
 */
export function useScreenRecorder(onDone: (file: File) => void) {
  const [seconds, setSeconds] = useState<number | null>(null);
  const [failed, setFailed] = useState(false);
  const recorder = useRef<MediaRecorder | null>(null);
  const done = useRef(onDone);
  useEffect(() => {
    done.current = onDone;
  }, [onDone]);

  const recording = seconds !== null;
  useEffect(() => {
    if (!recording) return;
    const tick = window.setInterval(() => setSeconds((s) => (s === null ? s : s + 1)), 1000);
    return () => window.clearInterval(tick);
  }, [recording]);

  // Leaving the page stops a recording in progress, and the browser's sharing with it.
  useEffect(() => () => recorder.current?.stop(), []);

  const start = async () => {
    setFailed(false);
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
    } catch (error) {
      // Cancelled in the browser's picker: nothing to say.
      if (!(error instanceof DOMException && error.name === "NotAllowedError")) setFailed(true);
      return;
    }
    const type = recordingType();
    const chunks: Blob[] = [];
    const rec = new MediaRecorder(stream, type.mime ? { mimeType: type.mime } : undefined);
    rec.ondataavailable = (e) => {
      if (e.data.size > 0) chunks.push(e.data);
    };
    rec.onstop = () => {
      for (const track of stream.getTracks()) track.stop();
      recorder.current = null;
      setSeconds(null);
      const blob = new Blob(chunks, { type: rec.mimeType || "video/webm" });
      if (blob.size > 0) {
        const stamp = new Date().toISOString().slice(0, 19).replace(/[T:]/g, "-");
        done.current(new File([blob], `screen-${stamp}.${type.ext}`, { type: blob.type }));
      }
    };
    // The browser's own "Stop sharing" ends it too.
    stream.getVideoTracks()[0]?.addEventListener("ended", () => {
      if (rec.state !== "inactive") rec.stop();
    });
    recorder.current = rec;
    rec.start(1000);
    setSeconds(0);
  };

  const stop = () => {
    if (recorder.current && recorder.current.state !== "inactive") recorder.current.stop();
  };

  return { recording, seconds: seconds ?? 0, failed, start, stop };
}
