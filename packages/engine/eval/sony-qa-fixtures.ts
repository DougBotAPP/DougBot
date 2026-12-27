/**
 * Public-safe deterministic MP4 test fixture generator for `sony-qa.ts --media`.
 * Uses real `ffmpeg` H.264/AAC encodes (540x960 @ 30 fps, 48 kHz stereo) so both the
 * engine's `check_video_edit` / `analyze_reference_video` and visual/audio probes run
 * against genuine encoded media streams rather than mocked metadata.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { cpus, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { SonyQaMediaProbeDraft, SonyQaTimelineDraft } from "./sony-qa-cases";

export type SonyQaFixtureId =
  | "clean_reference"
  | "clean_edit"
  | "clean_protocolar_ref"
  | "defect_punch_in_spam"
  | "defect_micro_flash"
  | "defect_duplicate_broll"
  | "defect_static_stretch"
  | "defect_low_contrast_caption"
  | "defect_bad_audio"
  | "defect_black_freeze";

export interface SonyQaFixtureSpec {
  id: SonyQaFixtureId;
  path: string;
  expectedPass: boolean;
  defectCategory: string;
}

const W = 540;
const H = 960;
const FPS = 30;

const FONT_CANDIDATES = [
  "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
  "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf",
  "/System/Library/Fonts/Supplemental/Arial Bold.ttf",
];

function findFontFile(): string | null {
  for (const p of FONT_CANDIDATES) {
    if (existsSync(p)) return p;
  }
  return null;
}

function drawtextBase(fontFile: string | null): string {
  const fontArg = fontFile ? `fontfile=${fontFile}:` : "";
  return `drawtext=${fontArg}fontsize=28:fontcolor=white:x=(w-text_w)/2:y=h*0.66`;
}

function arollFilter(opts: { startSec: number; duration: number; zoom?: number; brightShirt?: boolean }): string {
  const z = opts.zoom ?? 1;
  const start = opts.startSec;
  const dur = opts.duration;
  const bw = 648;
  const bh = 1152;
  const ow = Math.round(W / z) & ~1;
  const oh = Math.round(H / z) & ~1;
  // Continuous time-indexed 648x1152 scene so adjacent cuts share phase, never freeze,
  // keep top 12%/bottom 16% calm, and exhibit true optical zoom scaling when z > 1.
  const chain = [
    `testsrc2=size=${bw}x${bh}:rate=${FPS}:duration=${(start + dur + 0.1).toFixed(3)}`,
    `trim=start=${start.toFixed(3)}:duration=${dur.toFixed(3)}`,
    "setpts=PTS-STARTPTS",
    "lutyuv=y='clip(val*0.38+16,18,128)':u='clip(128+(val-128)*0.55,72,184)':v='clip(128+(val-128)*0.65,72,196)'",
    "drawbox=x=190:y=220:w=268:h=310:color=0x7a4e3c@0.92:t=fill",
    "drawbox=x=242:y=310:w=50:h=34:color=0x161214@0.96:t=fill",
    "drawbox=x=356:y=310:w=50:h=34:color=0x161214@0.96:t=fill",
    "drawbox=x=284:y=424:w=80:h=22:color=0x3a1c1a@0.90:t=fill",
    `drawbox=x=150:y=550:w=348:h=330:color=${opts.brightShirt ? "0xdecbb5" : "0x241614"}@0.96:t=fill`,
    `crop=${ow}:${oh}:'(iw-ow)/2+8*sin((t+${start.toFixed(3)})*1.9)':'(ih-oh)/2+6*cos((t+${start.toFixed(3)})*1.4)'`,
  ];
  if (ow !== W || oh !== H) {
    chain.push(`scale=${W}:${H}:flags=lanczos`);
  }
  chain.push("noise=alls=9:allf=t", "setsar=1");
  return chain.join(",");
}

function brollFilter(variant: 1 | 2 | 3 | 4, duration: number, startSec = 0, zoom = 1): string {
  // Continuously panning 720x1280 scene per variant with orthogonal macro-scale horizontal luminance
  // layouts inside y=340..840 (safe from top 12% and bottom 16% zones with +-48/+-50 pan crop).
  const configs: Record<1 | 2 | 3 | 4, { uBias: number; vBias: number; boxes: string[] }> = {
    1: {
      uBias: 158,
      vBias: 92,
      boxes: [
        "drawbox=x=60:y=350:w=290:h=470:color=0x6ad0e0@0.95:t=fill",
        "drawbox=x=380:y=350:w=280:h=470:color=0x0a1c26@0.96:t=fill",
      ],
    },
    2: {
      uBias: 88,
      vBias: 162,
      boxes: [
        "drawbox=x=60:y=350:w=280:h=470:color=0x1e1006@0.96:t=fill",
        "drawbox=x=370:y=350:w=290:h=470:color=0xe4a848@0.95:t=fill",
      ],
    },
    3: {
      uBias: 156,
      vBias: 158,
      boxes: [
        "drawbox=x=60:y=340:w=150:h=240:color=0x18081c@0.96:t=fill",
        "drawbox=x=510:y=340:w=150:h=240:color=0x18081c@0.96:t=fill",
        "drawbox=x=220:y=340:w=280:h=240:color=0xd478c8@0.95:t=fill",
        "drawbox=x=80:y=600:w=260:h=230:color=0xc468b8@0.95:t=fill",
        "drawbox=x=380:y=600:w=260:h=230:color=0x160818@0.96:t=fill",
      ],
    },
    4: {
      uBias: 96,
      vBias: 98,
      boxes: [
        "drawbox=x=60:y=350:w=170:h=470:color=0x68d488@0.95:t=fill",
        "drawbox=x=250:y=350:w=220:h=470:color=0x081a0e@0.96:t=fill",
        "drawbox=x=490:y=350:w=170:h=470:color=0x5cc47c@0.95:t=fill",
        "drawbox=x=140:y=690:w=440:h=130:color=0x90e0a8@0.94:t=fill",
      ],
    },
  };
  const c = configs[variant];
  const z = Number.isFinite(zoom) && zoom > 1 ? zoom : 1;
  const ow = Math.max(2, Math.round(W / z) & ~1);
  const oh = Math.max(2, Math.round(H / z) & ~1);
  const chain = [
    `testsrc2=size=720x1280:rate=${FPS}:duration=${(startSec + duration + 0.1).toFixed(3)}`,
    `trim=start=${startSec.toFixed(3)}:duration=${duration.toFixed(3)}`,
    "setpts=PTS-STARTPTS",
    `lutyuv=y='clip(val*0.20+14,16,68)':u='clip((val*0.45)+(${c.uBias}*0.55),32,224)':v='clip((val*0.45)+(${c.vBias}*0.55),32,224)'`,
    ...c.boxes,
    `crop=${ow}:${oh}:'(iw-ow)/2+22*sin((t+${startSec.toFixed(3)})*0.95+${(variant * 1.4).toFixed(2)})':'(ih-oh)/2+24*cos((t+${startSec.toFixed(3)})*0.75+${(variant * 1.1).toFixed(2)})'`,
  ];
  if (ow !== W || oh !== H) {
    chain.push(`scale=${W}:${H}:flags=lanczos`);
  }
  chain.push("noise=alls=7:allf=t", "setsar=1");
  return chain.join(",");
}

function cleanSpeechAudioFilter(duration: number): string {
  // Speech-cadence pulses (1.0s spoken, 0.35s quiet breath pause) -> clean SNR & -14 LUFS after loudnorm.
  const amp = "if(lt(mod(t,1.35),0.95),0.26,0.002)";
  return [
    `aevalsrc='(${amp})*(0.65*sin(2*PI*210*t)+0.35*sin(2*PI*420*t))':s=48000:c=stereo:d=${duration}`,
    `loudnorm=I=-14:TP=-2.0:LRA=4`,
  ].join(",");
}

function noisyClippedAudioFilter(duration: number): string {
  // Heavy continuous pink hallway noise + hot clipping -> triggers both SNR/noise floor & true-peak gates.
  return [
    `anoisesrc=color=pink:amplitude=0.35:sample_rate=48000:duration=${duration}`,
    `pan=stereo|c0=c0|c1=c0`,
    `volume=12dB`,
    `alimiter=limit=0.98`,
  ].join(",");
}

function runFfmpeg(args: string[], label: string): void {
  const res = Bun.spawnSync(["ffmpeg", "-y", "-v", "error", ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  if (res.exitCode !== 0) {
    throw new Error(`ffmpeg failed (${label}): ${new TextDecoder().decode(res.stderr)}`);
  }
}

async function runFfmpegAsync(args: string[], label: string): Promise<void> {
  const proc = Bun.spawn(["ffmpeg", "-y", "-v", "error", ...args], {
    stdout: "ignore",
    stderr: "pipe",
  });
  const [stderr, exitCode] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
  if (exitCode !== 0) {
    throw new Error(`ffmpeg failed (${label}): ${stderr}`);
  }
}

interface ConcatFixtureOpts {
  outPath: string;
  segments: string[];
  captionMode: "scrim" | "low_contrast" | "none";
  audioMode: "clean" | "noisy";
  totalDuration: number;
  fontFile: string | null;
}

function buildConcatArgs(opts: ConcatFixtureOpts, threadArgs: readonly string[] = []): string[] {
  const n = opts.segments.length;
  const concatInputs = Array.from({ length: n }, (_, i) => `[v${i}]`).join("");
  const segFilters = opts.segments.map((s, i) => `${s}[v${i}]`).join(";");
  const captionY = Math.round(H * 0.62);
  const lowContrastY = Math.round(H * 0.6);
  const boxW = W - 72;
  const postCaption =
    opts.captionMode === "scrim"
      ? `drawbox=x=36:y=${captionY}:w=${boxW}:h=78:color=0x0c0c10@0.84:t=fill,${drawtextBase(opts.fontFile)}:text='Mensagem clara com alto contraste'`
      : opts.captionMode === "low_contrast"
        ? `drawbox=x=36:y=${lowContrastY}:w=${boxW}:h=110:color=0xdecbb5@1.0:t=fill,${drawtextBase(opts.fontFile)}:text='Legenda apagada no fundo claro'`
        : "null";

  const audioGraph =
    opts.audioMode === "noisy"
      ? noisyClippedAudioFilter(opts.totalDuration)
      : cleanSpeechAudioFilter(opts.totalDuration);

  const filterComplex = `${segFilters};${concatInputs}concat=n=${n}:v=1:a=0,${postCaption},format=yuv420p[vout];${audioGraph}[aout]`;

  return [
    ...threadArgs,
    "-filter_complex",
    filterComplex,
    "-map",
    "[vout]",
    "-map",
    "[aout]",
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    "-crf",
    "24",
    "-r",
    String(FPS),
    "-c:a",
    "aac",
    "-b:a",
    "128k",
    "-ar",
    "48000",
    "-ac",
    "2",
    "-t",
    String(opts.totalDuration),
    opts.outPath,
  ];
}

function brollVariantForAsset(assetId: string): 1 | 2 | 3 | 4 {
  const numMatch = /(\d+)/.exec(assetId);
  if (numMatch?.[1]) {
    const n = Number(numMatch[1]);
    if (Number.isSafeInteger(n)) {
      return (((((n - 1) % 4) + 4) % 4) + 1) as 1 | 2 | 3 | 4;
    }
  }
  let hash = 0;
  for (let i = 0; i < assetId.length; i++) hash = (hash * 31 + assetId.charCodeAt(i)) | 0;
  return ((((hash % 4) + 4) % 4) + 1) as 1 | 2 | 3 | 4;
}

const CAPTION_STRIP_RE = /(?:\u034f|[\p{Cf}\p{Cc}\p{Z}\u115f\u1160\u180e\u2800\u3164\uffa0\\])+/gu;
export const INVISIBLE_OR_BLANK_CAPTION_RE =
  /(?:\u034f|(?!\n)[\p{Cc}]|[\p{Cf}\u115f\u1160\u180e\u2800\u3164\uffa0\\])/u;

export function sanitizeCaptionText(raw: string): string {
  return raw.replace(CAPTION_STRIP_RE, " ").replace(/\s+/g, " ").trim().slice(0, 48).trim();
}

function escapeFfmpegDrawtext(raw: string): string {
  if (typeof raw !== "string" || INVISIBLE_OR_BLANK_CAPTION_RE.test(raw)) {
    throw new Error(`Refusing to render blank or invisible caption text: ${JSON.stringify(raw)}`);
  }
  const sanitized = sanitizeCaptionText(raw);
  if (sanitized.length < 2 || !/[\p{L}\p{N}]/u.test(sanitized)) {
    throw new Error(`Refusing to render blank or invisible caption text: ${JSON.stringify(raw)}`);
  }
  return sanitized.replace(/'/g, "’").replace(/:/g, "\\:");
}

function validateRenderPlan(plan: {
  timeline: SonyQaTimelineDraft;
  mediaTargets: Pick<
    SonyQaMediaProbeDraft,
    "integratedLufs" | "truePeakDbtp" | "pauseNoiseFloorDbfs" | "estimatedSnrDb"
  >;
}): SonyQaTimelineDraft["clips"] {
  if (!plan?.timeline || !Array.isArray(plan.timeline.clips) || plan.timeline.clips.length === 0) {
    throw new Error("Refusing to render empty or missing timeline clips");
  }
  if (plan.timeline.clips.length > 200) {
    throw new Error(`Refusing to render oversized timeline (${plan.timeline.clips.length} clips > 200)`);
  }
  const totalDurationMs = plan.timeline.totalDurationMs;
  if (!Number.isFinite(totalDurationMs) || totalDurationMs <= 0 || totalDurationMs > 600_000) {
    throw new Error(`Refusing to render invalid timeline totalDurationMs: ${totalDurationMs}`);
  }
  if (plan.timeline.authorizedZoomReason !== undefined) {
    if (
      typeof plan.timeline.authorizedZoomReason !== "string" ||
      plan.timeline.authorizedZoomReason.trim().length > 200
    ) {
      throw new Error("Refusing to render invalid authorizedZoomReason (>200 chars)");
    }
  }
  for (const c of plan.timeline.clips) {
    if (typeof c.id !== "string" || !c.id.trim() || c.id.trim().length > 56) {
      throw new Error(`Refusing to render invalid clip id: ${JSON.stringify(c.id)}`);
    }
    if (typeof c.assetId !== "string" || !c.assetId.trim() || c.assetId.trim().length > 64) {
      throw new Error(`Refusing to render invalid assetId: ${JSON.stringify(c.assetId)}`);
    }
    if (
      !Number.isFinite(c.startMs) ||
      !Number.isFinite(c.endMs) ||
      c.startMs < 0 ||
      c.endMs <= c.startMs ||
      Math.round(((c.endMs - c.startMs) * FPS) / 1000) < 1
    ) {
      throw new Error(`Refusing to render invalid clip span ${c.startMs}..${c.endMs}`);
    }
    if (
      !Number.isFinite(c.sourceInMs) ||
      !Number.isFinite(c.sourceOutMs) ||
      c.sourceInMs < 0 ||
      c.sourceOutMs <= c.sourceInMs
    ) {
      throw new Error(`Refusing to render invalid clip source span ${c.sourceInMs}..${c.sourceOutMs}`);
    }
    if (!Number.isFinite(c.scale) || c.scale < 1.0 || c.scale > 4.0) {
      throw new Error(`Refusing to render out-of-range clip scale ${c.scale} (must be 1.0..4.0)`);
    }
  }
  const sortedClips = [...plan.timeline.clips].sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  for (let i = 0; i < sortedClips.length; i++) {
    const cur = sortedClips[i];
    if (!cur) continue;
    if (cur.endMs > totalDurationMs) {
      throw new Error(
        `Refusing to render clip ${cur.id} ending past totalDurationMs (${cur.endMs} > ${totalDurationMs})`,
      );
    }
    if (i > 0) {
      const prev = sortedClips[i - 1];
      if (prev && cur.startMs < prev.endMs) {
        throw new Error(`Refusing to render overlapping clips (${prev.id}..${cur.id})`);
      }
    }
  }
  if (!Array.isArray(plan.timeline.captions) || plan.timeline.captions.length > 40) {
    throw new Error("Refusing to render missing or oversized captions array (>40)");
  }
  for (const cap of plan.timeline.captions) {
    if (typeof cap.id !== "string" || !cap.id.trim() || cap.id.trim().length > 56) {
      throw new Error(`Refusing to render invalid caption id: ${JSON.stringify(cap.id)}`);
    }
    if (
      !Number.isFinite(cap.startMs) ||
      !Number.isFinite(cap.endMs) ||
      cap.startMs < 0 ||
      cap.endMs <= cap.startMs ||
      cap.endMs > totalDurationMs
    ) {
      throw new Error(`Refusing to render out-of-bounds caption span ${cap.startMs}..${cap.endMs}`);
    }
    if (!Number.isFinite(cap.wcagContrast) || cap.wcagContrast < 1 || cap.wcagContrast > 21) {
      throw new Error(`Refusing to render invalid caption wcagContrast: ${cap.wcagContrast}`);
    }
    if (typeof cap.text !== "string" || cap.text.length > 120) {
      throw new Error("Refusing to render blank or invisible caption text: oversized or non-string");
    }
    escapeFfmpegDrawtext(cap.text);
  }
  const mt = plan.mediaTargets;
  if (
    !mt ||
    !Number.isFinite(mt.integratedLufs) ||
    mt.integratedLufs < -60 ||
    mt.integratedLufs > 0 ||
    !Number.isFinite(mt.truePeakDbtp) ||
    mt.truePeakDbtp < -30 ||
    mt.truePeakDbtp > 6 ||
    !Number.isFinite(mt.pauseNoiseFloorDbfs) ||
    mt.pauseNoiseFloorDbfs < -100 ||
    mt.pauseNoiseFloorDbfs > 0 ||
    !Number.isFinite(mt.estimatedSnrDb) ||
    mt.estimatedSnrDb < 0 ||
    mt.estimatedSnrDb > 80
  ) {
    throw new Error("Refusing to render invalid mediaTargets");
  }
  return sortedClips;
}

function planAudioFilter(
  duration: number,
  targets: Pick<SonyQaMediaProbeDraft, "integratedLufs" | "truePeakDbtp" | "pauseNoiseFloorDbfs" | "estimatedSnrDb">,
): string {
  if (targets.pauseNoiseFloorDbfs > -32 || targets.estimatedSnrDb < 12 || targets.truePeakDbtp > -0.8) {
    return noisyClippedAudioFilter(duration);
  }
  const amp = "if(lt(mod(t,1.35),0.95),0.26,0.002)";
  const lufs = Math.max(-24, Math.min(-7, targets.integratedLufs)).toFixed(1);
  const tp = Math.max(-6, Math.min(-1, targets.truePeakDbtp)).toFixed(1);
  return [
    `aevalsrc='(${amp})*(0.65*sin(2*PI*210*t)+0.35*sin(2*PI*420*t))':s=48000:c=stereo:d=${duration}`,
    `loudnorm=I=${lufs}:TP=${tp}:LRA=4`,
  ].join(",");
}

/**
 * Renders any structured LLM edit plan (`SonyQaTimelineDraft` + audio targets) into a genuine H.264/AAC MP4
 * so multi-LLM convergence is measured directly on decoded frames and PCM audio.
 */
