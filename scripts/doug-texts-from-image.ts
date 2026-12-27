/**
 * Takes the Doug team's sealed texts out of the published image, for a build without Docker (the desktop app's own
 * server and the native packages, docs/adr/doug-0063-protected-house-material.md, addendum 2026-12-06):
 *
 *   bun scripts/doug-texts-from-image.ts [--image ghcr.io/dougbotapp/dougbot:latest] [--out .doug-texts/texts.enc]
 *
 * The image is public, so it is read from its registry with an anonymous pull token, without Docker: the layer that
 * holds `/usr/local/share/dougbot/doug-team-texts.enc` (the Dockerfile's last stage) is small and near the end, so the
 * layers are read from the last one back, the large ones skipped. Only a sealed bundle is written; the image's plain
 * `.json`, when an image has one, is left where it is. Exits 1 with the reason when the image carries no sealed texts.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { isSealedBundle } from "../packages/engine/src/doug-team/sealed-bundle";

const ROOT = resolve(import.meta.dir, "..");

/** Where the image keeps them (`BUNDLED_DOUG_TEAM_TEXTS_ENC`), as a path inside a layer. */
export const IN_LAYER = "usr/local/share/dougbot/doug-team-texts.enc";

/** Layers above this are the system's and the server's, never the texts' (a few MB). */
export const LARGEST_LAYER = 64 * 1024 * 1024;

const ACCEPT = [
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.v2+json",
].join(", ");

export interface ImageRef {
  registry: string;
  repository: string;
  reference: string;
}

/** `ghcr.io/owner/name:tag` (or `@sha256:…`) in its parts; a name with no registry is refused. */
export function parseImage(image: string): ImageRef {
  const m = /^([^/]+\.[^/]+)\/([^:@]+)(?::([^@]+))?(?:@(sha256:[0-9a-f]{64}))?$/.exec(image.trim());
  if (!m) throw new Error(`not an image with its registry: ${image}`);
  return { registry: m[1] as string, repository: (m[2] as string).toLowerCase(), reference: m[4] ?? m[3] ?? "latest" };
}

interface Descriptor {
  digest: string;
  size: number;
  mediaType?: string;
  platform?: { os?: string; architecture?: string };
}

/** The Linux manifest of an index (any architecture carries the same texts), or null for a single manifest. */
export function linuxManifest(index: { manifests?: Descriptor[] }): string | null {
  if (!index.manifests) return null;
  const linux = index.manifests.find((m) => m.platform?.os === "linux");
  if (!linux) throw new Error("the image has no Linux manifest");
  return linux.digest;
}

/** The layers to look in, the last first, without the ones too large to be the texts'. */
export function layersToSearch(manifest: { layers?: Descriptor[] }): Descriptor[] {
  return [...(manifest.layers ?? [])].reverse().filter((l) => l.size <= LARGEST_LAYER);
}

async function pullToken(ref: ImageRef) {
  const res = await fetch(`https://${ref.registry}/token?scope=repository:${ref.repository}:pull`);
  if (!res.ok) throw new Error(`the registry gave no pull token (${res.status})`);
  return ((await res.json()) as { token: string }).token;
}

async function registry(ref: ImageRef, token: string, path: string, accept?: string) {
  const res = await fetch(`https://${ref.registry}/v2/${ref.repository}/${path}`, {
    headers: { authorization: `Bearer ${token}`, ...(accept ? { accept } : {}) },
  });
  if (!res.ok) throw new Error(`the registry answered ${res.status} for ${path}`);
  return res;
}

const TAR_TEXT = new TextDecoder();

function readTarString(buf: Uint8Array, start: number, maxLen: number): string {
  let end = start;
  const limit = start + maxLen;
  while (end < limit && buf[end] !== 0) end++;
  return TAR_TEXT.decode(buf.subarray(start, end));
}

function parseTarSize(buf: Uint8Array, off: number): number {
  const first = buf[off + 124] ?? 0;
  // GNU base-256 binary size encoding
  if ((first & 0x80) !== 0) {
    let size = first & 0x7f;
    for (let i = 1; i < 12; i++) size = size * 256 + (buf[off + 124 + i] ?? 0);
    return size;
  }
  const raw = readTarString(buf, off + 124, 12).trim();
  return raw ? Number.parseInt(raw, 8) : 0;
}

