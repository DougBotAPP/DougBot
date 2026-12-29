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

type PrintWorkerLike = Pick<Worker, "postMessage" | "terminate" | "onmessage" | "onerror">;
type PrintWorkerFactory = () => Promise<PrintWorkerLike>;

const PRINT_WORKER_IDLE_MS = 60_000;
const PRINT_SCAN_TIMEOUT_MS = 20_000;

const defaultWorkerFactory: PrintWorkerFactory = async () => {
  const { default: Reader } = await import("./print-worker?worker");
  return new Reader();
};

let workerFactory: PrintWorkerFactory = defaultWorkerFactory;
let workerIdleMs = PRINT_WORKER_IDLE_MS;
let pooledWorker: PrintWorkerLike | null = null;
let idleTimer: ReturnType<typeof setTimeout> | undefined;
let workerQueue: Promise<void> = Promise.resolve();

function clearIdleTimer() {
  if (idleTimer !== undefined) {
    clearTimeout(idleTimer);
    idleTimer = undefined;
  }
}

function disposePooledWorker() {
  clearIdleTimer();
  const worker = pooledWorker;
  pooledWorker = null;
  if (worker) {
    worker.onmessage = null;
    worker.onerror = null;
    worker.terminate();
  }
}

function scheduleIdleDispose() {
  clearIdleTimer();
  idleTimer = setTimeout(() => {
    idleTimer = undefined;
    disposePooledWorker();
  }, workerIdleMs);
  (idleTimer as unknown as { unref?: () => void }).unref?.();
}

/** Tests: swap the OCR worker factory and idle TTL (`null` restores the real Tesseract worker and 60 s TTL). */
export function setPrintWorkerFactory(factory: PrintWorkerFactory | null, idleMs = PRINT_WORKER_IDLE_MS) {
  disposePooledWorker();
  workerFactory = factory ?? defaultWorkerFactory;
  workerIdleMs = idleMs;
}

async function readLines(data: ImageData, signal: AbortSignal): Promise<PrintLine[] | null> {
  if (signal.aborted) return null;
  let release = () => {};
  const prev = workerQueue;
  workerQueue = new Promise<void>((resolve) => {
    release = resolve;
  });
  await prev;
  try {
    if (signal.aborted) return null;
    clearIdleTimer();
    const worker = pooledWorker ?? (await workerFactory());
    if (signal.aborted) {
      if (!pooledWorker) worker.terminate();
      else scheduleIdleDispose();
      return null;
    }
    pooledWorker = worker;
    return await new Promise<PrintLine[] | null>((resolve) => {
      let settled = false;
      function finish(lines: PrintLine[] | null, poison: boolean) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbortOrError);
        worker.onmessage = null;
        worker.onerror = null;
        if (poison) {
          disposePooledWorker();
        } else {
          scheduleIdleDispose();
        }
        resolve(lines);
      }
      const onAbortOrError = () => finish(null, true);
      const timer = setTimeout(onAbortOrError, PRINT_SCAN_TIMEOUT_MS);
      signal.addEventListener("abort", onAbortOrError, { once: true });
      worker.onmessage = (event: MessageEvent) => finish(event.data as PrintLine[] | null, false);
      worker.onerror = onAbortOrError;
      worker.postMessage(data, [data.data.buffer]);
    });
  } finally {
    release();
  }
}

export async function scanPrint(file: File, signal: AbortSignal): Promise<PrintScan> {
  const context = await raster(file, 2304);
  const { width, height } = context.canvas;
  const lines = await readLines(context.getImageData(0, 0, width, height), signal).catch(() => null);
  return { aspect: width / height, masks: printMasks(lines ?? [], width / height), unavailable: !lines };
}

export function gaussian(data: Uint8ClampedArray, width: number, height: number, sigma: number) {
  const blurred = new Float32Array(data.length);
  const radius = Math.ceil(sigma * 3);
  const weights = Array.from({ length: radius + 1 }, (_, distance) => Math.exp(-(distance ** 2) / (2 * sigma ** 2)));
  function pass(
    input: Float32Array | Uint8ClampedArray,
    output: Float32Array | Uint8ClampedArray,
    span: number,
    stride: number,
    rows: number,
    step: number,
  ) {
    for (let offset = 0; offset < span; offset++) {
      const start = Math.max(0, offset - radius);
      const end = Math.min(span - 1, offset + radius);
      for (let row = 0; row < rows; row++) {
        let red = 0,
          green = 0,
          blue = 0,
          total = 0;
        for (let sample = start; sample <= end; sample++) {
          const index = (row * step + sample * stride) * 4;
          const weight = weights[Math.abs(sample - offset)] ?? 0;
          red += (input[index] ?? 0) * weight;
          green += (input[index + 1] ?? 0) * weight;
          blue += (input[index + 2] ?? 0) * weight;
          total += weight;
        }
        const target = (row * step + offset * stride) * 4;
        output[target] = red / total;
        output[target + 1] = green / total;
        output[target + 2] = blue / total;
      }
    }
  }
  pass(data, blurred, width, 1, height, width);
  pass(blurred, data, height, width, width, 1);
}

export async function blurPrint(file: File, areas: PrintMask[]) {
  const context = await raster(file, 4096);
  const { width, height } = context.canvas;
  for (const area of areas) {
    const { left, top, wide, tall, sigma } = pixels(area, width, height);
    const patch = document.createElement("canvas");
    const scale = Math.min(1, 8 / sigma);
    patch.width = Math.ceil(wide * scale);
    patch.height = Math.ceil(tall * scale);
    const paint = patch.getContext("2d");
    if (!paint) throw new Error();
    paint.drawImage(context.canvas, left, top, wide, tall, 0, 0, patch.width, patch.height);
    const image = paint.getImageData(0, 0, patch.width, patch.height);
    gaussian(image.data, patch.width, patch.height, sigma * scale);
    paint.putImageData(image, 0, 0);
    context.drawImage(patch, left, top, wide, tall);
  }
  const blob = await new Promise<Blob>((resolve, reject) =>
    context.canvas.toBlob((data) => (data ? resolve(data) : reject(new Error())), "image/png"),
  );
  return new File([blob], "print.png", { type: "image/png" });
}
