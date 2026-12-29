/**
 * The audio bank's index (docs/adr/doug-0136-sony-video-studio-and-encrypted-craft.md), made on the machine that holds
 * the recordings (a storage machine of one's own, served over HTTPS as `SONY_AUDIO_BANK_URL`, or a folder of this
 * server, `SONY_AUDIO_BANK_DIR`):
 *
 *   bun run audio-bank:build <rootDir> [--base-url https://…/] [--out <rootDir>/index.json] [--license cc0|private]
 *     [--no-probe]
 *
 * It walks `sfx/` and `music/` under the root (`.wav`, `.flac`, `.mp3`, `.ogg`, `.m4a`), keeps one entry per identical
 * file (by SHA-256), reads each one's length, loudest moment (`hitMs`) and loudness (16-bit WAV by itself; any format
 * with ffmpeg when it is installed), takes the category and level from its folder and name, keeps what an older
 * `sfx_index.json` or `index.json` beside it already says, and writes `index.json` with no date in it, so the same files
 * always give the same index. The recordings never go in the repository.
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { cpus } from "node:os";
import { basename, extname, join, relative, resolve, sep } from "node:path";
import {
  AUDIO_BANK_MIX_PRESETS,
  type AUDIO_BANK_SFX_CATEGORIES,
  type AudioBankEntry,
  type AudioBankIndex,
  parseAudioBankIndex,
} from "../src/video-audio-bank";

export const AUDIO_EXTENSIONS = /\.(wav|flac|mp3|ogg|m4a)$/i;

/** Other words a file's folder or name uses for each category (Portuguese and English). */
const CATEGORY_WORDS: Readonly<Record<(typeof AUDIO_BANK_SFX_CATEGORIES)[number], readonly string[]>> = {
  whoosh: ["whoosh", "woosh", "swoosh", "swish", "whip", "swipe", "transition", "transicao", "passagem"],
  riser: ["riser", "rise", "build", "buildup", "subida", "tensao", "uplifter"],
  impact: ["impact", "impacto", "hit", "boom", "thud", "slam", "batida", "soco", "drop", "braam"],
  paper: ["paper", "papel", "page", "pagina", "folha", "crumple", "amasso"],
  pop: ["pop", "bubble", "bolha", "plop", "blip"],
  click: ["click", "clique", "tick", "tap", "type", "typing", "teclado", "keyboard", "mouse", "letra"],
  glitch: ["glitch", "digital", "static", "estatica", "error", "erro", "distortion", "distorcao"],
  drone: ["drone", "pad", "hum", "rumble", "texture", "textura"],
  shutter: ["shutter", "camera", "obturador", "foto", "photo", "flash"],
  stamp: ["stamp", "carimbo", "stamped", "seal", "selo"],
  ambient: ["ambient", "ambiente", "ambience", "room", "sala", "rua", "street", "crowd", "natureza", "nature"],
  comedy: ["comedy", "comedia", "cartoon", "funny", "engracado", "boing", "honk", "fail"],
};

/** An effect's level when its name gives none, in dB under the voice: accents louder, beds lower. */
const CATEGORY_GAIN_DB: Readonly<Record<string, number>> = {
  whoosh: AUDIO_BANK_MIX_PRESETS.sfxGainDb.accent,
  riser: AUDIO_BANK_MIX_PRESETS.sfxGainDb.accent,
  impact: AUDIO_BANK_MIX_PRESETS.sfxGainDb.hit,
  paper: AUDIO_BANK_MIX_PRESETS.sfxGainDb.soft,
  pop: AUDIO_BANK_MIX_PRESETS.sfxGainDb.accent,
  click: AUDIO_BANK_MIX_PRESETS.clickGainDb.editorial,
  glitch: AUDIO_BANK_MIX_PRESETS.sfxGainDb.accent,
  drone: AUDIO_BANK_MIX_PRESETS.sfxGainDb.soft,
  shutter: AUDIO_BANK_MIX_PRESETS.sfxGainDb.accent,
  stamp: AUDIO_BANK_MIX_PRESETS.sfxGainDb.hit,
  ambient: AUDIO_BANK_MIX_PRESETS.sfxGainDb.soft,
  comedy: AUDIO_BANK_MIX_PRESETS.sfxGainDb.accent,
};