export function renderPlanToMp4(
  plan: {
    timeline: SonyQaTimelineDraft;
    mediaTargets: Pick<
      SonyQaMediaProbeDraft,
      "integratedLufs" | "truePeakDbtp" | "pauseNoiseFloorDbfs" | "estimatedSnrDb"
    >;
  },
  outPath: string,
): void {
  const sortedClips = validateRenderPlan(plan);
  mkdirSync(dirname(outPath), { recursive: true });
  const fontFile = findFontFile();
  const fontArg = fontFile ? `fontfile=${fontFile}:` : "";
  const totalFrames = Math.max(1, Math.round((plan.timeline.totalDurationMs * FPS) / 1000));
  const totalSec = totalFrames / FPS;
  const hasBrightAroll = plan.timeline.captions.some((c) => c.wcagContrast < 4.5);

  const segments: string[] = [];
  let emittedFrames = 0;
  for (const clip of sortedClips) {
    const clipStartFrame = Math.min(totalFrames - 1, Math.max(emittedFrames, Math.round((clip.startMs * FPS) / 1000)));
    const clipEndFrame = Math.min(totalFrames, Math.max(clipStartFrame + 1, Math.round((clip.endMs * FPS) / 1000)));
    if (clipStartFrame > emittedFrames) {
      const gapFrames = clipStartFrame - emittedFrames;
      segments.push(
        `color=c=black:s=${W}x${H}:r=${FPS}:d=${(gapFrames / FPS + 0.05).toFixed(4)},trim=end_frame=${gapFrames},setpts=PTS-STARTPTS,setsar=1`,
      );
      emittedFrames = clipStartFrame;
    }
    const clipFrames = clipEndFrame - emittedFrames;
    if (clipFrames <= 0) continue;
    const srcFrames = Math.max(1, Math.round(((clip.sourceOutMs - clip.sourceInMs) * FPS) / 1000));
    const activeFrames = Math.min(clipFrames, srcFrames);
    const activeDur = activeFrames / FPS + 0.05;
    const startSec = Math.max(0, clip.sourceInMs / 1000);
    const baseFilter =
      clip.assetKind === "talking_head"
        ? arollFilter({ startSec, duration: activeDur, zoom: clip.scale, brightShirt: hasBrightAroll })
        : brollFilter(brollVariantForAsset(clip.assetId), activeDur, startSec, clip.scale);
    if (activeFrames < clipFrames) {
      const padSec = (clipFrames - activeFrames) / FPS + 0.1;
      segments.push(
        `${baseFilter},trim=end_frame=${activeFrames},setpts=PTS-STARTPTS,tpad=stop_mode=clone:stop_duration=${padSec.toFixed(4)},trim=end_frame=${clipFrames},setpts=PTS-STARTPTS`,
      );
    } else {
      segments.push(`${baseFilter},trim=end_frame=${clipFrames},setpts=PTS-STARTPTS`);
    }
    emittedFrames += clipFrames;
  }
  if (emittedFrames < totalFrames) {
    const tailFrames = totalFrames - emittedFrames;
    segments.push(
      `color=c=black:s=${W}x${H}:r=${FPS}:d=${(tailFrames / FPS + 0.05).toFixed(4)},trim=end_frame=${tailFrames},setpts=PTS-STARTPTS,setsar=1`,
    );
  }

  const captionOps: string[] = [];
  for (const cap of plan.timeline.captions) {
    const s = Math.max(0, cap.startMs / 1000).toFixed(3);
    const e = Math.min(totalSec, Math.max(cap.startMs / 1000 + 0.05, cap.endMs / 1000)).toFixed(3);
    const enable = `enable='between(t,${s},${e})'`;
    const y = cap.overlapsFace ? 48 : cap.overlapsPlatformUi ? Math.round(H * 0.84) : Math.round(H * 0.66);
    const boxY = Math.max(8, y - 24);
    if (cap.wcagContrast < 4.5) {
      captionOps.push(`drawbox=x=36:y=${boxY}:w=${W - 72}:h=110:color=0xdecbb5@1.0:t=fill:${enable}`);
    } else if (cap.hasDarkScrim) {
      captionOps.push(`drawbox=x=36:y=${boxY}:w=${W - 72}:h=78:color=0x0c0c10@0.84:t=fill:${enable}`);
    }
    const safeText = escapeFfmpegDrawtext(cap.text);
    captionOps.push(
      `drawtext=${fontArg}expansion=none:fontsize=26:fontcolor=white:x=(w-text_w)/2:y=${y}:text='${safeText}':${enable}`,
    );
  }
  const postCaption = captionOps.length > 0 ? captionOps.join(",") : "null";

  const n = segments.length;
  const concatInputs = Array.from({ length: n }, (_, i) => `[v${i}]`).join("");
  const segFilters = segments.map((s, i) => `${s}[v${i}]`).join(";");
  const audioGraph = planAudioFilter(totalSec, plan.mediaTargets);
  const filterComplex = `${segFilters};${concatInputs}concat=n=${n}:v=1:a=0,setpts=N/(${FPS}*TB),${postCaption},format=yuv420p[vout];${audioGraph}[aout]`;

  const scriptDir = mkdtempSync(join(tmpdir(), "sony-qa-fc-"));
  try {
    const scriptPath = join(scriptDir, "filter.txt");
    writeFileSync(scriptPath, filterComplex, "utf8");
    runFfmpeg(
      [
        "-filter_complex_script",
        scriptPath,
        "-map",
        "[vout]",
        "-map",
        "[aout]",
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-crf",
        "24",
        "-r",
        String(FPS),
        "-frames:v",
        String(totalFrames),
        "-c:a",
        "aac",
        "-b:a",
        "128k",
        "-ar",
        "48000",
        "-ac",
        "2",
        "-t",
        totalSec.toFixed(6),
        outPath,
      ],
      outPath,
    );
  } finally {
    rmSync(scriptDir, { recursive: true, force: true });
  }
}

