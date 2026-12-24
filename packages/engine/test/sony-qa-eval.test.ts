import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFfmpegVideoMeasurer } from "@dougbot/adapters";
import { generateSonyQaSyntheticCases, type SonyQaDefectFamily, type SonyQaReferenceMood } from "../eval/sony-qa-cases";
import { renderPlanToMp4 } from "../eval/sony-qa-fixtures";
import { extractJsonValue, parseTimelineDraftFromModel } from "../eval/sony-qa-models";
import { formatSonyQaMarkdown, type SonyQaCaseVerdict, summarizeDeterministicEval } from "../eval/sony-qa-report";

// A machine without FFmpeg skips the tests that render a real video, as the other FFmpeg tests do.
const ffmpeg = Bun.which("ffmpeg") && Bun.which("ffprobe");

describe("SONY QA standalone evaluation helpers", () => {
  test("generateSonyQaSyntheticCases produces 560 balanced deterministic cases (435 defective + 125 valid)", () => {
    const cases = generateSonyQaSyntheticCases();
    expect(cases).toHaveLength(560);

    const defective = cases.filter((c) => !c.expectedPass);
    const valid = cases.filter((c) => c.expectedPass);
    expect(defective).toHaveLength(435);
    expect(valid).toHaveLength(125);

    const families = new Set<SonyQaDefectFamily>(defective.map((c) => c.defectFamily));
    expect(families).toEqual(
      new Set<SonyQaDefectFamily>([
        "unmotivated_punch_in",
        "aba_zoom_oscillation",
        "micro_broll_cut",
        "short_face_return",
        "duplicate_broll_reuse",
        "static_talking_stretch",
        "low_caption_contrast",
        "audio_mix_violation",
        "reference_mismatch",
        "stream_or_timeline_integrity",
      ]),
    );

    const moods = new Set<SonyQaReferenceMood>(valid.map((c) => c.timeline.style));
    expect(moods).toEqual(
      new Set<SonyQaReferenceMood>([
        "calm_steady",
        "editorial_mixed",
        "energetic_kinetic",
        "kinetic_typography",
        "protocolar_spaced_punch_in",
      ]),
    );

    const protoValid = valid.find((c) => c.timeline.style === "protocolar_spaced_punch_in");
    expect(protoValid?.reference.allowPunchInZoom).toBe(true);
    expect(protoValid?.reference.punchInScale).toBe(1.12);
    expect(protoValid?.timeline.clips.some((clip) => clip.scale > 1.05)).toBe(true);
  });

  test("extractJsonValue handles raw JSON, fenced markdown, Claude/Agy envelopes, and OpenCode NDJSON", () => {
    expect(extractJsonValue<{ ok: boolean }>('{"ok":true}')).toEqual({ ok: true });

    const fenced = 'Here is the plan:\n```json\n{"clips":[{"id":"c1"}],"note":"clean"}\n```';
    expect(extractJsonValue<{ clips: unknown[]; note: string }>(fenced)).toEqual({
      clips: [{ id: "c1" }],
      note: "clean",
    });

    const claudeEnvelope = JSON.stringify({
      type: "result",
      total_cost_usd: 0.01,
      result: '```json\n{"status":"claude-ok","count":3}\n```',
    });
    expect(extractJsonValue<{ status: string; count: number }>(claudeEnvelope)).toEqual({
      status: "claude-ok",
      count: 3,
    });

    const agyEnvelope = JSON.stringify({
      status: "success",
      conversation_id: "conv-1",
      response: '{"status":"agy-ok","count":5}',
    });
    expect(extractJsonValue<{ status: string; count: number }>(agyEnvelope)).toEqual({
      status: "agy-ok",
      count: 5,
    });

    const opencodeNdjson = [
      JSON.stringify({ type: "step_start", timestamp: 1 }),
      JSON.stringify({ type: "text", part: { text: '```json\n{"status":"opencode-' } }),
      JSON.stringify({ type: "text", part: { text: 'ok","count":7}\n```' } }),
      JSON.stringify({ type: "step_finish", reason: "stop" }),
    ].join("\n");
    expect(extractJsonValue<{ status: string; count: number }>(opencodeNdjson)).toEqual({
      status: "opencode-ok",
      count: 7,
    });

    expect(extractJsonValue("no json payload here")).toBeNull();
  });

  test("parseTimelineDraftFromModel normalizes valid drafts and rejects empty or inverted clips", () => {
    expect(parseTimelineDraftFromModel(null, "calm_steady", 4)).toBeNull();
    expect(parseTimelineDraftFromModel({ clips: [] }, "calm_steady", 4)).toBeNull();
    expect(
      parseTimelineDraftFromModel(
        { clips: [{ id: "bad", startMs: 2000, endMs: 1000, assetKind: "talking_head" }] },
        "calm_steady",
        4,
      ),
    ).toBeNull();

    const parsed = parseTimelineDraftFromModel(
      {
        clips: [
          {
            startMs: 0,
            endMs: 2400,
            assetKind: "talking_head",
            assetId: "aroll-1",
          },
          {
            track: "broll",
            startMs: 2400,
            endMs: 4900,
            assetKind: "broll_video",
            assetId: "broll-2",
            scale: 1,
          },
        ],
        captions: [
          {
            startMs: 0,
            endMs: 2400,
            text: "Ponto chave",
            lineCount: 1,
            wcagContrast: 9.1,
          },
        ],
        audioPlan: {
          integratedLufs: -14.2,
          truePeakDbtp: -1.6,
          pauseNoiseFloorDbfs: -50,
          estimatedSnrDb: 26,
          usedSynthesizedSfx: false,
        },
        authorizedZoomReason: "No zoom needed",
      },
      "calm_steady",
      6,
    );

    expect(parsed).not.toBeNull();
    expect(parsed?.timeline.totalDurationMs).toBe(4900);
    expect(parsed?.timeline.clips[0]?.id).toBe("clip-0");
    expect(parsed?.timeline.clips[0]?.track).toBe("aroll");
    expect(parsed?.timeline.clips[0]?.scale).toBe(1);
    expect(parsed?.timeline.captions[0]?.hasDarkScrim).toBe(true);
    expect(parsed?.mediaTargets.availableBrollAssets).toBe(6);
    expect(parsed?.mediaTargets.usedSynthesizedSfx).toBe(false);

    // Reject missing audioPlan, missing captions, or nonexistent assetId when allowedAssets are provided.
    const validAssets = [
      { id: "aroll-main", kind: "talking_head" as const, durationMs: 20_000, label: "Main" },
      { id: "broll-1", kind: "broll_video" as const, durationMs: 8_000, label: "B1" },
    ];
    const validAudio = {
      integratedLufs: -14,
      truePeakDbtp: -1.5,
      pauseNoiseFloorDbfs: -49,
      estimatedSnrDb: 26,
      usedSynthesizedSfx: false,
    };
    const validCaptions = [
      { startMs: 0, endMs: 4000, text: "First caption", wcagContrast: 8 },
      { startMs: 4000, endMs: 8000, text: "Second caption", wcagContrast: 8 },
      { startMs: 8000, endMs: 12_000, text: "Third caption", wcagContrast: 8 },
    ];
    const validClips = [
      { startMs: 0, endMs: 6000, assetKind: "talking_head", assetId: "aroll-main" },
      { startMs: 6000, endMs: 12_000, assetKind: "broll_video", assetId: "broll-1" },
    ];

    expect(
      parseTimelineDraftFromModel(
        {
          clips: [{ startMs: 0, endMs: 12_000, assetKind: "talking_head", assetId: "aroll-main" }],
          captions: [{ startMs: 0, endMs: 12_000, text: "Ok", wcagContrast: 8 }],
        },
        "calm_steady",
        1,
      ),
    ).toBeNull();
    expect(
      parseTimelineDraftFromModel(
        {
          clips: [{ startMs: 0, endMs: 12_000, assetKind: "talking_head", assetId: "aroll-main" }],
          captions: [],
          audioPlan: validAudio,
        },
        "calm_steady",
        1,
      ),
    ).toBeNull();
    expect(
      parseTimelineDraftFromModel(
        {
          clips: [
            { startMs: 0, endMs: 6000, assetKind: "talking_head", assetId: "ghost-asset" },
            { startMs: 6000, endMs: 12_000, assetKind: "broll_video", assetId: "broll-1" },
          ],
          captions: validCaptions,
          audioPlan: validAudio,
        },
        "calm_steady",
        1,
        validAssets,
      ),
    ).toBeNull();

    // Reject null numeric coercions, 1ms source ranges, invisible zero-width captions, offscreen captions, and overlapping/low-coverage captions.
    expect(
      parseTimelineDraftFromModel(
        {
          clips: [{ ...validClips[0], startMs: null }, validClips[1]],
          captions: validCaptions,
          audioPlan: validAudio,
        },
        "calm_steady",
        1,
        validAssets,
      ),
    ).toBeNull();
    expect(
      parseTimelineDraftFromModel(
        {
          clips: validClips,
          captions: validCaptions,
          audioPlan: { ...validAudio, estimatedSnrDb: null },
        },
        "calm_steady",
        1,
        validAssets,
      ),
    ).toBeNull();
    expect(
      parseTimelineDraftFromModel(
        {
          clips: [validClips[0], { ...validClips[1], sourceInMs: 0, sourceOutMs: 1 }],
          captions: validCaptions,
          audioPlan: validAudio,
        },
        "calm_steady",
        1,
        validAssets,
      ),
    ).toBeNull();
    expect(
      parseTimelineDraftFromModel(
        {
          clips: validClips,
          captions: [validCaptions[0], { ...validCaptions[1], text: "\u200B\u200C\uFEFF  " }, validCaptions[2]],
          audioPlan: validAudio,
        },
        "calm_steady",
        1,
        validAssets,
      ),
    ).toBeNull();
    expect(
      parseTimelineDraftFromModel(
        {
          clips: validClips,
          captions: [validCaptions[0], validCaptions[1], { ...validCaptions[2], endMs: 25_000 }],
          audioPlan: validAudio,
        },
        "calm_steady",
        1,
        validAssets,
      ),
    ).toBeNull();
    expect(
      parseTimelineDraftFromModel(
        {
          clips: validClips,
          captions: [
            { startMs: 0, endMs: 2400, text: "Dup 1", wcagContrast: 8 },
            { startMs: 0, endMs: 2400, text: "Dup 2", wcagContrast: 8 },
            { startMs: 0, endMs: 2400, text: "Dup 3", wcagContrast: 8 },
          ],
          audioPlan: validAudio,
        },
        "calm_steady",
        1,
        validAssets,
      ),
    ).toBeNull();

    // Reject >40 captions, <300ms micro-captions, captions past totalDurationMs (even within 250ms), and undersized source range.
    expect(
      parseTimelineDraftFromModel(
        {
          clips: validClips,
          captions: Array.from({ length: 41 }, (_, i) => ({
            startMs: i * 290,
            endMs: (i + 1) * 290,
            text: `Cap ${i + 1}`,
            wcagContrast: 8,
          })),
          audioPlan: validAudio,
        },
        "calm_steady",
        1,
        validAssets,
      ),
    ).toBeNull();
    expect(
      parseTimelineDraftFromModel(
        {
          clips: validClips,
          captions: [
            { startMs: 0, endMs: 100, text: "Flash", wcagContrast: 8 },
            { startMs: 100, endMs: 6000, text: "Mid cap", wcagContrast: 8 },
            { startMs: 6000, endMs: 12_000, text: "End cap", wcagContrast: 8 },
          ],
          audioPlan: validAudio,
        },
        "calm_steady",
        1,
        validAssets,
      ),
    ).toBeNull();
    expect(
      parseTimelineDraftFromModel(
        {
          clips: validClips,
          captions: [
            validCaptions[0],
            validCaptions[1],
            { startMs: 11_800, endMs: 12_200, text: "Over end", wcagContrast: 8 },
          ],
          audioPlan: validAudio,
        },
        "calm_steady",
        1,
        validAssets,
      ),
    ).toBeNull();
    expect(
      parseTimelineDraftFromModel(
        {
          clips: validClips,
          captions: [
            validCaptions[0],
            validCaptions[1],
            { startMs: 12_050, endMs: 12_450, text: "After end", wcagContrast: 8 },
          ],
          audioPlan: validAudio,
        },
        "calm_steady",
        1,
        validAssets,
      ),
    ).toBeNull();
    expect(
      parseTimelineDraftFromModel(
        {
          clips: [
            {
              startMs: 0,
              endMs: 6000,
              assetKind: "talking_head",
              assetId: "aroll-main",
              sourceInMs: 0,
              sourceOutMs: 6000,
            },
            {
              startMs: 6000,
              endMs: 9000,
              assetKind: "broll_video",
              assetId: "broll-1",
              sourceInMs: 0,
              sourceOutMs: 250,
            },
          ],
          captions: [
            { startMs: 0, endMs: 3000, text: "First caption", wcagContrast: 8 },
            { startMs: 3000, endMs: 6000, text: "Second caption", wcagContrast: 8 },
            { startMs: 6000, endMs: 9000, text: "Third caption", wcagContrast: 8 },
          ],
          audioPlan: validAudio,
        },
        "calm_steady",
        1,
        validAssets,
      ),
    ).toBeNull();

    // Reject invisible backslash / Braille padding before "OK", overlapping clips, absurd scales, and >56-char IDs.
    expect(
      parseTimelineDraftFromModel(
        {
          clips: validClips,
          captions: [
            validCaptions[0],
            { startMs: 4000, endMs: 8000, text: `${"\\".repeat(48)}OK`, wcagContrast: 8 },
            validCaptions[2],
          ],
          audioPlan: validAudio,
        },
        "calm_steady",
        1,
        validAssets,
      ),
    ).toBeNull();
    expect(
      parseTimelineDraftFromModel(
        {
          clips: validClips,
          captions: [
            validCaptions[0],
            { startMs: 4000, endMs: 8000, text: `${"\u2800".repeat(48)}OK`, wcagContrast: 8 },
            validCaptions[2],
          ],
          audioPlan: validAudio,
        },
        "calm_steady",
        1,
        validAssets,
      ),
    ).toBeNull();
    expect(
      parseTimelineDraftFromModel(
        {
          clips: [
            { startMs: 0, endMs: 6000, assetKind: "talking_head", assetId: "aroll-main" },
            { startMs: 3000, endMs: 12_000, assetKind: "broll_video", assetId: "broll-1" },
          ],
          captions: validCaptions,
          audioPlan: validAudio,
        },
        "calm_steady",
        1,
        validAssets,
      ),
    ).toBeNull();
    expect(
      parseTimelineDraftFromModel(
        {
          clips: [{ ...validClips[0], scale: 50_000 }, validClips[1]],
          captions: validCaptions,
          audioPlan: validAudio,
        },
        "calm_steady",
        1,
        validAssets,
      ),
    ).toBeNull();
    expect(
      parseTimelineDraftFromModel(
        {
          clips: [{ ...validClips[0], id: "x".repeat(65) }, validClips[1]],
          captions: validCaptions,
          audioPlan: validAudio,
        },
        "calm_steady",
        1,
        validAssets,
      ),
    ).toBeNull();
    expect(
      parseTimelineDraftFromModel(
        {
          clips: [{ ...validClips[0], scale: 0.5 }, validClips[1]],
          captions: validCaptions,
          audioPlan: validAudio,
        },
        "calm_steady",
        1,
        validAssets,
      ),
    ).toBeNull();
    expect(
      parseTimelineDraftFromModel(
        {
          clips: validClips,
          captions: validCaptions,
          audioPlan: validAudio,
          authorizedZoomReason: "z".repeat(201),
        },
        "calm_steady",
        1,
        validAssets,
      ),
    ).toBeNull();
  });

  test("renderPlanToMp4 throws on blank sanitized caption text and sony-qa CLI fails on missing --local-review", () => {
    const dir = mkdtempSync(join(tmpdir(), "sony-qa-blank-cap-"));
    try {
      expect(() =>
        renderPlanToMp4(
          {
            timeline: {
              style: "calm_steady",
              totalDurationMs: 4000,
              clips: [
                {
                  id: "c0",
                  track: "aroll",
                  assetId: "aroll-main",
                  assetKind: "talking_head",
                  startMs: 0,
                  endMs: 4000,
                  sourceInMs: 0,
                  sourceOutMs: 4000,
                  scale: 1,
                },
              ],
              captions: [
                {
                  id: "cap0",
                  startMs: 0,
                  endMs: 4000,
                  text: "\\".repeat(48),
                  lineCount: 1,
                  wcagContrast: 8,
                  overlapsFace: false,
                  overlapsPlatformUi: false,
                  hasDarkScrim: true,
                },
              ],
            },
            mediaTargets: { integratedLufs: -14, truePeakDbtp: -1.5, pauseNoiseFloorDbfs: -49, estimatedSnrDb: 26 },
          },
          join(dir, "never.mp4"),
        ),
      ).toThrow("Refusing to render blank or invisible caption text");

      const cli = Bun.spawnSync(
        ["bun", "packages/engine/eval/sony-qa.ts", "--media", "--local-review", join(dir, "missing-review.mp4")],
        { cwd: join(import.meta.dir, "../../.."), stdout: "pipe", stderr: "pipe" },
      );
      expect(cli.exitCode).not.toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);

  test.skipIf(!ffmpeg)(
    "renderPlanToMp4 renders literal percent strings like SALE 50% cleanly without drawtext expansion loss",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "sony-qa-percent-"));
      try {
        const mp4 = join(dir, "sale_50.mp4");
        renderPlanToMp4(
          {
            timeline: {
              style: "calm_steady",
              totalDurationMs: 6000,
              clips: [
                {
                  id: "c0",
                  track: "aroll",
                  assetId: "aroll-main",
                  assetKind: "talking_head",
                  startMs: 0,
                  endMs: 3000,
                  sourceInMs: 0,
                  sourceOutMs: 3000,
                  scale: 1,
                },
                {
                  id: "c1",
                  track: "broll",
                  assetId: "broll-1",
                  assetKind: "broll_video",
                  startMs: 3000,
                  endMs: 6000,
                  sourceInMs: 0,
                  sourceOutMs: 3000,
                  scale: 1,
                },
              ],
              captions: [
                {
                  id: "cap-pct-1",
                  startMs: 0,
                  endMs: 3000,
                  text: "SALE 50% OFF",
                  lineCount: 1,
                  wcagContrast: 8.5,
                  overlapsFace: false,
                  overlapsPlatformUi: false,
                  hasDarkScrim: true,
                },
                {
                  id: "cap-pct-2",
                  startMs: 3000,
                  endMs: 6000,
                  text: "SAVE 100% NOW",
                  lineCount: 1,
                  wcagContrast: 8.5,
                  overlapsFace: false,
                  overlapsPlatformUi: false,
                  hasDarkScrim: true,
                },
              ],
            },
            mediaTargets: {
              integratedLufs: -14,
              truePeakDbtp: -1.5,
              pauseNoiseFloorDbfs: -49,
              estimatedSnrDb: 26,
            },
          },
          mp4,
        );
        const measurer = createFfmpegVideoMeasurer();
        const measured = await measurer(mp4, { evidence: false });
        expect(measured.coverage).toBe("full");
        expect(measured.captionBand?.band.textFrac ?? 0).toBeGreaterThan(0.5);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  test("summarizeDeterministicEval measures 100x gate pass/fail thresholds, uniqueness, and formats markdown", () => {
    const cases = generateSonyQaSyntheticCases();

    const perfectVerdicts: SonyQaCaseVerdict[] = cases.map((c) => ({
      caseId: c.id,
      passed: c.expectedPass,
      codes: c.expectedPass ? [] : [c.defectFamily],
    }));

    const perfect = summarizeDeterministicEval(cases, perfectVerdicts);
    expect(perfect.totalCases).toBe(560);
    expect(perfect.defectiveTotal).toBe(435);
    expect(perfect.uniqueDefective).toBe(435);
    expect(perfect.defectiveRejected).toBe(435);
    expect(perfect.defectiveEscaped).toBe(0);
    expect(perfect.validTotal).toBe(125);
    expect(perfect.uniqueValid).toBe(125);
    expect(perfect.validAccepted).toBe(125);
    expect(perfect.qaEscapeRate).toBe(0);
    expect(perfect.validAcceptanceRate).toBe(1);
    expect(perfect.improvementFactorLabel).toBe(">=145.7x (95% CI lower bound; 0/435 escapes)");
    expect(perfect.meets100xTarget).toBe(true);
    expect(perfect.byFamily).toHaveLength(10);
    expect(perfect.byStyle).toHaveLength(5);

    const leakyVerdicts = perfectVerdicts.map((v, i) =>
      !cases[i]?.expectedPass && i < 6 ? { ...v, passed: true, codes: [] } : v,
    );
    const leaky = summarizeDeterministicEval(cases, leakyVerdicts);
    expect(leaky.defectiveEscaped).toBe(6);
    expect(leaky.meets100xTarget).toBe(false);

    const overStrictVerdicts = perfectVerdicts.map((v, i) =>
      cases[i]?.expectedPass && v.caseId.startsWith("valid-calm_steady")
        ? { ...v, passed: false, codes: ["strict"] }
        : v,
    );
    const overStrict = summarizeDeterministicEval(cases, overStrictVerdicts);
    expect(overStrict.validRejected).toBeGreaterThan(3);
    expect(overStrict.meets100xTarget).toBe(false);

    const md = formatSonyQaMarkdown({
      deterministic: perfect,
      media: [{ id: "clean_edit", expectedPass: true, actualPass: true, codes: [], notes: "LUFS -14.0" }],
      models: [
        {
          targetId: "claude-sonnet",
          family: "claude",
          model: "sonnet",
          badDraftRejected: true,
          badDraftCodes: ["punch_in_spam"],
          attemptsToConverge: 1,
          convergedPass: true,
          durationMs: 4200,
        },
      ],
    });
    expect(md).toContain("# SONY QA Evaluation Summary");
    expect(md).toContain(">=145.7x (95% CI upper=0.69%)");
    expect(md).toContain("| `clean_edit` | PASS | PASS | YES |");
    expect(md).toContain("| `claude-sonnet` | claude | `sonnet` |");
  });

  // Encoding and measuring all 200 clips shares the runner's CPU with the other backend tests.
  test.skipIf(!ffmpeg)(
    "Round 5 regressions: direct renderPlanToMp4 enforces bounds, B-roll zoom, exact 9ms-gap frames, and CLI validates paths",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "sony-qa-r5-"));
      try {
        const baseClip = {
          id: "c0",
          track: "aroll" as const,
          assetId: "aroll-main",
          assetKind: "talking_head" as const,
          startMs: 0,
          endMs: 3000,
          sourceInMs: 0,
          sourceOutMs: 3000,
          scale: 1.0,
        };
        const baseCap = {
          id: "cap0",
          startMs: 0,
          endMs: 3000,
          text: "Visible caption",
          lineCount: 1,
          wcagContrast: 8.5,
          overlapsFace: false,
          overlapsPlatformUi: false,
          hasDarkScrim: true,
        };
        const mediaTargets = { integratedLufs: -14, truePeakDbtp: -1.5, pauseNoiseFloorDbfs: -49, estimatedSnrDb: 26 };

        const badPlans = [
          {
            timeline: {
              style: "calm_steady" as const,
              totalDurationMs: 3000,
              clips: [baseClip],
              captions: [{ ...baseCap, text: `${"\\".repeat(48)}OK` }],
            },
            mediaTargets,
          },
          {
            timeline: {
              style: "calm_steady" as const,
              totalDurationMs: 3000,
              clips: [baseClip],
              captions: [{ ...baseCap, text: `${"\u2800".repeat(48)}OK` }],
            },
            mediaTargets,
          },
          {
            timeline: {
              style: "calm_steady" as const,
              totalDurationMs: 3000,
              clips: [baseClip, { ...baseClip, id: "c1", startMs: 1500, endMs: 3000 }],
              captions: [baseCap],
            },
            mediaTargets,
          },
          {
            timeline: {
              style: "calm_steady" as const,
              totalDurationMs: 3000,
              clips: [{ ...baseClip, id: "x".repeat(57) }],
              captions: [baseCap],
            },
            mediaTargets,
          },
          {
            timeline: {
              style: "calm_steady" as const,
              totalDurationMs: 3000,
              clips: [
                {
                  ...baseClip,
                  track: "broll" as const,
                  assetId: "broll-1",
                  assetKind: "broll_video" as const,
                  scale: 50_000,
                },
              ],
              captions: [baseCap],
            },
            mediaTargets,
          },
          {
            timeline: {
              style: "calm_steady" as const,
              totalDurationMs: 3000,
              clips: [{ ...baseClip, scale: 0.5 }],
              captions: [baseCap],
            },
            mediaTargets,
          },
          {
            timeline: {
              style: "calm_steady" as const,
              totalDurationMs: 3000,
              clips: [baseClip],
              captions: [baseCap],
              authorizedZoomReason: "z".repeat(201),
            },
            mediaTargets,
          },
        ];
        for (const [idx, plan] of badPlans.entries()) {
          expect(() => renderPlanToMp4(plan, join(dir, `bad_${idx}.mp4`))).toThrow();
        }

        // B-roll scale 1.0 vs 1.4 produces genuinely different rendered video streams.
        const broll1 = join(dir, "broll_10.mp4");
        const broll14 = join(dir, "broll_14.mp4");
        renderPlanToMp4(
          {
            timeline: {
              style: "calm_steady",
              totalDurationMs: 1200,
              clips: [
                {
                  ...baseClip,
                  track: "broll",
                  assetId: "broll-1",
                  assetKind: "broll_video",
                  endMs: 1200,
                  sourceOutMs: 1200,
                  scale: 1.0,
                },
              ],
              captions: [{ ...baseCap, endMs: 1200 }],
            },
            mediaTargets,
          },
          broll1,
        );
        renderPlanToMp4(
          {
            timeline: {
              style: "calm_steady",
              totalDurationMs: 1200,
              clips: [
                {
                  ...baseClip,
                  track: "broll",
                  assetId: "broll-1",
                  assetKind: "broll_video",
                  endMs: 1200,
                  sourceOutMs: 1200,
                  scale: 1.4,
                },
              ],
              captions: [{ ...baseCap, endMs: 1200 }],
            },
            mediaTargets,
          },
          broll14,
        );
        expect(Buffer.compare(readFileSync(broll1), readFileSync(broll14))).not.toBe(0);

        // Twelve 1,001 ms clips with 9 ms gaps (totalDurationMs = 12,111 ms) render exact 363 frames (12,100 ms), never 12,000 ms.
        const gappedClips = Array.from({ length: 12 }, (_, idx) => {
          const startMs = idx * 1010;
          return {
            id: `g-${idx}`,
            track: idx % 2 === 0 ? ("aroll" as const) : ("broll" as const),
            assetId: idx % 2 === 0 ? "aroll-main" : `broll-${(idx % 4) + 1}`,
            assetKind: idx % 2 === 0 ? ("talking_head" as const) : ("broll_video" as const),
            startMs,
            endMs: startMs + 1001,
            sourceInMs: 0,
            sourceOutMs: 1001,
            scale: 1.0,
          };
        });
        const gappedMp4 = join(dir, "gapped_9ms.mp4");
        renderPlanToMp4(
          {
            timeline: {
              style: "calm_steady",
              totalDurationMs: 12_111,
              clips: gappedClips,
              captions: [{ ...baseCap, endMs: 12_000 }],
            },
            mediaTargets,
          },
          gappedMp4,
        );
        const measurer = createFfmpegVideoMeasurer();
        const gappedMeasure = await measurer(gappedMp4, { evidence: false });
        expect(gappedMeasure.picture?.frames).toBe(363);
        expect(gappedMeasure.durationMs).toBeGreaterThanOrEqual(12_066);

        const repoRoot = join(import.meta.dir, "../../..");
        const dummyJson = join(dir, "ref.json");
        Bun.write(dummyJson, "{}");
        for (const cliArgs of [
          ["bun", "packages/engine/eval/sony-qa.ts", "--media", "--local-review", ""],
          ["bun", "packages/engine/eval/sony-qa.ts", "--local-review", join(dir, "missing.mp4")],
          ["bun", "packages/engine/eval/sony-qa.ts", "--media", "--local-ref", ""],
          ["bun", "packages/engine/eval/sony-qa.ts", "--media", "--local-ref", dummyJson],
        ]) {
          const run = Bun.spawnSync(cliArgs, { cwd: repoRoot, stdout: "pipe", stderr: "pipe" });
          expect(run.exitCode).not.toBe(0);
        }

        // broll-0 renders cleanly without uBias crash.
        const broll0Mp4 = join(dir, "broll0.mp4");
        renderPlanToMp4(
          {
            timeline: {
              style: "calm_steady",
              totalDurationMs: 1200,
              clips: [
                {
                  ...baseClip,
                  track: "broll",
                  assetId: "broll-0",
                  assetKind: "broll_video",
                  endMs: 1200,
                  sourceOutMs: 1200,
                },
              ],
              captions: [{ ...baseCap, endMs: 1200 }],
            },
            mediaTargets,
          },
          broll0Mp4,
        );
        const broll0Measure = await measurer(broll0Mp4, { evidence: false });
        expect(broll0Measure.picture?.frames).toBe(36);

        // 200-clip valid plan renders cleanly via -filter_complex_script without E2BIG.
        const twoHundredClips = Array.from({ length: 200 }, (_, idx) => ({
          id: `m-${idx}`,
          track: idx % 2 === 0 ? ("aroll" as const) : ("broll" as const),
          assetId: idx % 2 === 0 ? "aroll-main" : `broll-${idx % 5}`,
          assetKind: idx % 2 === 0 ? ("talking_head" as const) : ("broll_video" as const),
          startMs: idx * 100,
          endMs: (idx + 1) * 100,
          sourceInMs: 0,
          sourceOutMs: 100,
          scale: 1.0,
        }));
        const twoHundredMp4 = join(dir, "clips_200.mp4");
        renderPlanToMp4(
          {
            timeline: {
              style: "calm_steady",
              totalDurationMs: 20_000,
              clips: twoHundredClips,
              captions: [{ ...baseCap, endMs: 12_000 }],
            },
            mediaTargets,
          },
          twoHundredMp4,
        );
        const twoHundredMeasure = await measurer(twoHundredMp4, { evidence: false });
        expect(twoHundredMeasure.picture?.frames).toBe(600);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    120_000,
  );
});