const fold = (s: string) =>
  s
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();

const tokensOf = (s: string) =>
  fold(s)
    .split(/[^a-z0-9]+/)
    .filter(Boolean);

/** A file's category from its folders first (nearest first), then its name; `sfx` when nothing says. */
export function inferCategory(relPath: string, kind: "sfx" | "music"): string {
  const segments = relPath.split("/").slice(1);
  const file = segments.pop() ?? "";
  if (kind === "music") {
    const folder = segments.at(-1);
    return folder
      ? fold(folder)
          .replace(/[^a-z0-9]+/g, "-")
          .replace(/^-|-$/g, "") || "music"
      : "music";
  }
  const candidates = [...segments.reverse().map(tokensOf), tokensOf(file.replace(/\.[^.]+$/, ""))];
  // A folder in the plural ("carimbos", "impacts") names its category too.
  for (const words of candidates)
    for (const [category, names] of Object.entries(CATEGORY_WORDS))
      if (words.some((w) => [w, w.replace(/e?s$/, "")].some((x) => names.includes(x) || x === category)))
        return category;
  return "sfx";
}

/** A level written in the name (`impact-heavy_-12db.wav`), else the category's. */
export function inferGainDb(relPath: string, category: string, kind: "sfx" | "music"): number | undefined {
  const m = /(?:^|[^a-z0-9])([+-]?\d{1,2}(?:\.\d)?)\s*db(?:[^a-z0-9]|$)/i.exec(basename(relPath));
  if (m) {
    const n = Number(m[1]);
    if (Number.isFinite(n) && n >= -60 && n <= 12) return n;
  }
  if (kind === "music") return AUDIO_BANK_MIX_PRESETS.musicBedDb.underVoice;
  return CATEGORY_GAIN_DB[category];
}

const titleOf = (relPath: string) =>
  basename(relPath, extname(relPath))
    .replace(/[_-]+/g, " ")
    .replace(/\s*[+-]?\d{1,2}(?:\.\d)?\s*db\s*/gi, " ")
    .replace(/\s+/g, " ")
    .trim() || basename(relPath);

const tagsOf = (relPath: string, category: string) => {
  const segments = relPath.split("/").slice(1, -1);
  const words = [...segments.flatMap(tokensOf), ...tokensOf(basename(relPath, extname(relPath)))];
  const out = new Set<string>();
  for (const w of words) if (w.length > 2 && !/^\d+$/.test(w) && w !== category && w !== "db") out.add(w);
  return [...out].slice(0, 20);
};

export interface ProbedAudio {
  durationMs?: number;
  hitMs?: number;
  lufs?: number;
}

/**
 * Length and loudest moment of a PCM WAV from its own bytes (8, 16, 24 or 32-bit integer, any channels), or null for a
 * file that isn't one.
 */
