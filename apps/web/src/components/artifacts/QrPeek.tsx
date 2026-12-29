import { Button } from "@dougbot/ui";
import { lazy, Suspense, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { whenQuiet } from "@/lib/after-boot";

/*
 * A QR code in a picture someone sent (docs/adr/doug-0195-delivery-kit.md): found on this device by the browser's own
 * reader or a local decoder, never sent anywhere; shown first as what it holds (`readQr`), with what calls for care;
 * opened only after a second, explicit press.
 */

const LazyQrPeekDialogBody = lazy(() => import("./QrPeekDialog").then((m) => ({ default: m.QrPeekDialogBody })));

/** Maximum edge when rasterizing for fallback QR decoding (2.8× fewer RGBA pixels than 1600px). */
const QR_MAX_EDGE = 960;
const WORKER_IDLE_MS = 30_000;

interface Detector {
  detect(image: ImageBitmapSource): Promise<{ rawValue: string }[]>;
}
type DetectorClass = new (options: { formats: string[] }) => Detector;

const detectorClass = (): DetectorClass | null =>
  typeof window !== "undefined" && "BarcodeDetector" in window
    ? ((window as unknown as { BarcodeDetector: DetectorClass }).BarcodeDetector ?? null)
    : null;

interface PendingDecode {
  resolve: (value: string | null) => void;
  reject: (err: unknown) => void;
}

let worker: Worker | null = null;
let workerFailed = false;
let workerIdle: ReturnType<typeof setTimeout> | undefined;
let nextDecodeId = 1;
const pendingDecodes = new Map<number, PendingDecode>();

function scheduleWorkerStop() {
  clearTimeout(workerIdle);
  if (!worker || pendingDecodes.size > 0) return;
  workerIdle = setTimeout(() => {
    if (pendingDecodes.size === 0 && worker) {
      worker.terminate();
      worker = null;
    }
  }, WORKER_IDLE_MS);
}

function decodeInWorker(buffer: ArrayBuffer, width: number, height: number): Promise<string | null> {
  if (workerFailed || typeof Worker !== "function") return Promise.reject(new Error("worker unavailable"));
  return new Promise((resolve, reject) => {
    try {
      if (!worker) {
        worker = new Worker(new URL("./qr-worker.ts", import.meta.url), { type: "module" });
        worker.onmessage = (event: MessageEvent<{ id: number; result: string | null }>) => {
          const entry = pendingDecodes.get(event.data.id);
          if (!entry) return;
          pendingDecodes.delete(event.data.id);
          entry.resolve(event.data.result);
          scheduleWorkerStop();
        };
        worker.onerror = () => {
          workerFailed = true;
          const failed = worker;
          worker = null;
          failed?.terminate();
          clearTimeout(workerIdle);
          for (const entry of pendingDecodes.values()) entry.reject(new Error("worker failed"));
          pendingDecodes.clear();
        };
      }
      clearTimeout(workerIdle);
      const id = nextDecodeId++;
      pendingDecodes.set(id, { resolve, reject });
      worker.postMessage({ id, data: buffer, width, height }, [buffer]);
    } catch (err) {
      workerFailed = true;
      reject(err);
    }
  });
}

async function decodeOnMainThread(data: Uint8ClampedArray, width: number, height: number): Promise<string | null> {
  const { default: decode } = await import("jsqr");
  return decode(data, width, height)?.data ?? null;
}

async function decodeQrBuffer(
  data: Uint8ClampedArray,
  width: number,
  height: number,
  transferOwned: boolean,
): Promise<string | null> {
  if (!workerFailed && typeof Worker === "function") {
    try {
      const buffer =
        transferOwned && data.byteOffset === 0 && data.byteLength === data.buffer.byteLength
          ? (data.buffer as ArrayBuffer)
          : data.slice().buffer;
      return await decodeInWorker(buffer, width, height);
    } catch {
      // Fall back to main-thread decoder when workers are unavailable or blocked.
    }
  }
  return decodeOnMainThread(data, width, height);
}

export async function decodeQrPixels(data: Uint8ClampedArray, width: number, height: number) {
  return decodeQrBuffer(data, width, height, false);
}

/** The first QR code in a picture's bytes, or null; read only on this device. */
export async function findQr(blob: Blob): Promise<string | null> {
  const Reader = detectorClass();
  const bitmap = await createImageBitmap(blob);
  try {
    if (Reader) {
      try {
        const found = await new Reader({ formats: ["qr_code"] }).detect(bitmap);
        return found.find((f) => f.rawValue)?.rawValue ?? null;
      } catch {
        // Some browsers expose the API without the QR format.
      }
    }
    const scale = Math.min(1, QR_MAX_EDGE / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) return null;
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const { data, width, height } = ctx.getImageData(0, 0, canvas.width, canvas.height);
    canvas.width = 0;
    canvas.height = 0;
    return decodeQrBuffer(data, width, height, true);
  } finally {
    bitmap.close();
  }
}

/**
 * The picture's QR code, looked for once the lightbox settles: a "QR code" button only when one is there, which opens
 * its preview. `load` gives the picture's bytes (the version shown).
 */
export function QrPeekButton({ load, compact = false }: { load: () => Promise<Blob>; compact?: boolean }) {
  const { t } = useTranslation();
  const [text, setText] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    let live = true;
    setText(null);
    const cancel = whenQuiet(() => {
      if (!live) return;
      load()
        .then(findQr)
        .then((found) => live && setText(found))
        .catch(() => live && setText(null));
    });
    return () => {
      live = false;
      cancel();
    };
  }, [load]);
  if (!text) return null;
  return (
    <>
      <Button
        size="sm"
        variant="ghost"
        icon="corners"
        iconOnly={compact}
        aria-label={t("deliveryKit.qr.look")}
        title={t("deliveryKit.qr.look")}
        onClick={() => setOpen(true)}
      >
        {compact ? null : <span className="artifact-action__label">{t("deliveryKit.qr.found")}</span>}
      </Button>
      {open && <QrPeekDialog text={text} open={open} onClose={() => setOpen(false)} />}
    </>
  );
}

/** What a code holds, before anything opens. */
export function QrPeekDialog({ text, open, onClose }: { text: string; open: boolean; onClose: () => void }) {
  if (!open) return null;
  return (
    <Suspense fallback={null}>
      <LazyQrPeekDialogBody text={text} open={open} onClose={onClose} />
    </Suspense>
  );
}