function parsePaxHeader(data: Uint8Array): { path?: string; size?: number } {
  const out: { path?: string; size?: number } = {};
  let pos = 0;
  while (pos < data.length) {
    let space = pos;
    while (space < data.length && data[space] !== 0x20) space++;
    if (space >= data.length) break;
    const len = Number.parseInt(TAR_TEXT.decode(data.subarray(pos, space)), 10);
    if (!Number.isFinite(len) || len <= 0 || pos + len > data.length) break;
    const rec = TAR_TEXT.decode(data.subarray(space + 1, pos + len - 1));
    const eq = rec.indexOf("=");
    if (eq > 0) {
      const k = rec.slice(0, eq);
      const v = rec.slice(eq + 1);
      if (k === "path") out.path = v;
      else if (k === "size") {
        const n = Number(v);
        if (Number.isFinite(n) && n >= 0) out.size = n;
      }
    }
    pos += len;
  }
  return out;
}

/** Extracts `target` directly from a gzipped (or plain) POSIX/GNU/PAX tar layer in memory, or null if absent. */
export function extractFromTarGz(blob: Uint8Array, target = IN_LAYER): Uint8Array | null {
  let tar: Uint8Array;
  if (blob.length >= 2 && blob[0] === 0x1f && blob[1] === 0x8b) {
    try {
      tar = Bun.gunzipSync(blob);
    } catch {
      return null;
    }
  } else if (blob.length >= 512 && readTarString(blob, 257, 5) === "ustar") {
    tar = blob;
  } else {
    return null;
  }
  let off = 0;
  let longName: string | null = null;
  let paxPath: string | null = null;
  let paxSize: number | null = null;
  while (off + 512 <= tar.length) {
    let zero = true;
    for (let i = 0; i < 512; i++) {
      if (tar[off + i] !== 0) {
        zero = false;
        break;
      }
    }
    if (zero) break;
    const nameRaw = readTarString(tar, off, 100);
    const prefix = readTarString(tar, off + 345, 155);
    const typeFlag = tar[off + 156];
    const size = paxSize ?? parseTarSize(tar, off);
    const dataStart = off + 512;
    const nextOff = dataStart + Math.ceil(size / 512) * 512;
    if (dataStart + size > tar.length) break;
    if (typeFlag === 76 /* 'L' GNU LongLink */) {
      longName = readTarString(tar, dataStart, size);
      off = nextOff;
      continue;
    }
    if (typeFlag === 120 /* 'x' PAX next-file header */) {
      const pax = parsePaxHeader(tar.subarray(dataStart, dataStart + size));
      if (pax.path !== undefined) paxPath = pax.path;
      if (pax.size !== undefined) paxSize = pax.size;
      off = nextOff;
      continue;
    }
    if (typeFlag === 103 /* 'g' PAX global header */) {
      off = nextOff;
      continue;
    }
    const full = (paxPath ?? longName ?? (prefix ? `${prefix}/${nameRaw}` : nameRaw)).replace(/^\.?\//, "");
    longName = null;
    paxPath = null;
    paxSize = null;
    if (full === target) return tar.slice(dataStart, dataStart + size);
    off = nextOff;
  }
  return null;
}

/** The sealed texts the image carries, or null when none of its layers has them. */
export async function sealedTextsOf(image: string): Promise<Uint8Array | null> {
  const ref = parseImage(image);
  const token = await pullToken(ref);
  let manifest = (await (await registry(ref, token, `manifests/${ref.reference}`, ACCEPT)).json()) as {
    manifests?: Descriptor[];
    layers?: Descriptor[];
  };
  const linux = linuxManifest(manifest);
  if (linux) manifest = (await (await registry(ref, token, `manifests/${linux}`, ACCEPT)).json()) as typeof manifest;
  for (const layer of layersToSearch(manifest)) {
    const blob = new Uint8Array(await (await registry(ref, token, `blobs/${layer.digest}`)).arrayBuffer());
    const found = extractFromTarGz(blob, IN_LAYER);
    if (found) return found;
  }
  return null;
}

if (import.meta.main) {
  const { values } = parseArgs({
    args: Bun.argv.slice(2),
    options: { image: { type: "string" }, out: { type: "string" } },
  });
  const image = values.image ?? "ghcr.io/dougbotapp/dougbot:latest";
  const out = resolve(values.out ?? join(ROOT, ".doug-texts/texts.enc"));
  const bytes = await sealedTextsOf(image);
  if (!bytes) {
    console.error(`${image} carries no sealed Doug team texts (${IN_LAYER})`);
    process.exit(1);
  }
  if (!isSealedBundle(bytes)) {
    console.error(`${image}'s ${IN_LAYER} is not a sealed bundle`);
    process.exit(1);
  }
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, bytes, { mode: 0o600 });
  console.log(`${out}: the sealed Doug team texts of ${image} (${bytes.length} bytes)`);
}
