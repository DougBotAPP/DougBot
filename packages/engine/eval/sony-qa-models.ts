/**
 * Headless multi-LLM runner for `sony-qa.ts --models`.
 * Invokes installed host CLIs (`claude`, `codex`, `agy`, `opencode`) without relying on API env vars
 * and extracts structured JSON responses reliably across providers.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  SonyQaCaptionDraft,
  SonyQaMediaProbeDraft,
  SonyQaReferenceDraft,
  SonyQaTimelineClipDraft,
  SonyQaTimelineDraft,
} from "./sony-qa-cases";
import { INVISIBLE_OR_BLANK_CAPTION_RE, sanitizeCaptionText } from "./sony-qa-fixtures";

export type HeadlessModelFamily = "claude" | "codex" | "agy" | "opencode";

export interface HeadlessModelTarget {
  id: string;
  family: HeadlessModelFamily;
  model: string;
  effort?: string;
}

export interface HeadlessModelResult<T = unknown> {
  targetId: string;
  family: HeadlessModelFamily;
  model: string;
  ok: boolean;
  durationMs: number;
  data?: T;
  rawText?: string;
  error?: string;
}

/** Extracts the outermost JSON value from raw text, fenced markdown blocks, or CLI envelopes. */
export function extractJsonValue<T = unknown>(text: string): T | null {
  const trimmed = text.trim();
  if (!trimmed) return null;

  try {
    const direct = JSON.parse(trimmed) as Record<string, unknown> | unknown[];
    if (direct && !Array.isArray(direct) && typeof direct === "object") {
      if (
        typeof direct.result === "string" &&
        (direct.type === "result" || "total_cost_usd" in direct || "session_id" in direct)
      ) {
        const inner = extractJsonValue<T>(direct.result);
        if (inner !== null) return inner;
      }
      if (typeof direct.response === "string" && ("status" in direct || "conversation_id" in direct)) {
        const inner = extractJsonValue<T>(direct.response);
        if (inner !== null) return inner;
      }
    }
    return direct as T;
  } catch {
    // Handle NDJSON event streams (e.g. `opencode run --format json`)
    const lines = trimmed
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.startsWith("{"));
    if (lines.length > 1) {
      let combinedText = "";
      for (const line of lines) {
        try {
          const ev = JSON.parse(line) as { type?: string; part?: { text?: string }; response?: string };
          if (ev.type === "text" && typeof ev.part?.text === "string") {
            combinedText += ev.part.text;
          } else if (typeof ev.response === "string") {
            combinedText += ev.response;
          }
        } catch {
          // ignore non-json line
        }
      }
      if (combinedText.trim()) {
        const inner = extractJsonValue<T>(combinedText);
        if (inner !== null) return inner;
      }
    }
  }

  const fenceMatch = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  if (fenceMatch?.[1]) {
    const inner = extractJsonValue<T>(fenceMatch[1]);
    if (inner !== null) return inner;
  }

  const startIdx = trimmed.indexOf("{");
  if (startIdx >= 0) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = startIdx; i < trimmed.length; i++) {
      const ch = trimmed[i];
      if (!ch) continue;
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === "\\" && inString) {
        escaped = true;
        continue;
      }
      if (ch === '"') {
        inString = !inString;
        continue;
      }
      if (!inString) {
        if (ch === "{") depth++;
        else if (ch === "}") {
          depth--;
          if (depth === 0) {
            const candidate = trimmed.slice(startIdx, i + 1);
            try {
              return JSON.parse(candidate) as T;
            } catch {
              break;
            }
          }
        }
      }
    }
  }
  return null;
}

export function isCliAvailable(family: HeadlessModelFamily): boolean {
  return Boolean(Bun.which(family));
}