export function readWav(bytes: Uint8Array): ProbedAudio | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (at: number) => String.fromCharCode(...bytes.subarray(at, at + 4));
  if (bytes.length < 44 || tag(0) !== "RIFF" || tag(8) !== "WAVE") return null;
  let at = 12;
  let format: { channels: number; rate: number; bits: number; code: number } | null = null;
  while (at + 8 <= bytes.length) {
    const id = tag(at);
    const size = view.getUint32(at + 4, true);
    const body = at + 8;
    if (id === "fmt ") {
      format = {
        code: view.getUint16(body, true),
        channels: view.getUint16(body + 2, true),
        rate: view.getUint32(body + 4, true),
        bits: view.getUint16(body + 14, true),
      };
    } else if (id === "data" && format) {
      const { channels, rate, bits, code } = format;
      const width = bits / 8;
      const frame = width * channels;
      const end = Math.min(bytes.length, body + size);
      if (!rate || !frame) return null;
      const frames = Math.floor((end - body) / frame);
      const out: ProbedAudio = { durationMs: Math.round((frames / rate) * 1000) };
      // Integer PCM only (1, or the extensible header): a float file is read by ffmpeg instead.
      if ((code === 1 || code === 0xfffe) && [1, 2, 3, 4].includes(width)) {
        let peak = -1;
        let peakFrame = 0;
        for (let f = 0; f < frames; f++) {
          const o = body + f * frame;
          for (let c = 0; c < channels; c++) {
            const p = o + c * width;
            const v =
              width === 1
                ? Math.abs((bytes[p] as number) - 128)
                : width === 2
                  ? Math.abs(view.getInt16(p, true))
                  : width === 3
                    ? Math.abs(
                        (((bytes[p + 2] as number) << 24) |
                          ((bytes[p + 1] as number) << 16) |
                          ((bytes[p] as number) << 8)) >>
                          8,
                      )
                    : Math.abs(view.getInt32(p, true));
            if (v > peak) {
              peak = v;
              peakFrame = f;
            }
          }
        }
        if (peak > 0) out.hitMs = Math.round((peakFrame / rate) * 1000);
      }
      return out;
    }
    at = body + size + (size % 2);
  }
  return null;
}

const ffmpegOn = () => Boolean(Bun.which("ffmpeg"));

const PROBE_PCM_RATE = 4000;
const INTEGRATED_RE = /I:\s+(-?\d+(?:\.\d+)?)\s+LUFS/g;
const DURATION_RE = /Duration:\s+(\d+):(\d+):(\d+(?:\.\d+)?)/;

interface ProbeNeeds {
  duration?: boolean;
  hit?: boolean;
  lufs?: boolean;
}

function buildProbeArgs(path: string, needHit: boolean, needLufs: boolean): string[] {
  if (needHit && needLufs) {
    return [
      "ffmpeg",
      "-hide_banner",
      "-nostats",
      "-i",
      path,
      "-filter_complex",
      `[0:a]asplit=2[a][b];[a]ebur128[n];[b]aformat=channel_layouts=mono,aresample=${PROBE_PCM_RATE}[p]`,
      "-map",
      "[n]",
      "-f",
      "null",
      "-",
      "-map",
      "[p]",
      "-f",
      "s16le",
      "pipe:1",
    ];
  }
  if (needLufs) return ["ffmpeg", "-hide_banner", "-nostats", "-i", path, "-af", "ebur128", "-f", "null", "-"];
  if (needHit) {
    return [
      "ffmpeg",
      "-hide_banner",
      "-nostats",
      "-i",
      path,
      "-ac",
      "1",
      "-ar",
      String(PROBE_PCM_RATE),
      "-f",
      "s16le",
      "pipe:1",
    ];
  }
  return ["ffmpeg", "-hide_banner", "-nostats", "-i", path, "-f", "null", "-"];
}

function parseProbeOutput(
  pcm: Uint8Array,
  stderrText: string,
  exitCode: number,
  needDuration: boolean,
  needHit: boolean,
  needLufs: boolean,
): ProbedAudio {
  const out: ProbedAudio = {};
  if (needLufs) {
    let last: string | null = null;
    INTEGRATED_RE.lastIndex = 0;
    for (let m = INTEGRATED_RE.exec(stderrText); m !== null; m = INTEGRATED_RE.exec(stderrText)) {
      last = m[1] ?? null;
    }
    const lufs = last === null ? Number.NaN : Number(last);
    if (Number.isFinite(lufs) && lufs > -70 && lufs <= 0) out.lufs = Math.round(lufs * 10) / 10;
  }
  if (needDuration) {
    const dm = DURATION_RE.exec(stderrText);
    if (dm) {
      const secs = Number(dm[1]) * 3600 + Number(dm[2]) * 60 + Number(dm[3]);
      if (Number.isFinite(secs) && secs > 0) out.durationMs = Math.round(secs * 1000);
    } else if (exitCode === 0 && pcm.length >= 2) {
      out.durationMs = Math.round((pcm.length / 2 / PROBE_PCM_RATE) * 1000);
    }
  }
  if (needHit && exitCode === 0 && pcm.length >= 2) {
    const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
    let peak = -1;
    let at = 0;
    for (let i = 0; i + 1 < pcm.length; i += 2) {
      const v = Math.abs(view.getInt16(i, true));
      if (v > peak) {
        peak = v;
        at = i / 2;
      }
    }
    if (peak > 0) out.hitMs = Math.round((at / PROBE_PCM_RATE) * 1000);
  }
  return out;
}

