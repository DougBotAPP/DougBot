import { fromBase64 } from "@dougbot/live";
import { Directory, File, Paths } from "expo-file-system";
import { perServer } from "@/lib/server";

/**
 * Changes made to a live file on this phone that the server hasn't stored yet (ADR 0196 §2), kept across the app being
 * closed: one file per live file and server, in the app's own documents (not the cache, which the system may clear),
 * as `lib/outbox.ts` keeps unsent messages. They go back into the file the next time it opens, and leave once the
 * server has them. Never throws: a phone that can't keep them still sends them while the app stays open.
 *
 * Updates are stored as raw binary bytes (`.bin`) asynchronously off the JS thread to avoid synchronous base64 + disk
 * write stalls while editing; legacy `.b64` files from older builds are still read seamlessly and cleaned up on write.
 */
export interface KeptChanges {
  read(fileId: string): Uint8Array | null;
  readAsync(fileId: string): Promise<Uint8Array | null>;
  /** Null forgets them (the server has them all). Writes asynchronously, coalescing rapid updates per file. */
  write(fileId: string, update: Uint8Array | null): void;
  /** Resolves once every queued async write for this server has settled. */
  flush(): Promise<void>;
}

const folder = () => new Directory(Paths.document, "live-files");

export const keptChangesFor = (server: string): KeptChanges => {
  const baseName = (fileId: string) => perServer(`unsent-${fileId}`, server);
  const binFile = (fileId: string) => new File(folder(), `${baseName(fileId)}.bin`);
  const legacyFile = (fileId: string) => new File(folder(), `${baseName(fileId)}.b64`);

  const latest = new Map<string, Uint8Array | null>();
  const pending = new Map<string, Promise<void>>();

  const drain = (fileId: string) => {
    if (pending.has(fileId)) return;
    const job = (async () => {
      while (latest.has(fileId)) {
        const update = latest.get(fileId) ?? null;
        latest.delete(fileId);
        try {
          const bin = binFile(fileId);
          const legacy = legacyFile(fileId);
          if (!update || update.byteLength === 0) {
            if (bin.exists) bin.delete();
            if (legacy.exists) legacy.delete();
            continue;
          }
          const dir = folder();
          if (!dir.exists) dir.create({ intermediates: true });
          await bin.write(update);
          if (legacy.exists) legacy.delete();
        } catch {
          // Not kept: they still go while the app stays open.
        }
      }
    })().finally(() => {
      if (pending.get(fileId) === job) pending.delete(fileId);
      if (latest.has(fileId)) drain(fileId);
    });
    pending.set(fileId, job);
  };

  return {
    read(fileId) {
      try {
        const bin = binFile(fileId);
        if (bin.exists) {
          const bytes = bin.bytesSync();
          return bytes.byteLength > 0 ? bytes : null;
        }
        const legacy = legacyFile(fileId);
        if (!legacy.exists) return null;
        const bytes = fromBase64(legacy.textSync().trim());
        return bytes.byteLength > 0 ? bytes : null;
      } catch {
        return null;
      }
    },
    async readAsync(fileId) {
      const inFlight = pending.get(fileId);
      if (inFlight) await inFlight;
      try {
        const bin = binFile(fileId);
        if (bin.exists) {
          const bytes = await bin.bytes();
          return bytes.byteLength > 0 ? bytes : null;
        }
        const legacy = legacyFile(fileId);
        if (!legacy.exists) return null;
        const raw = await legacy.text();
        const bytes = fromBase64(raw.trim());
        return bytes.byteLength > 0 ? bytes : null;
      } catch {
        return null;
      }
    },
    write(fileId, update) {
      latest.set(fileId, update && update.byteLength > 0 ? update : null);
      drain(fileId);
    },
    async flush() {
      while (pending.size > 0) await Promise.all([...pending.values()]);
    },
  };
};