export async function runHeadlessModelJson<T = unknown>(
  target: HeadlessModelTarget,
  prompt: string,
  timeoutMs = 90_000,
): Promise<HeadlessModelResult<T>> {
  const started = performance.now();
  if (!isCliAvailable(target.family)) {
    return {
      targetId: target.id,
      family: target.family,
      model: target.model,
      ok: false,
      durationMs: 0,
      error: `CLI binary not found: ${target.family}`,
    };
  }

  const scratchDir = mkdtempSync(join(tmpdir(), "sony-qa-model-"));
  const codexOut = join(scratchDir, "codex-last.txt");

  try {
    let args: string[];
    if (target.family === "claude") {
      args = [
        "claude",
        "-p",
        "--model",
        target.model,
        ...(target.effort ? ["--effort", target.effort] : []),
        "--no-session-persistence",
        "--output-format",
        "json",
        "--setting-sources",
        "",
        "--tools",
        "",
        "--",
        prompt,
      ];
    } else if (target.family === "codex") {
      args = [
        "codex",
        "exec",
        "-m",
        target.model,
        "--ephemeral",
        "-s",
        "read-only",
        "--skip-git-repo-check",
        "-C",
        scratchDir,
        ...(target.effort ? ["-c", `model_reasoning_effort="${target.effort}"`] : []),
        "-o",
        codexOut,
        prompt,
      ];
    } else if (target.family === "opencode") {
      args = ["opencode", "run", "--model", target.model, "--format", "default", "--", prompt];
    } else {
      args = [
        "agy",
        "--model",
        target.model,
        ...(target.effort ? ["--effort", target.effort] : []),
        "--output-format",
        "json",
        "--disable-slash-commands",
        `--prompt=${prompt}`,
      ];
    }

    const proc = Bun.spawn(args, {
      cwd: scratchDir,
      stdout: "pipe",
      stderr: "pipe",
      stdin: "ignore",
    });

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      proc.kill("SIGKILL");
    }, timeoutMs);

    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]).finally(() => clearTimeout(timer));

    const durationMs = Math.round(performance.now() - started);
    if (timedOut) {
      return {
        targetId: target.id,
        family: target.family,
        model: target.model,
        ok: false,
        durationMs,
        error: `Timed out after ${timeoutMs}ms`,
      };
    }

    let rawText = stdout;
    if (target.family === "codex") {
      try {
        const lastMsg = readFileSync(codexOut, "utf8");
        if (lastMsg.trim()) rawText = lastMsg;
      } catch {
        // fallback to stdout
      }
    }

    if (exitCode !== 0 && !rawText.trim()) {
      return {
        targetId: target.id,
        family: target.family,
        model: target.model,
        ok: false,
        durationMs,
        error: `exit=${exitCode}: ${stderr.slice(-600)}`,
      };
    }

    const parsed = extractJsonValue<T>(rawText);
    if (parsed === null) {
      return {
        targetId: target.id,
        family: target.family,
        model: target.model,
        ok: false,
        durationMs,
        rawText: rawText.slice(0, 600),
        error: `Failed to parse JSON from response (exit=${exitCode}): ${stderr.slice(0, 200)}`,
      };
    }

    return {
      targetId: target.id,
      family: target.family,
      model: target.model,
      ok: true,
      durationMs,
      data: parsed,
    };
  } finally {
    rmSync(scratchDir, { recursive: true, force: true });
  }
}

export interface AvailableAssetSummary {
  id: string;
  kind: "talking_head" | "broll_video" | "photo";
  durationMs: number;
  label: string;
}

export interface ParsedModelEditPlan {
  timeline: SonyQaTimelineDraft;
  mediaTargets: Pick<
    SonyQaMediaProbeDraft,
    | "integratedLufs"
    | "truePeakDbtp"
    | "pauseNoiseFloorDbfs"
    | "estimatedSnrDb"
    | "usedSynthesizedSfx"
    | "availableBrollAssets"
  >;
  notes?: string;
}

