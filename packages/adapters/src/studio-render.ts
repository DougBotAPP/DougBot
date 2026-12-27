import { mkdtemp, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { findFfmpeg, findFfprobe } from "./ffmpeg";
import { readCappedStream } from "./read-capped";
import { parseProbe } from "./video-analysis";

interface Clip {
  path: string;
  startMs?: number;
  endMs?: number;
  label: string;
  trimSilence?: boolean;
  narrationPath?: string;
  caption?: string;
}

interface Scene {
  startMs: number;
  endMs: number;
  label: string;
  approved: boolean;
}

const SIZES = { "16:9": [1280, 720], "9:16": [720, 1280], "1:1": [720, 720] } as const;
const FPS = 30;
const SAMPLES = 48000 / FPS;
const MAX_MS = 6 * 60 * 60_000;
// Drive's upload limit, plus room in scratch for six hours of 48 kHz stereo PCM and container overhead.
const MAX_FILM_BYTES = 2 * 1024 ** 3;
const MAX_PART_BYTES = MAX_FILM_BYTES + 5 * 1024 ** 3;
const TIMEOUT_MS = 40 * 60_000;
const milliseconds = (frames: number) => Math.round((frames * 1000) / FPS);
const frameAt = (ms: number) => Math.round((ms * FPS) / 1000);
const microseconds = (frames: number) => Math.round((frames * 1_000_000) / FPS);
const seconds = (frames: number) => (microseconds(frames) / 1_000_000).toFixed(6);

// Even a private upload can itself be a playlist. Never let a demuxer open a list of other files.
const FORMATS = "mov,matroska,avi,mpegts,mpeg,flv,ogg,asf,mxf,gif,ivf,m4v,wav,mp3,aac,flac,aiff";

function local(path: string) {
  if (!path || path.includes("\0") || /^[/\\]{2}/.test(path) || (!isAbsolute(path) && /^[a-z][\w+.-]*:/i.test(path)))
    throw new Error("Studio requires local files");
  return resolve(path);
}

async function checkFile(path: string) {
  const file = await stat(path).catch(() => undefined);
  if (!file?.isFile() || !file.size) throw new Error("Studio requires a readable media file");
  return file.size;
}

function source(path: string) {
  return [
    ...["-protocol_whitelist", "file", "-format_whitelist", FORMATS],
    ...["-max_streams", "64", "-max_pixels", "36000000", "-threads", "2", "-i", path],
  ];
}

interface Job {
  dir: string;
  signal: AbortSignal;
}

async function run(job: Job, step: string, args: string[], probe = false) {
  job.signal.throwIfAborted();
  const binary = probe ? findFfprobe() : findFfmpeg();
  if (!binary) throw new Error(`Studio requires ${probe ? "ffprobe" : "ffmpeg"}`);
  const flags = probe ? [] : ["-nostdin", "-xerror", "-filter_threads", "1", "-filter_complex_threads", "1"];
  const proc = Bun.spawn([resolve(binary), "-v", "error", "-max_alloc", "268435456", ...flags, ...args], {
    cwd: job.dir,
    stdin: "ignore",
    stdout: "pipe",
    // Diagnostics can include private paths, tags and content from an uploaded file.
    stderr: "ignore",
    signal: job.signal,
    timeout: probe ? 30_000 : TIMEOUT_MS,
    killSignal: "SIGKILL",
  });
  const [code, data] = await Promise.all([proc.exited, readCappedStream(proc.stdout, 8 * 1024 * 1024)]);
  job.signal.throwIfAborted();
  if (code !== 0 || !data) throw new Error(`Studio could not ${step}`);
  return new TextDecoder().decode(data);
}

async function probe(job: Job, path: string) {
  await checkFile(path);
  const json = await run(
    job,
    "read the media",
    [
      "-show_entries",
      "format=duration:stream=index,codec_type,duration,nb_frames,width,height:stream_disposition=attached_pic",
      "-of",
      "json",
      ...source(path),
    ],
    true,
  );
  const info = parseProbe(JSON.parse(json));
  if (!info?.picture?.width || !info.picture.height) throw new Error("Studio clip has no picture");
  const track = info.picture;
  let durationMs = track.durationMs ?? info.durationMs;
  // Browser recordings sometimes omit the duration from both the container and its streams.
  if (!durationMs) {
    const packets = await run(
      job,
      "measure the recording",
      [
        "-select_streams",
        String(track.index),
        "-show_entries",
        "packet=pts_time,duration_time",
        "-of",
        "csv=p=0",
        ...source(path),
      ],
      true,
    );
    let first = Number.POSITIVE_INFINITY;
    let last = Number.NEGATIVE_INFINITY;
    for (const [, pts, duration] of packets.matchAll(/^(-?[\d.]+),([\d.]+|N\/A)/gm)) {
      first = Math.min(first, Number(pts));
      last = Math.max(last, Number(pts) + (Number(duration) || 0));
    }
    durationMs = Math.round((last - first) * 1000);
  }
  if (!Number.isSafeInteger(durationMs) || durationMs <= 0) throw new Error("Unknown media duration");
  return { ...info, picture: track, durationMs };
}

export async function studioDurationMs(path: string): Promise<number> {
  const job = { dir: process.cwd(), signal: AbortSignal.timeout(30_000) };
  return (await probe(job, local(path))).durationMs;
}

// Each video frame and its 1600 audio samples share a single cut decision. Reset timestamps only after selection.
function audioTrack(frames: number, before = 0) {
  const end = (before + frames) * SAMPLES;
  return [
    "aresample=48000:async=1:first_pts=0,aformat=channel_layouts=stereo",
    `apad=whole_len=${end},atrim=start_sample=${before * SAMPLES}:end_sample=${end},asetpts=N/SR/TB`,
  ].join(",");
}

async function silenceCuts(job: Job, input: string[], frames: number, audio: string) {
  const events = await run(job, "measure pauses", [
    ...input,
    "-map",
    "0:a:0",
    "-af",
    `${audio},silencedetect=n=-42dB:d=0.7,ametadata=mode=print:file='pipe\\:1'`,
    "-f",
    "null",
    "-",
  ]);
  const gaps: { start: number; end: number }[] = [];
  let start: number | undefined;
  let quiet = 0;
  function close(end: number) {
    if (start === undefined) return;
    quiet += end - start;
    // Leave six frames of room at each spoken edge. FFmpeg omits the final silence_end at EOF.
    const from = start === 0 ? 0 : start + 6;
    const to = end === frames ? frames : end - 6;
    if (to > from) gaps.push({ start: from, end: to });
    start = undefined;
  }
  for (const [, event, time] of events.matchAll(/^lavfi\.silence_(start|end)=([\d.e+-]+)/gm)) {
    const at = Math.min(frames, Math.round(Number(time) * FPS));
    if (event === "start") start = at;
    else close(at);
  }
  close(frames);
  // A silent picture or a click in otherwise empty audio isn't a talking take.
  if (frames - quiet < 5) return [];
  // Bound expression size on long recordings. Prefer removing the longest pauses.
  return gaps.sort((a, b) => b.end - b.start - (a.end - a.start)).slice(0, 256);
}

// Ubuntu's FFmpeg 8.0.1 can pass every frame through aselect, even for aselect=0. Split the
// source once at the exact sample boundaries of the picture cuts, then join only the kept spans.
function cutAudio(source: string, frames: number, gaps: { start: number; end: number }[]) {
  if (!gaps.length) return source;
  const starts = new Set(gaps.map((gap) => gap.start));
  const points = gaps
    .flatMap(({ start, end }) => [start, end])
    .filter((at) => at > 0 && at < frames)
    .sort((a, b) => a - b);
  const labels = [0, ...points].map((_, i) => `[part${i}]`);
  const filters = [`${source},asegment=samples=${points.map((at) => at * SAMPLES).join("|")}${labels.join("")}`];
  const kept: string[] = [];
  for (const [i, at] of [0, ...points].entries()) {
    if (starts.has(at)) filters.push(`${labels[i]}anullsink`);
    else {
      kept.push(`[keep${i}]`);
      filters.push(`${labels[i]}asetpts=N/SR/TB[keep${i}]`);
    }
  }
  return `${filters.join(";")};${kept.join("")}concat=n=${kept.length}:v=0:a=1,asetpts=N/SR/TB`;
}

async function captionFilter(job: Job, text: string, width: number) {
  if (text.length > 500 || text.includes("\0")) throw new Error("Invalid studio caption");
  const size = Math.min(width > 720 ? 44 : 36, Math.floor(Math.sqrt((width * 240) / text.length)));
  const columns = Math.floor((width * 0.84) / (size * 0.68));
  const lines: string[] = [];
  let line = "";
  for (const word of text.split(/\s+/)) {
    if (line && line.length + word.length + 1 > columns) {
      lines.push(line);
      line = "";
    }
    const letters = Array.from(word);
    while (letters.length > columns) lines.push(letters.splice(0, columns).join(""));
    line += (line ? " " : "") + letters.join("");
  }
  lines.push(line);
  // The graph only ever sees a fixed basename. Quotes, percent escapes and filter syntax are literal glyphs.
  await writeFile(join(job.dir, "caption.txt"), lines.join("\n"));
  return [
    ",drawtext=textfile=caption.txt:expansion=none",
    `fontsize=${size}:fontcolor=white:line_spacing=6:box=1:boxcolor=black@0.76:boxborderw=12`,
    "x=(w-text_w)/2:y='min(h*0.68-text_h/2,h*0.75-text_h)'",
  ].join(":");
}

function canvas(width: number, height: number) {
  // Fit the complete picture, including non-square pixels. Fill unused space with a soft version of the shot.
  return [
    "split[front][back]",
    `[back]scale=${width / 8}:${height / 8},gblur=sigma=8,eq=brightness=-0.16,scale=${width}:${height},setsar=1[bg]`,
    `[front]scale=w='max(2,trunc(min(${width},${height}*dar)/2)*2)':h='max(2,trunc(min(${height},${width}/dar)/2)*2)',setsar=1[fg]`,
    "[bg][fg]overlay=(W-w)/2:(H-h)/2:shortest=1,format=yuv420p",
  ].join(";");
}

async function renderClip(
  job: Job,
  clip: Omit<Clip, "label">,
  media: Awaited<ReturnType<typeof probe>>,
  size: readonly [number, number],
  file: string,
  bytesLeft: number,
) {
  const start = clip.startMs ?? 0;
  const end = clip.endMs ?? media.durationMs;
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    start >= end ||
    start >= media.durationMs ||
    end > media.durationMs ||
    end > MAX_MS
  )
    throw new Error("Invalid studio clip range");
  // Decode a short lead-in before sampling at 30 fps. A seek straight to the last few ms of a 24 fps clip
  // can land after its last frame, even though that frame is still on screen.
  const first = Math.min(frameAt(start), Math.max(0, frameAt(media.durationMs) - 1));
  const before = Math.min(first, FPS);
  const frames = Math.max(1, frameAt(end) - first);
  const input = ["-ss", seconds(first - before), "-t", seconds(before + frames), ...source(clip.path)];
  const audio = audioTrack(frames, before);
  const gaps = clip.trimSilence && media.audio && frames >= 21 ? await silenceCuts(job, input, frames, audio) : [];
  const keep = frames - gaps.reduce((sum, gap) => sum + gap.end - gap.start, 0);
  const skip = gaps.map(({ start, end }) => `between(n,${start},${end - 1})`).join("+");
  const select = skip ? `select='not(${skip})',` : "";
  const caption = clip.caption?.trim();
  const video = [
    `[0:${media.picture.index}]fps=${FPS}:start_time=0:eof_action=pass,tpad=stop_mode=clone:stop=${FPS},`,
    `trim=start_frame=${before}:end_frame=${before + frames},`,
    `${select}setpts=N,${canvas(...size)}`,
    caption ? await captionFilter(job, caption, size[0]) : "",
    "[v]",
  ].join("");
  const raw = media.audio
    ? cutAudio(`[0:${media.audio.index}]${audio}`, frames, gaps)
    : `anullsrc=r=48000:cl=stereo,atrim=end_sample=${keep * SAMPLES}`;
  let mix = raw;
  if (clip.narrationPath) {
    input.push("-t", seconds(keep), ...source(clip.narrationPath));
    mix += `[bed];[1:a:0]${audioTrack(keep)}[voice];[bed][voice]amix=inputs=2:duration=first:weights='0.22 1':normalize=0`;
  }
  // EBU R128 needs at least one 400 ms block. Trim again after resampling to pin both streams to the same clock.
  const level = keep >= 12 && (media.audio || clip.narrationPath) ? ",loudnorm=I=-14:TP=-1.5:LRA=11" : "";
  const graph = `${video};${mix}${level},${audioTrack(keep)}[a]`;
  await run(job, "render the clip", [
    ...input,
    "-filter_complex",
    graph,
    "-map",
    "[v]",
    "-map",
    "[a]",
    "-map_metadata",
    "-1",
    "-map_chapters",
    "-1",
    ...["-c:v", "libx264", "-threads:v", "2", "-preset", "veryfast", "-crf", "19", "-maxrate", "6M", "-bufsize", "12M"],
    ...["-bf", "0", "-video_track_timescale", "90000", "-movie_timescale", "90000", "-c:a", "pcm_s16le"],
    "-fs",
    String(bytesLeft),
    file,
  ]);
  return keep;
}

