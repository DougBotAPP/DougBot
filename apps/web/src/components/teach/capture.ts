import { TEACH_FRAMES } from "@dougbot/client/lib/files";

/** Redraw local pictures too, so filenames, metadata and original bytes never travel. */
function still(source: CanvasImageSource, width: number, height: number, scratch?: HTMLCanvasElement) {
  const scale = Math.min(1, TEACH_FRAMES.edge / Math.max(width, height));
  const canvas = scratch ?? document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  const ctx = canvas.getContext("2d");
  if (!ctx || !width || !height) throw new Error("Missing frame");
  ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
  for (const quality of [0.8, 0.55, 0.35]) {
    const url = canvas.toDataURL("image/jpeg", quality);
    const prefix = "data:image/jpeg;base64,";
    if (url.startsWith(prefix) && url.length - prefix.length <= TEACH_FRAMES.base64Chars)
      return url.slice(prefix.length);
  }
  throw new Error("Image too large");
}

/** Browsers without display capture can use a sequence of screenshots picked by hand. */
export async function readScreenshots(files: File[], signal: AbortSignal) {
  if (!files.length || files.length > TEACH_FRAMES.count) throw new Error("Invalid number of screenshots");
  const frames: string[] = [];
  const scratch = document.createElement("canvas");
  try {
    for (const file of files) {
      signal.throwIfAborted();
      if (!["image/jpeg", "image/png", "image/webp"].includes(file.type) || file.size > 16 * 1024 * 1024)
        throw new Error("Invalid screenshot");
      const picture = await createImageBitmap(file);
      try {
        signal.throwIfAborted();
        frames.push(still(picture, picture.width, picture.height, scratch));
      } finally {
        picture.close();
      }
    }
  } finally {
    scratch.width = 0;
    scratch.height = 0;
  }
  return frames;
}

type Callbacks = {
  onFrame: (frame: string, count: number) => void;
  onStop: (frames: string[]) => void;
  onError: () => void;
};

/** The stop handle exists before the browser's picker returns, including when a dialog has already closed. */
export function captureLesson(signal: AbortSignal, callbacks: Callbacks) {
  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  let stream: MediaStream | undefined;
  let scratch: HTMLCanvasElement | undefined = document.createElement("canvas");
  let tick: number | undefined;
  let deadline: number | undefined;
  let ended = false;
  const frames: string[] = [];

  const release = () => {
    ended = true;
    signal.removeEventListener("abort", release);
    window.clearInterval(tick);
    window.clearTimeout(deadline);
    for (const track of stream?.getTracks() ?? []) track.stop();
    video.srcObject = null;
    if (scratch) {
      scratch.width = 0;
      scratch.height = 0;
      scratch = undefined;
    }
  };
  const finish = () => {
    if (ended) return;
    release();
    if (frames.length) callbacks.onStop(frames);
    else callbacks.onError();
  };
  const sample = () => {
    if (ended || video.readyState < 2) return;
    try {
      const frame = still(video, video.videoWidth, video.videoHeight, scratch);
      if (frame === frames.at(-1)) return;
      frames.push(frame);
      callbacks.onFrame(frame, frames.length);
      if (frames.length >= TEACH_FRAMES.count) finish();
    } catch {
      finish();
    }
  };

  const start = async () => {
    try {
      stream = await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: { max: 2 } },
        audio: false,
        selfBrowserSurface: "exclude",
      } as DisplayMediaStreamOptions);
      if (ended || signal.aborted) return release();
      const track = stream.getVideoTracks()[0];
      if (!track || track.readyState === "ended") return finish();
      track.addEventListener("ended", finish, { once: true });
      deadline = window.setTimeout(finish, 60_000);
      video.srcObject = stream;
      await video.play();
      if (ended) return;
      tick = window.setInterval(sample, 2000);
      sample();
    } catch {
      finish();
    }
  };
  signal.addEventListener("abort", release, { once: true });
  if (!signal.aborted) void start();
  return () => {
    sample();
    finish();
  };
}