/** Length, integrated loudness (ebur128) and loudest moment (4 kHz envelope) in one fused ffmpeg pass. */
export function probeWithFfmpeg(path: string, needs: ProbeNeeds = {}): ProbedAudio {
  const needDuration = needs.duration !== false;
  const needHit = needs.hit !== false;
  const needLufs = needs.lufs !== false;
  if (!needDuration && !needHit && !needLufs) return {};
  const res = Bun.spawnSync(buildProbeArgs(path, needHit, needLufs), { stdout: "pipe", stderr: "pipe" });
  return parseProbeOutput(
    res.stdout,
    new TextDecoder().decode(res.stderr),
    res.exitCode,
    needDuration,
    needHit,
    needLufs,
  );
}

/** Async single-pass ffmpeg probe for bounded parallel indexing. */
export async function probeWithFfmpegAsync(path: string, needs: ProbeNeeds = {}): Promise<ProbedAudio> {
  const needDuration = needs.duration !== false;
  const needHit = needs.hit !== false;
  const needLufs = needs.lufs !== false;
  if (!needDuration && !needHit && !needLufs) return {};
  const proc = Bun.spawn(buildProbeArgs(path, needHit, needLufs), { stdout: "pipe", stderr: "pipe" });
  const [stdoutBuf, stderrText, exitCode] = await Promise.all([
    new Response(proc.stdout).arrayBuffer(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return parseProbeOutput(new Uint8Array(stdoutBuf), stderrText, exitCode, needDuration, needHit, needLufs);
}

/** What an older `sfx_index.json` said of a file, by its name: the house library's own fields. */
interface LegacySfx {
  file?: string;
  name?: string;
  category?: string;
  duration_ms?: number;
  hit_ms?: number;
  gain_db?: number;
  lufs?: number;
  mood?: string;
  use?: string;
  tags?: string[];
  license?: string;
}

function legacyIndex(root: string): Map<string, LegacySfx> {
  const out = new Map<string, LegacySfx>();
  for (const at of [join(root, "sfx_index.json"), join(root, "sfx", "sfx_index.json")]) {
    if (!existsSync(at)) continue;
    try {
      const raw = JSON.parse(readFileSync(at, "utf8")) as { sfx?: LegacySfx[] } | LegacySfx[];
      for (const s of Array.isArray(raw) ? raw : (raw.sfx ?? [])) {
        const key = s.file ?? s.name;
        if (key) out.set(basename(key).toLowerCase(), s);
      }
    } catch {}
  }
  return out;
}

function previousIndex(root: string, out: string): Map<string, AudioBankEntry> {
  const byHash = new Map<string, AudioBankEntry>();
  for (const at of new Set([out, join(root, "index.json")])) {
    if (!existsSync(at)) continue;
    try {
      for (const e of parseAudioBankIndex(JSON.parse(readFileSync(at, "utf8"))).entries) byHash.set(e.sha256, e);
    } catch {}
  }
  return byHash;
}

function walk(dir: string, found: string[]) {
  for (const name of readdirSync(dir).sort()) {
    if (name.startsWith(".")) continue;
    const full = join(dir, name);
    const stat = statSync(full);
    if (stat.isDirectory()) walk(full, found);
    else if (stat.isFile() && AUDIO_EXTENSIONS.test(name)) found.push(full);
  }
}

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

export interface BuildBankOptions {
  baseUrl?: string;
  license?: string;
  /** Read each file with ffmpeg when it is installed (default true). */
  probe?: boolean;
  /** Where the index will be written: an earlier one there is read for what it already said. */
  out?: string;
}

interface PreparedFile {
  rel: string;
  kind: "sfx" | "music";
  full: string;
  sha256: string;
  format: string;
  old: AudioBankEntry | undefined;
  said: LegacySfx | undefined;
  wav: ProbedAudio | null;
  needs: { duration: boolean; hit: boolean; lufs: boolean };
}

function collectAudioFiles(
  rootDir: string,
  opts: BuildBankOptions,
): {
  items: PreparedFile[];
  useFfmpeg: boolean;
  license: string;
  base: string | null;
} {
  const root = resolve(rootDir);
  const out = resolve(opts.out ?? join(root, "index.json"));
  const legacy = legacyIndex(root);
  const before = previousIndex(root, out);
  const useFfmpeg = opts.probe !== false && ffmpegOn();
  const license = opts.license ?? "private";
  const base = opts.baseUrl ? (opts.baseUrl.endsWith("/") ? opts.baseUrl : `${opts.baseUrl}/`) : null;
  const files: { rel: string; kind: "sfx" | "music"; full: string }[] = [];
  for (const kind of ["sfx", "music"] as const) {
    const dir = join(root, kind);
    if (!existsSync(dir)) continue;
    const found: string[] = [];
    walk(dir, found);
    for (const full of found) files.push({ rel: relative(root, full).split(sep).join("/"), kind, full });
  }
  files.sort((a, b) => (a.kind === b.kind ? (a.rel < b.rel ? -1 : 1) : a.kind === "sfx" ? -1 : 1));
  const seen = new Set<string>();
  const items: PreparedFile[] = [];
  for (const f of files) {
    const bytes = readFileSync(f.full);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    if (seen.has(sha256)) continue;
    seen.add(sha256);
    const old = before.get(sha256);
    const said = legacy.get(basename(f.rel).toLowerCase());
    const format = extname(f.rel).slice(1).toLowerCase();
    const wav = format === "wav" ? readWav(bytes) : null;
    // Short-circuit ffmpeg probing when SHA-256 cache / legacy index / WAV header already supplies the fields.
    const cachedDuration = old && old.durationMs > 0 ? old.durationMs : undefined;
    const needs = {
      duration: num(said?.duration_ms) === undefined && wav?.durationMs === undefined && cachedDuration === undefined,
      hit: num(said?.hit_ms) === undefined && old?.hitMs === undefined && wav?.hitMs === undefined,
      lufs: num(said?.lufs) === undefined && old?.lufs === undefined,
    };
    items.push({ rel: f.rel, kind: f.kind, full: f.full, sha256, format, old, said, wav, needs });
  }
  return { items, useFfmpeg, license, base };
}

function finalizeEntry(item: PreparedFile, probed: ProbedAudio, license: string, base: string | null): AudioBankEntry {
  const { rel, kind, sha256, format, old, said, wav } = item;
  const category = old?.category ?? said?.category ?? inferCategory(rel, kind);
  const durationMs = num(said?.duration_ms) ?? wav?.durationMs ?? probed.durationMs ?? old?.durationMs ?? 0;
  const hitMs = num(said?.hit_ms) ?? old?.hitMs ?? wav?.hitMs ?? probed.hitMs;
  const gainDb = num(said?.gain_db) ?? old?.gainDb ?? inferGainDb(rel, category, kind);
  const lufs = num(said?.lufs) ?? probed.lufs ?? old?.lufs;
  const mood = old?.mood ?? said?.mood ?? (kind === "music" ? category : undefined);
  const tags = old?.tags?.length
    ? old.tags
    : [
        ...new Set([
          ...(said?.tags ?? []),
          ...(said?.use ? tokensOf(said.use).filter((w) => w.length > 3) : []),
          ...tagsOf(rel, category),
        ]),
      ].slice(0, 20);
  return {
    id: old?.id ?? `${kind}-${sha256.slice(0, 12)}`,
    kind,
    title: old?.title ?? titleOf(rel),
    category,
    ...(mood ? { mood } : {}),
    tags,
    durationMs: Math.max(0, Math.round(durationMs)),
    ...(hitMs !== undefined ? { hitMs: Math.max(0, Math.round(hitMs)) } : {}),
    ...(gainDb !== undefined ? { gainDb } : {}),
    ...(lufs !== undefined ? { lufs } : {}),
    format,
    sha256,
    path: rel,
    ...(base ? { url: new URL(rel, base).href } : {}),
    license: old?.license ?? said?.license ?? license,
  };
}

/** The index of a bank's folder (`sfx/` and `music/`), sorted by kind and path, one entry per identical file. */
export function buildAudioBankIndex(rootDir: string, opts: BuildBankOptions = {}): AudioBankIndex {
  const { items, useFfmpeg, license, base } = collectAudioFiles(rootDir, opts);
  const entries = items.map((item) => {
    const probed =
      useFfmpeg && (item.needs.duration || item.needs.hit || item.needs.lufs)
        ? probeWithFfmpeg(item.full, item.needs)
        : {};
    return finalizeEntry(item, probed, license, base);
  });
  return { version: 1, ...(base ? { baseUrl: base } : {}), entries };
}

/** Parallel async index builder using a bounded `Bun.spawn` ffmpeg pool with SHA-256 cache short-circuit. */
export async function buildAudioBankIndexAsync(
  rootDir: string,
  opts: BuildBankOptions & { concurrency?: number } = {},
): Promise<AudioBankIndex> {
  const { items, useFfmpeg, license, base } = collectAudioFiles(rootDir, opts);
  const results: ProbedAudio[] = Array.from({ length: items.length }, () => ({}));
  if (useFfmpeg) {
    const pending: number[] = [];
    for (let i = 0; i < items.length; i++) {
      const n = (items[i] as PreparedFile).needs;
      if (n.duration || n.hit || n.lufs) pending.push(i);
    }
    if (pending.length > 0) {
      const conc = Math.min(opts.concurrency ?? Math.max(2, cpus().length), pending.length);
      let cursor = 0;
      await Promise.all(
        Array.from({ length: conc }, async () => {
          while (cursor < pending.length) {
            const idx = pending[cursor++] as number;
            const item = items[idx] as PreparedFile;
            results[idx] = await probeWithFfmpegAsync(item.full, item.needs);
          }
        }),
      );
    }
  }
  const entries = items.map((item, i) => finalizeEntry(item, results[i] as ProbedAudio, license, base));
  return { version: 1, ...(base ? { baseUrl: base } : {}), entries };
}

function args(argv: string[]) {
  const out: Record<string, string | true> = {};
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string;
    if (a === "--no-probe") out["no-probe"] = true;
    else if (a.startsWith("--")) out[a.slice(2)] = argv[++i] ?? "";
    else rest.push(a);
  }
  return { flags: out, rest };
}

if (import.meta.main) {
  const { flags, rest } = args(process.argv.slice(2));
  const root = rest[0];
  if (!root) {
    console.error(
      "usage: bun run audio-bank:build <rootDir> [--base-url https://…/] [--out index.json] [--license cc0|private] [--no-probe]",
    );
    process.exit(2);
  }
  const baseUrl = typeof flags["base-url"] === "string" ? flags["base-url"] : undefined;
  if (baseUrl && !baseUrl.startsWith("https://")) {
    console.error("refused: --base-url must be an https:// address");
    process.exit(2);
  }
  const out = resolve(typeof flags.out === "string" && flags.out ? flags.out : join(root, "index.json"));
  const index = await buildAudioBankIndexAsync(root, {
    baseUrl,
    license: typeof flags.license === "string" && flags.license ? flags.license : undefined,
    probe: flags["no-probe"] !== true,
    out,
  });
  writeFileSync(out, `${JSON.stringify(index, null, 2)}\n`);
  const count = (kind: string) => index.entries.filter((e) => e.kind === kind).length;
  console.log(JSON.stringify({ wrote: out, sfx: count("sfx"), music: count("music"), ffmpeg: ffmpegOn() }, null, 2));
}