/** Render in order. Only the review service can carry forward a previous version's approvals. */
export async function renderStudioVideo(input: {
  clips: Clip[];
  aspect: keyof typeof SIZES;
  output: string;
  cover?: string;
  signal?: AbortSignal;
}): Promise<{ durationMs: number; scenes: Scene[] }> {
  if (!input.clips.length || input.clips.length > 200 || !Object.hasOwn(SIZES, input.aspect))
    throw new Error("Invalid studio assembly");
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  const signal = input.signal ? AbortSignal.any([input.signal, timeout]) : timeout;
  signal.throwIfAborted();
  const output = local(input.output);
  const cover = input.cover === undefined ? undefined : local(input.cover);
  const clips = input.clips.map((clip) => ({
    ...clip,
    path: local(clip.path),
    narrationPath: clip.narrationPath === undefined ? undefined : local(clip.narrationPath),
  }));
  const sources = new Set(clips.flatMap((c) => [c.path, c.narrationPath]));
  if (cover === output || sources.has(output) || (cover && sources.has(cover)))
    throw new Error("Studio output must be separate from the source files");

  const dir = await mkdtemp(join(dirname(output), ".studio-"));
  const job = { dir, signal };
  try {
    const media = new Map<string, Awaited<ReturnType<typeof probe>>>();
    const rendered = new Map<string, { file: string; frames: number }>();
    const scenes: Scene[] = [];
    const manifest: string[] = [];
    let total = 0;
    let bytesLeft = MAX_PART_BYTES;
    for (const { label, ...clip } of clips) {
      signal.throwIfAborted();
      const key = JSON.stringify(clip);
      let part = rendered.get(key);
      if (!part) {
        const info = media.get(clip.path) ?? (await probe(job, clip.path));
        media.set(clip.path, info);
        if (clip.narrationPath) await checkFile(clip.narrationPath);
        const file = `${rendered.size}.mov`;
        const frames = await renderClip(job, clip, info, SIZES[input.aspect], file, bytesLeft);
        bytesLeft -= await checkFile(join(dir, file));
        if (bytesLeft <= 0) throw new Error("Studio render exceeds scratch space limit");
        part = { file, frames };
        rendered.set(key, part);
      }
      const startMs = milliseconds(total);
      total += part.frames;
      if (milliseconds(total) > MAX_MS) throw new Error("Studio assembly exceeds six hours");
      scenes.push({ startMs, endMs: milliseconds(total), label, approved: false });
      // FFconcat uses microseconds. Derive each delta from absolute edges to avoid cumulative rounding.
      const duration = microseconds(total) - microseconds(total - part.frames);
      manifest.push(`file ${part.file}\nduration ${(duration / 1_000_000).toFixed(6)}\n`);
    }

    // Only generated names enter the manifest. Copy H.264 and encode AAC once, avoiding encoder delay at each join.
    await writeFile(join(dir, "clips.txt"), manifest.join(""));
    await run(job, "assemble the video", [
      ...["-protocol_whitelist", "file", "-safe", "1", "-f", "concat", "-i", "clips.txt"],
      ...["-map", "0:v:0", "-map", "0:a:0", "-c:v", "copy", "-c:a", "aac", "-b:a", "192k"],
      ...["-movflags", "+faststart", "-movie_timescale", "90000", "-threads", "2"],
      "-fs",
      String(MAX_FILM_BYTES),
      "film.mp4",
    ]);
    const film = join(dir, "film.mp4");
    if ((await checkFile(film)) > MAX_FILM_BYTES) throw new Error("Studio video exceeds the Drive file limit");
    const result = await probe(job, film);
    const durationMs = milliseconds(total);
    if (
      result.picture.frames !== total ||
      result.durationMs !== durationMs ||
      !result.audio?.durationMs ||
      Math.abs(result.audio.durationMs - durationMs) > 22
    )
      throw new Error("Incomplete studio render");
    if (cover) {
      await run(job, "render the cover", [
        ...source(film),
        "-frames:v",
        "1",
        "-q:v",
        "2",
        "-threads",
        "1",
        "-update",
        "1",
        "cover.jpg",
      ]);
      await rename(join(dir, "cover.jpg"), cover);
    }
    await rename(film, output);
    return { durationMs, scenes };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// Short, time-addressed samples give the editor evidence for its cuts without decoding
// hours of footage or retaining additional copies of a person's raw images or speech.
export async function sampleStudioMedia(path: string, count: number, withSpeech: boolean, signal: AbortSignal) {
  const dir = await mkdtemp(join(dirname(local(path)), ".samples-"));
  const job = { dir, signal };
  try {
    const media = await probe(job, local(path));
    const n = Math.max(1, Math.min(12, Math.ceil(media.durationMs / 4000), count));
    const samples: { atMs: number; frame: Uint8Array; startMs: number; endMs: number; audio?: Uint8Array }[] = [];
    for (let i = 0; i < n; i++) {
      const atMs = Math.max(0, Math.min(media.durationMs - 100, Math.floor((media.durationMs * (i + 0.5)) / n)));
      const startMs = Math.max(0, Math.floor(Math.max((media.durationMs * i) / n, atMs - 6000)));
      const endMs = Math.min(media.durationMs, Math.round(Math.min((media.durationMs * (i + 1)) / n, atMs + 6000)));
      const picture = `p${i}.jpg`;
      await run(job, "sample a frame", [
        "-ss",
        String(atMs / 1000),
        ...source(local(path)),
        "-map",
        `0:${media.picture.index}`,
        "-frames:v",
        "1",
        "-vf",
        "scale=480:480:force_original_aspect_ratio=decrease",
        "-q:v",
        "4",
        picture,
      ]);
      const jpeg = Bun.file(join(dir, picture));
      if (!(await jpeg.exists())) continue;
      const frame = new Uint8Array(await jpeg.arrayBuffer());
      if (withSpeech && media.audio && endMs - startMs >= 500) {
        const audio = `a${i}.mp3`;
        await run(job, "sample speech", [
          "-ss",
          String(startMs / 1000),
          ...source(local(path)),
          "-map",
          "0:a:0",
          "-t",
          String((endMs - startMs) / 1000),
          "-ac",
          "1",
          "-ar",
          "16000",
          "-b:a",
          "48k",
          audio,
        ]);
        const track = Bun.file(join(dir, audio));
        if ((await track.exists()) && track.size > 500) {
          samples.push({ atMs, frame, startMs, endMs, audio: new Uint8Array(await track.arrayBuffer()) });
          continue;
        }
      }
      samples.push({ atMs, frame, startMs, endMs });
    }
    return samples;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