/** Builds a structured edit-plan prompt (incorporating QA gate failure feedback on retries). */
export function buildEditPlanPrompt(
  reference: SonyQaReferenceDraft,
  availableAssets: AvailableAssetSummary[],
  previousFailures?: string[],
): string {
  const feedbackBlock = previousFailures?.length
    ? `\nPREVIOUS DRAFT FAILED DETERMINISTIC QA WITH THESE EXACT ERRORS (fix every single one):\n${previousFailures.map((f, i) => `${i + 1}. ${f}`).join("\n")}\n`
    : "";

  return `You are a lead video editor building an exact NLE JSON edit plan for a 15-24s 9:16 vertical reel (1080x1920 @ 30fps).

REFERENCE CONTRACT (measured directly from reference video):
${JSON.stringify(reference, null, 2)}

AVAILABLE ASSETS:
${JSON.stringify(availableAssets, null, 2)}
${feedbackBlock}
STRICT RULES:
1. Respect reference zoom rules strictly:
   - If allowPunchInZoom is false: EVERY clip scale MUST be 1.0 (zero punch-ins).
   - If allowPunchInZoom is true: keep scale <= punchInMaxRatio and space any talking-head zoom changes cleanly (>= ${reference.minPunchInGapMs ?? 4500}ms apart, never back-to-back A-B-A spam).
2. Avoid micro-flash cuts (<800ms B-roll insert or <1000ms talking-head return) and never leave >7000ms static talking-head unbroken.
3. Vary B-roll clips across AVAILABLE ASSETS instead of repeating one asset unnecessarily; ONLY use assetIds and matching assetKinds from AVAILABLE ASSETS and keep sourceInMs < sourceOutMs <= asset.durationMs with sourceOutMs - sourceInMs equal to endMs - startMs (or strictly within 0.5x..2.0x of clip duration).
4. Provide explicit captions (3 to 40 captions covering >= 60% of total duration, each >= 300ms and strictly within [0, totalDurationMs]), <= ${reference.captionMaxLineCount} lines each, WCAG contrast >= 4.5 (with hasDarkScrim=true on light areas), zero overlap with face or platform UI.
5. Provide explicit audioPlan: real recorded audio only (usedSynthesizedSfx: false), integratedLufs ~ ${reference.targetLufs}, truePeakDbtp <= ${reference.maxTruePeakDbtp}, denoised speech pause floor <= -45 dBFS & SNR >= 20 dB.
6. Keep contiguous clips >= 12000ms total with startMs matching prior endMs starting at 0ms, starting on talking_head and keeping >= 40% talking_head screen time.

Reply ONLY with valid JSON matching this schema (no prose):
{
  "clips": [
    {
      "id": "clip-0",
      "track": "aroll" | "broll",
      "assetId": "...",
      "assetKind": "talking_head" | "broll_video" | "photo",
      "startMs": 0,
      "endMs": 2400,
      "sourceInMs": 0,
      "sourceOutMs": 2400,
      "scale": 1.0
    }
  ],
  "captions": [
    {
      "id": "cap-0",
      "startMs": 0,
      "endMs": 2400,
      "text": "Short crisp caption",
      "lineCount": 1,
      "wcagContrast": 8.5,
      "overlapsFace": false,
      "overlapsPlatformUi": false,
      "hasDarkScrim": true
    }
  ],
  "audioPlan": {
    "integratedLufs": -14.0,
    "truePeakDbtp": -1.5,
    "pauseNoiseFloorDbfs": -49,
    "estimatedSnrDb": 26,
    "usedSynthesizedSfx": false
  },
  "authorizedZoomReason": "optional note"
}`;
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function mergedIntervalSpanMs(intervals: Array<{ startMs: number; endMs: number }>, maxMs: number): number {
  const clamped = intervals
    .map((it) => ({ startMs: Math.max(0, it.startMs), endMs: Math.min(maxMs, it.endMs) }))
    .filter((it) => it.endMs > it.startMs)
    .sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  let total = 0;
  let curStart = -1;
  let curEnd = -1;
  for (const it of clamped) {
    if (curEnd < 0) {
      curStart = it.startMs;
      curEnd = it.endMs;
    } else if (it.startMs <= curEnd) {
      curEnd = Math.max(curEnd, it.endMs);
    } else {
      total += curEnd - curStart;
      curStart = it.startMs;
      curEnd = it.endMs;
    }
  }
  if (curEnd >= 0) total += curEnd - curStart;
  return total;
}

/** Validates and normalizes a model's JSON edit plan into typed timeline & audio drafts. */
export function parseTimelineDraftFromModel(
  raw: unknown,
  style: SonyQaReferenceDraft["mood"],
  availableBrollAssets: number,
  allowedAssets?: readonly AvailableAssetSummary[],
): ParsedModelEditPlan | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  if (!Array.isArray(obj.clips) || obj.clips.length === 0 || obj.clips.length > 200) return null;

  const assetMap = allowedAssets ? new Map(allowedAssets.map((a) => [a.id, a])) : null;
  const clips: SonyQaTimelineClipDraft[] = [];
  for (let i = 0; i < obj.clips.length; i++) {
    const c = obj.clips[i] as Record<string, unknown>;
    if (!c || typeof c !== "object") return null;
    if (c.id !== undefined && (typeof c.id !== "string" || !c.id.trim() || c.id.trim().length > 56)) return null;
    const startMs = finiteNumber(c.startMs);
    const endMs = finiteNumber(c.endMs);
    if (startMs === null || endMs === null || startMs < 0 || endMs <= startMs) return null;
    const assetKind =
      c.assetKind === "broll_video" || c.assetKind === "photo" || c.assetKind === "kinetic_type"
        ? c.assetKind
        : c.assetKind === "talking_head"
          ? "talking_head"
          : null;
    if (!assetKind) return null;
    if (typeof c.assetId !== "string" || !c.assetId.trim() || c.assetId.trim().length > 64) return null;
    const assetId = c.assetId.trim();

    let sourceInMs = 0;
    if (c.sourceInMs !== undefined) {
      const sin = finiteNumber(c.sourceInMs);
      if (sin === null) return null;
      sourceInMs = Math.round(sin);
    }
    let sourceOutMs = Math.round(sourceInMs + (endMs - startMs));
    if (c.sourceOutMs !== undefined) {
      const sout = finiteNumber(c.sourceOutMs);
      if (sout === null) return null;
      sourceOutMs = Math.round(sout);
    }
    if (sourceInMs < 0 || sourceOutMs <= sourceInMs) return null;
    const clipDur = Math.round(endMs - startMs);
    const srcDur = sourceOutMs - sourceInMs;
    if (
      clipDur < 100 ||
      srcDur < Math.max(250, Math.round(clipDur * 0.5)) ||
      srcDur > Math.max(500, Math.round(clipDur * 2.0))
    ) {
      return null;
    }

    if (assetMap) {
      const asset = assetMap.get(assetId);
      if (!asset || asset.kind !== assetKind || sourceOutMs > asset.durationMs) return null;
    }

    let scale = 1.0;
    if (c.scale !== undefined) {
      const s = finiteNumber(c.scale);
      if (s === null || s < 1.0 || s > 4.0) return null;
      scale = s;
    }

    const track =
      c.track === "broll" || c.track === "graphic" ? c.track : assetKind === "talking_head" ? "aroll" : "broll";
    clips.push({
      id: typeof c.id === "string" ? c.id.trim() : `clip-${i}`,
      track,
      assetId,
      assetKind,
      startMs: Math.round(startMs),
      endMs: Math.round(endMs),
      sourceInMs,
      sourceOutMs,
      scale,
      ...(c.isKineticBeat === true ? { isKineticBeat: true } : {}),
    });
  }

  if (!Array.isArray(obj.captions) || obj.captions.length === 0 || obj.captions.length > 40) return null;
  const captions: SonyQaCaptionDraft[] = [];
  for (let i = 0; i < obj.captions.length; i++) {
    const cap = obj.captions[i] as Record<string, unknown>;
    if (!cap || typeof cap !== "object") return null;
    if (cap.id !== undefined && (typeof cap.id !== "string" || !cap.id.trim() || cap.id.trim().length > 56)) {
      return null;
    }
    const cStart = finiteNumber(cap.startMs);
    const cEnd = finiteNumber(cap.endMs);
    const wcag = finiteNumber(cap.wcagContrast);
    if (cStart === null || cEnd === null || wcag === null) return null;
    if (cStart < 0 || cEnd <= cStart || cEnd - cStart < 300 || wcag < 1 || wcag > 21) return null;
    if (typeof cap.text !== "string" || cap.text.length > 120) return null;
    if (INVISIBLE_OR_BLANK_CAPTION_RE.test(cap.text)) return null;
    const cleanText = sanitizeCaptionText(cap.text);
    if (cleanText.length < 2 || !/[\p{L}\p{N}]/u.test(cleanText)) return null;

    let lineCount = 1;
    if (cap.lineCount !== undefined) {
      const lc = finiteNumber(cap.lineCount);
      if (lc === null || !Number.isInteger(lc) || lc < 1 || lc > 6) return null;
      lineCount = lc;
    }

    captions.push({
      id: typeof cap.id === "string" ? cap.id.trim() : `cap-${i}`,
      startMs: Math.round(cStart),
      endMs: Math.round(cEnd),
      text: cleanText,
      lineCount,
      wcagContrast: wcag,
      overlapsFace: cap.overlapsFace === true,
      overlapsPlatformUi: cap.overlapsPlatformUi === true,
      hasDarkScrim: typeof cap.hasDarkScrim === "boolean" ? cap.hasDarkScrim : true,
    });
  }

  if (!obj.audioPlan || typeof obj.audioPlan !== "object" || Array.isArray(obj.audioPlan)) return null;
  const audio = obj.audioPlan as Record<string, unknown>;
  const integratedLufs = finiteNumber(audio.integratedLufs);
  const truePeakDbtp = finiteNumber(audio.truePeakDbtp);
  const pauseNoiseFloorDbfs = finiteNumber(audio.pauseNoiseFloorDbfs);
  const estimatedSnrDb = finiteNumber(audio.estimatedSnrDb);
  if (
    integratedLufs === null ||
    truePeakDbtp === null ||
    pauseNoiseFloorDbfs === null ||
    estimatedSnrDb === null ||
    integratedLufs < -60 ||
    integratedLufs > 0 ||
    truePeakDbtp < -30 ||
    truePeakDbtp > 6 ||
    pauseNoiseFloorDbfs < -100 ||
    pauseNoiseFloorDbfs > 0 ||
    estimatedSnrDb < 0 ||
    estimatedSnrDb > 80 ||
    typeof audio.usedSynthesizedSfx !== "boolean"
  ) {
    return null;
  }

  const sortedClips = [...clips].sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  const totalDurationMs = sortedClips.reduce((max, c) => Math.max(max, c.endMs), 0);
  if (totalDurationMs > 600_000) return null;
  for (let i = 1; i < sortedClips.length; i++) {
    const prev = sortedClips[i - 1] as SonyQaTimelineClipDraft;
    const next = sortedClips[i] as SonyQaTimelineClipDraft;
    if (next.startMs < prev.endMs) return null;
    if (allowedAssets && next.startMs - prev.endMs > 250) return null;
  }

  const sortedCaptions = [...captions].sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  for (let i = 0; i < sortedCaptions.length; i++) {
    const cur = sortedCaptions[i] as SonyQaCaptionDraft;
    if (cur.startMs >= totalDurationMs || cur.endMs > totalDurationMs) return null;
    if (i > 0) {
      const prev = sortedCaptions[i - 1] as SonyQaCaptionDraft;
      if (cur.startMs < prev.endMs - 100) return null;
    }
  }

  if (allowedAssets) {
    const firstClip = sortedClips[0];
    if (!firstClip || totalDurationMs < 10_000 || firstClip.startMs !== 0 || sortedCaptions.length < 3) return null;
    const mergedSpanMs = mergedIntervalSpanMs(sortedCaptions, totalDurationMs);
    if (mergedSpanMs < totalDurationMs * 0.6) return null;
  }

  let authorizedZoomReason: string | undefined;
  if (obj.authorizedZoomReason !== undefined) {
    if (typeof obj.authorizedZoomReason !== "string") return null;
    const trimmed = obj.authorizedZoomReason.trim();
    if (trimmed.length > 200) return null;
    if (trimmed.length > 0) authorizedZoomReason = trimmed;
  }

  return {
    timeline: {
      style,
      totalDurationMs,
      clips: sortedClips,
      captions: sortedCaptions,
      ...(authorizedZoomReason ? { authorizedZoomReason } : {}),
    },
    mediaTargets: {
      integratedLufs,
      truePeakDbtp,
      pauseNoiseFloorDbfs,
      estimatedSnrDb,
      usedSynthesizedSfx: audio.usedSynthesizedSfx,
      availableBrollAssets,
    },
  };
}
