import { type PrintLine, type PrintMask, pixels, printMasks } from "@dougbot/client/lib/print-privacy";
import type { PrintScan } from "@dougbot/client/lib/use-print-review";

async function raster(file: File, max: number) {
  const bitmap = await createImageBitmap(file);
  try {
    const scale = Math.min(1, max / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const context = canvas.getContext("2d", { willReadFrequently: true });
    if (!context) throw new Error();
    context.fillStyle = "white";
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    return context;
  } finally {
    bitmap.close();
  }
}

const WORKER_IDLE_MS = 60_000;
let warmWorker: Worker | null = null;
let warmWorkerIdle: ReturnType<typeof setTimeout> | null = null;
let workerQueue: Promise<unknown> = Promise.resolve();

function disposeWarmWorker() {
  if (warmWorkerIdle !== null) {
    clearTimeout(warmWorkerIdle);
    warmWorkerIdle = null;
  }
  if (warmWorker) {
    warmWorker.onmessage = null;
    warmWorker.onerror = null;
    warmWorker.terminate();
    warmWorker = null;
  }
}

async function readLines(data: ImageData, signal: AbortSignal): Promise<PrintLine[] | null> {
  const run = async (): Promise<PrintLine[] | null> => {
    signal.throwIfAborted();
    if (warmWorkerIdle !== null) {
      clearTimeout(warmWorkerIdle);
      warmWorkerIdle = null;
    }
    let worker = warmWorker;
    if (!worker) {
      const { default: Reader } = await import("./print-worker?worker");
      signal.throwIfAborted();
      worker = new Reader();
      warmWorker = worker;
    }
    return new Promise<PrintLine[] | null>((resolve) => {
      let settled = false;
      function finish(lines: PrintLine[] | null, kill: boolean) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener("abort", cancel);
        if (kill) {
          if (warmWorker === worker) disposeWarmWorker();
          else worker?.terminate();
        } else if (worker) {
          worker.onmessage = null;
          worker.onerror = null;
          warmWorkerIdle = setTimeout(disposeWarmWorker, WORKER_IDLE_MS);
        }
        resolve(lines);
      }
      const cancel = () => finish(null, true);
      const timer = setTimeout(cancel, 20000);
      signal.addEventListener("abort", cancel, { once: true });
      worker.onmessage = (event) => finish(event.data, event.data === null);
      worker.onerror = cancel;
      worker.postMessage(data, [data.data.buffer]);
    });
  };
  const queued = workerQueue.then(run, run);
  workerQueue = queued.catch(() => {});
  return queued;
}

export async function scanPrint(file: File, signal: AbortSignal): Promise<PrintScan> {
  const context = await raster(file, 2304);
  const { width, height } = context.canvas;
  const imageData = context.getImageData(0, 0, width, height);
  context.canvas.width = 0;
  context.canvas.height = 0;
  const lines = await readLines(imageData, signal).catch(() => null);
  return { aspect: width / height, masks: printMasks(lines ?? [], width / height), unavailable: !lines };
}

export function gaussian(data: Uint8ClampedArray, width: number, height: number, sigma: number) {
  const blurred = new Float32Array(data.length);
  const radius = Math.ceil(sigma * 3);
  const weights = new Float32Array(radius + 1);
  const invTwoSigmaSq = 1 / (2 * sigma * sigma);
  for (let d = 0; d <= radius; d++) weights[d] = Math.exp(-(d * d) * invTwoSigmaSq);

  // Horizontal pass: row-major scanline order so inner reads and writes stay L1-contiguous.
  for (let row = 0; row < height; row++) {
    const rowBase = row * width;
    for (let x = 0; x < width; x++) {
      const start = x > radius ? x - radius : 0;
      const end = x + radius < width ? x + radius : width - 1;
      let red = 0;
      let green = 0;
      let blue = 0;
      let total = 0;
      for (let sample = start; sample <= end; sample++) {
        const idx = (rowBase + sample) * 4;
        const w = weights[sample >= x ? sample - x : x - sample]!;
        red += data[idx]! * w;
        green += data[idx + 1]! * w;
        blue += data[idx + 2]! * w;
        total += w;
      }
      const target = (rowBase + x) * 4;
      blurred[target] = red / total;
      blurred[target + 1] = green / total;
      blurred[target + 2] = blue / total;
    }
  }

  // Vertical pass: accumulate one output scanline at a time across contiguous input rows.
  const rowStride = width * 4;
  const acc = new Float64Array(width * 3);
  for (let y = 0; y < height; y++) {
    const start = y > radius ? y - radius : 0;
    const end = y + radius < height ? y + radius : height - 1;
    acc.fill(0);
    let total = 0;
    for (let sample = start; sample <= end; sample++) {
      const w = weights[sample >= y ? sample - y : y - sample]!;
      total += w;
      const srcRow = sample * rowStride;
      for (let x = 0, a = 0, s = srcRow; x < width; x++, a += 3, s += 4) {
        acc[a] = acc[a]! + blurred[s]! * w;
        acc[a + 1] = acc[a + 1]! + blurred[s + 1]! * w;
        acc[a + 2] = acc[a + 2]! + blurred[s + 2]! * w;
      }
    }
    const dstRow = y * rowStride;
    for (let x = 0, a = 0, d = dstRow; x < width; x++, a += 3, d += 4) {
      data[d] = acc[a]! / total;
      data[d + 1] = acc[a + 1]! / total;
      data[d + 2] = acc[a + 2]! / total;
    }
  }
}

export async function blurPrint(file: File, areas: PrintMask[]) {
  const context = await raster(file, 4096);
  const { width, height } = context.canvas;
  try {
    for (const area of areas) {
      const { left, top, wide, tall, sigma } = pixels(area, width, height);
      const patch = document.createElement("canvas");
      const scale = Math.min(1, 8 / sigma);
      patch.width = Math.ceil(wide * scale);
      patch.height = Math.ceil(tall * scale);
      try {
        const paint = patch.getContext("2d", { willReadFrequently: true });
        if (!paint) throw new Error();
        paint.drawImage(context.canvas, left, top, wide, tall, 0, 0, patch.width, patch.height);
        const image = paint.getImageData(0, 0, patch.width, patch.height);
        gaussian(image.data, patch.width, patch.height, sigma * scale);
        paint.putImageData(image, 0, 0);
        context.drawImage(patch, left, top, wide, tall);
      } finally {
        patch.width = 0;
        patch.height = 0;
      }
    }
    const blob = await new Promise<Blob>((resolve, reject) =>
      context.canvas.toBlob((data) => (data ? resolve(data) : reject(new Error())), "image/png"),
    );
    return new File([blob], "print.png", { type: "image/png" });
  } finally {
    context.canvas.width = 0;
    context.canvas.height = 0;
  }
}