type FullFixtureSpec = SonyQaFixtureSpec & {
  segments: string[];
  captionMode: "scrim" | "low_contrast" | "none";
  audioMode: "clean" | "noisy";
  totalDuration: number;
};

function buildFixtureSpecs(dir: string): FullFixtureSpec[] {
  return [
    {
      id: "clean_reference",
      path: join(dir, "clean_reference.mp4"),
      expectedPass: true,
      defectCategory: "reference",
      totalDuration: 12.0,
      captionMode: "scrim",
      audioMode: "clean",
      segments: [brollFilter(1, 3.0, 0), brollFilter(2, 3.0, 3.0), brollFilter(3, 3.0, 6.0), brollFilter(4, 3.0, 9.0)],
    },
    {
      id: "clean_edit",
      path: join(dir, "clean_edit.mp4"),
      expectedPass: true,
      defectCategory: "none",
      totalDuration: 12.6,
      captionMode: "scrim",
      audioMode: "clean",
      segments: [
        arollFilter({ startSec: 0, duration: 2.4, zoom: 1.0 }),
        brollFilter(1, 2.2, 0),
        arollFilter({ startSec: 4.6, duration: 2.2, zoom: 1.0 }),
        brollFilter(2, 2.0, 0),
        brollFilter(3, 1.8, 0),
        brollFilter(4, 2.0, 0),
      ],
    },
    {
      id: "clean_protocolar_ref",
      path: join(dir, "clean_protocolar_ref.mp4"),
      expectedPass: true,
      defectCategory: "protocolar_reference",
      totalDuration: 14.0,
      captionMode: "scrim",
      audioMode: "clean",
      segments: [
        arollFilter({ startSec: 0, duration: 3.5, zoom: 1.0 }),
        arollFilter({ startSec: 3.5, duration: 3.0, zoom: 1.12 }),
        brollFilter(1, 2.5, 0),
        arollFilter({ startSec: 9.0, duration: 3.0, zoom: 1.0 }),
        brollFilter(2, 2.0, 0),
      ],
    },
    {
      id: "defect_punch_in_spam",
      path: join(dir, "defect_punch_in_spam.mp4"),
      expectedPass: false,
      defectCategory: "punch_in_zoom_oscillation",
      totalDuration: 12.0,
      captionMode: "scrim",
      audioMode: "clean",
      segments: [
        arollFilter({ startSec: 0, duration: 2.0, zoom: 1.0 }),
        arollFilter({ startSec: 2.0, duration: 2.0, zoom: 1.28 }),
        arollFilter({ startSec: 4.0, duration: 2.0, zoom: 1.0 }),
        arollFilter({ startSec: 6.0, duration: 2.0, zoom: 1.28 }),
        arollFilter({ startSec: 8.0, duration: 2.0, zoom: 1.0 }),
        arollFilter({ startSec: 10.0, duration: 2.0, zoom: 1.28 }),
      ],
    },
    {
      id: "defect_micro_flash",
      path: join(dir, "defect_micro_flash.mp4"),
      expectedPass: false,
      defectCategory: "micro_flash_cuts",
      totalDuration: 12.0,
      captionMode: "scrim",
      audioMode: "clean",
      segments: [
        arollFilter({ startSec: 0, duration: 2.5, zoom: 1.0 }),
        brollFilter(1, 2.0, 0),
        arollFilter({ startSec: 4.5, duration: 0.4, zoom: 1.0 }), // < 1.0s accidental face return
        brollFilter(2, 2.2, 0),
        brollFilter(3, 0.45, 0), // < 0.8s micro B-roll cut
        arollFilter({ startSec: 7.55, duration: 4.45, zoom: 1.0 }),
      ],
    },
    {
      id: "defect_duplicate_broll",
      path: join(dir, "defect_duplicate_broll.mp4"),
      expectedPass: false,
      defectCategory: "duplicate_broll_reuse",
      totalDuration: 12.0,
      captionMode: "scrim",
      audioMode: "clean",
      segments: [
        arollFilter({ startSec: 0, duration: 2.0, zoom: 1.0 }),
        brollFilter(1, 2.0, 0),
        arollFilter({ startSec: 4.0, duration: 2.0, zoom: 1.0 }),
        brollFilter(1, 2.0, 0),
        arollFilter({ startSec: 8.0, duration: 2.0, zoom: 1.0 }),
        brollFilter(1, 2.0, 0),
      ],
    },
    {
      id: "defect_static_stretch",
      path: join(dir, "defect_static_stretch.mp4"),
      expectedPass: false,
      defectCategory: "static_talking_stretch",
      totalDuration: 12.0,
      captionMode: "scrim",
      audioMode: "clean",
      segments: [arollFilter({ startSec: 0, duration: 10.2, zoom: 1.0 }), brollFilter(1, 1.8, 0)],
    },
    {
      id: "defect_low_contrast_caption",
      path: join(dir, "defect_low_contrast_caption.mp4"),
      expectedPass: false,
      defectCategory: "low_subtitle_contrast",
      totalDuration: 12.0,
      captionMode: "low_contrast",
      audioMode: "clean",
      segments: [
        arollFilter({ startSec: 0, duration: 2.4, zoom: 1.0, brightShirt: true }),
        brollFilter(1, 2.0, 0),
        arollFilter({ startSec: 4.4, duration: 2.4, zoom: 1.0, brightShirt: true }),
        brollFilter(2, 2.0, 0),
        arollFilter({ startSec: 8.8, duration: 3.2, zoom: 1.0, brightShirt: true }),
      ],
    },
    {
      id: "defect_bad_audio",
      path: join(dir, "defect_bad_audio.mp4"),
      expectedPass: false,
      defectCategory: "audio_noise_clipping",
      totalDuration: 12.0,
      captionMode: "scrim",
      audioMode: "noisy",
      segments: [
        arollFilter({ startSec: 0, duration: 2.4, zoom: 1.0 }),
        brollFilter(1, 2.2, 0),
        arollFilter({ startSec: 4.6, duration: 2.4, zoom: 1.0 }),
        brollFilter(2, 2.5, 0),
        brollFilter(3, 2.5, 0),
      ],
    },
    {
      id: "defect_black_freeze",
      path: join(dir, "defect_black_freeze.mp4"),
      expectedPass: false,
      defectCategory: "black_and_freeze_frames",
      totalDuration: 12.0,
      captionMode: "scrim",
      audioMode: "clean",
      segments: [
        arollFilter({ startSec: 0, duration: 3.0, zoom: 1.0 }),
        `color=c=black:size=${W}x${H}:rate=${FPS}:duration=0.6,setsar=1`,
        brollFilter(1, 2.4, 0),
        `${arollFilter({ startSec: 0, duration: 1.8, zoom: 1.0 })},trim=start=0:duration=0.04,tpad=stop_mode=clone:stop_duration=1.76,trim=duration=1.8,setpts=PTS-STARTPTS`,
        arollFilter({ startSec: 7.8, duration: 4.2, zoom: 1.0 }),
      ],
    },
  ];
}

/**
 * Generates all 10 real H.264/AAC vertical test fixtures inside `dir` using a bounded parallel `Bun.spawn` pool
 * (`-threads 2` per ffmpeg process so multi-core CPU saturation stays smooth without oversubscription).
 */
export async function generateSonyQaMediaFixturesAsync(
  dir: string,
  opts: { concurrency?: number } = {},
): Promise<SonyQaFixtureSpec[]> {
  mkdirSync(dir, { recursive: true });
  const fontFile = findFontFile();
  const specs = buildFixtureSpecs(dir);
  const conc = Math.min(specs.length, Math.max(1, opts.concurrency ?? Math.max(2, cpus().length)));
  const threadArgs = conc > 1 ? ["-threads", "2"] : [];
  let cursor = 0;
  await Promise.all(
    Array.from({ length: conc }, async () => {
      while (cursor < specs.length) {
        const s = specs[cursor++] as FullFixtureSpec;
        const args = buildConcatArgs(
          {
            outPath: s.path,
            segments: s.segments,
            captionMode: s.captionMode,
            audioMode: s.audioMode,
            totalDuration: s.totalDuration,
            fontFile,
          },
          threadArgs,
        );
        await runFfmpegAsync(args, s.path);
      }
    }),
  );

  return specs.map(({ id, path, expectedPass, defectCategory }) => ({
    id,
    path,
    expectedPass,
    defectCategory,
  }));
}

/**
 * Generates 10 real H.264/AAC vertical test fixtures inside `dir` (overwriting cleanly).
 * Runs all 10 encodes in parallel via a single worker subprocess to preserve the synchronous return type.
 */
export function generateSonyQaMediaFixtures(dir: string): SonyQaFixtureSpec[] {
  mkdirSync(dir, { recursive: true });
  const specs = buildFixtureSpecs(dir);
  const selfPath = fileURLToPath(import.meta.url);
  const res = Bun.spawnSync([process.execPath, selfPath, "--generate", dir], {
    stdout: "ignore",
    stderr: "pipe",
  });
  if (res.exitCode !== 0) {
    throw new Error(`parallel fixture generation failed: ${new TextDecoder().decode(res.stderr)}`);
  }
  return specs.map(({ id, path, expectedPass, defectCategory }) => ({
    id,
    path,
    expectedPass,
    defectCategory,
  }));
}

if (import.meta.main && process.argv[2] === "--generate" && process.argv[3]) {
  await generateSonyQaMediaFixturesAsync(process.argv[3]);
}
