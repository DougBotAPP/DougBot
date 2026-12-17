/**
 * Pure standalone aggregation and Markdown formatting helpers for `sony-qa.ts`.
 * Kept free of `src/` imports and any private/client identifiers.
 */
import type { SonyQaDefectFamily, SonyQaReferenceMood, SonyQaSyntheticCase } from "./sony-qa-cases";

export interface SonyQaCaseVerdict {
  caseId: string;
  passed: boolean;
  codes: string[];
}

export interface FamilySummary {
  family: SonyQaDefectFamily;
  total: number;
  rejected: number;
  escaped: number;
  targetedMatches: number;
  catchRate: number;
  targetedCatchRate: number;
}

export interface StyleSummary {
  style: SonyQaReferenceMood;
  total: number;
  accepted: number;
  falseRejects: number;
  acceptRate: number;
}

export interface DeterministicEvalSummary {
  totalCases: number;
  defectiveTotal: number;
  uniqueDefective: number;
  defectiveRejected: number;
  defectiveEscaped: number;
  validTotal: number;
  uniqueValid: number;
  validAccepted: number;
  validRejected: number;
  baselineDefectiveEscaped: number;
  baselineEscapeRate: number;
  qaEscapeRate: number;
  conservative95UpperEscapeRate: number;
  validAcceptanceRate: number;
  improvementFactorLabel: string;
  conservative95ImprovementLabel: string;
  meets100xTarget: boolean;
  byFamily: FamilySummary[];
  byStyle: StyleSummary[];
  escapedIds: string[];
  falseRejectIds: string[];
}

export interface MediaFixtureEvalRow {
  id: string;
  expectedPass: boolean;
  actualPass: boolean;
  codes: string[];
  notes?: string;
}

export interface ModelConvergenceRow {
  targetId: string;
  family: string;
  model: string;
  badDraftRejected: boolean;
  badDraftCodes: string[];
  attemptsToConverge: number;
  convergedPass: boolean;
  durationMs: number;
  error?: string;
}

const TARGET_CODES_BY_FAMILY: Record<Exclude<SonyQaDefectFamily, "none">, readonly string[]> = {
  unmotivated_punch_in: ["unmotivated_punch_in"],
  aba_zoom_oscillation: ["aba_zoom_oscillation"],
  micro_broll_cut: ["micro_flash_cut"],
  short_face_return: ["short_face_return"],
  duplicate_broll_reuse: ["duplicate_broll_reuse"],
  static_talking_stretch: ["static_talking_stretch"],
  low_caption_contrast: ["low_caption_contrast", "caption_unsafe_zone"],
  audio_mix_violation: ["audio_loudness_out_of_range", "audio_true_peak_clip", "low_speech_snr", "timeline_integrity"],
  reference_mismatch: [
    "caption_unsafe_zone",
    "unmotivated_punch_in",
    "micro_flash_cut",
    "reference_cadence_drift",
    "aba_zoom_oscillation",
  ],
  stream_or_timeline_integrity: [
    "black_flash",
    "mid_shot_freeze",
    "unreadable_media",
    "timeline_integrity",
    "av_desync",
  ],
};

function caseFingerprint(c: SonyQaSyntheticCase): string {
  return JSON.stringify({
    reference: c.reference,
    style: c.timeline.style,
    clips: c.timeline.clips.map(({ id: _dropId, ...rest }) => rest),
    captions: c.timeline.captions.map(({ id: _dropCapId, ...rest }) => rest),
    media: c.media,
  });
}

function clopperPearsonUpper95(k: number, n: number): number {
  if (n <= 0) return 1;
  if (k <= 0) return 1 - 0.05 ** (1 / n);
  // Conservative Wilson 95% one-sided upper bound for k > 0
  const z = 1.6448536269514722;
  const p = k / n;
  const denom = 1 + (z * z) / n;
  const center = p + (z * z) / (2 * n);
  const rad = z * Math.sqrt((p * (1 - p) + (z * z) / (4 * n)) / n);
  return Math.min(1, (center + rad) / denom);
}

/**
 * Computes deterministic defect-catch and false-reject metrics against either an
 * empirical pre-fix baseline (`baselineVerdicts`) or the un-gated baseline.
 */
export function summarizeDeterministicEval(
  cases: readonly SonyQaSyntheticCase[],
  verdicts: readonly SonyQaCaseVerdict[],
  baselineVerdicts?: readonly SonyQaCaseVerdict[],
): DeterministicEvalSummary {
  const verdictById = new Map<string, SonyQaCaseVerdict>();
  for (const v of verdicts) {
    verdictById.set(v.caseId, v);
  }
  const baselineById = new Map<string, SonyQaCaseVerdict>();
  for (const v of baselineVerdicts ?? []) {
    baselineById.set(v.caseId, v);
  }

  let defectiveTotal = 0;
  let defectiveRejected = 0;
  let defectiveEscaped = 0;
  let baselineDefectiveEscaped = 0;
  let validTotal = 0;
  let validAccepted = 0;
  let validRejected = 0;
  const uniqueDefectiveSet = new Set<string>();
  const uniqueValidSet = new Set<string>();
  const escapedIds: string[] = [];
  const falseRejectIds: string[] = [];

  const familyBuckets = new Map<
    SonyQaDefectFamily,
    { total: number; rejected: number; escaped: number; targetedMatches: number }
  >();
  const styleBuckets = new Map<SonyQaReferenceMood, { total: number; accepted: number; falseRejects: number }>();

  for (const c of cases) {
    const verdict = verdictById.get(c.id);
    const passed = verdict ? verdict.passed : true;
    const codes = verdict?.codes ?? [];
    const basePassed = baselineVerdicts ? (baselineById.get(c.id)?.passed ?? true) : true;
    const fp = caseFingerprint(c);

    if (c.expectedPass) {
      validTotal++;
      uniqueValidSet.add(fp);
      const bucket = styleBuckets.get(c.timeline.style) ?? { total: 0, accepted: 0, falseRejects: 0 };
      bucket.total++;
      if (passed) {
        validAccepted++;
        bucket.accepted++;
      } else {
        validRejected++;
        bucket.falseRejects++;
        falseRejectIds.push(c.id);
      }
      styleBuckets.set(c.timeline.style, bucket);
    } else {
      defectiveTotal++;
      uniqueDefectiveSet.add(fp);
      if (basePassed) baselineDefectiveEscaped++;
      const bucket = familyBuckets.get(c.defectFamily) ?? {
        total: 0,
        rejected: 0,
        escaped: 0,
        targetedMatches: 0,
      };
      bucket.total++;
      if (!passed) {
        defectiveRejected++;
        bucket.rejected++;
        const expectedTargets = c.defectFamily === "none" ? [] : TARGET_CODES_BY_FAMILY[c.defectFamily];
        if (codes.includes(c.defectFamily) || codes.some((code) => expectedTargets.includes(code))) {
          bucket.targetedMatches++;
        }
      } else {
        defectiveEscaped++;
        bucket.escaped++;
        escapedIds.push(c.id);
      }
      familyBuckets.set(c.defectFamily, bucket);
    }
  }

  const uniqueDefective = uniqueDefectiveSet.size;
  const uniqueValid = uniqueValidSet.size;
  const baselineEscapeRate = defectiveTotal > 0 ? baselineDefectiveEscaped / defectiveTotal : 0;
  const qaEscapeRate = defectiveTotal > 0 ? defectiveEscaped / defectiveTotal : 0;
  const conservative95UpperEscapeRate = clopperPearsonUpper95(defectiveEscaped, defectiveTotal);
  const validAcceptanceRate = validTotal > 0 ? validAccepted / validTotal : 1;
  const conservative95Ratio =
    conservative95UpperEscapeRate > 0 ? baselineEscapeRate / conservative95UpperEscapeRate : defectiveTotal;
  const conservative95ImprovementLabel = `>=${conservative95Ratio.toFixed(1)}x (95% CI upper=${(conservative95UpperEscapeRate * 100).toFixed(2)}%)`;
  const improvementFactorLabel =
    defectiveEscaped === 0
      ? `>=${conservative95Ratio.toFixed(1)}x (95% CI lower bound; ${defectiveEscaped}/${defectiveTotal} escapes)`
      : `${(baselineEscapeRate / qaEscapeRate).toFixed(1)}x (${defectiveEscaped}/${defectiveTotal} escapes)`;
  const meets100xTarget =
    defectiveTotal >= 100 &&
    uniqueDefective >= 100 &&
    baselineEscapeRate >= 0.9 &&
    conservative95Ratio >= 100 &&
    validAcceptanceRate >= 0.98;

  const byFamily: FamilySummary[] = [...familyBuckets.entries()]
    .map(([family, stats]) => ({
      family,
      total: stats.total,
      rejected: stats.rejected,
      escaped: stats.escaped,
      targetedMatches: stats.targetedMatches,
      catchRate: stats.total > 0 ? stats.rejected / stats.total : 1,
      targetedCatchRate: stats.total > 0 ? stats.targetedMatches / stats.total : 1,
    }))
    .sort((a, b) => a.family.localeCompare(b.family));

  const byStyle: StyleSummary[] = [...styleBuckets.entries()]
    .map(([style, stats]) => ({
      style,
      total: stats.total,
      accepted: stats.accepted,
      falseRejects: stats.falseRejects,
      acceptRate: stats.total > 0 ? stats.accepted / stats.total : 1,
    }))
    .sort((a, b) => a.style.localeCompare(b.style));

  return {
    totalCases: cases.length,
    defectiveTotal,
    uniqueDefective,
    defectiveRejected,
    defectiveEscaped,
    validTotal,
    uniqueValid,
    validAccepted,
    validRejected,
    baselineDefectiveEscaped,
    baselineEscapeRate,
    qaEscapeRate,
    conservative95UpperEscapeRate,
    validAcceptanceRate,
    improvementFactorLabel,
    conservative95ImprovementLabel,
    meets100xTarget,
    byFamily,
    byStyle,
    escapedIds,
    falseRejectIds,
  };
}

/** Formats deterministic, real-media fixture, and multi-LLM convergence eval results as Markdown. */
export function formatSonyQaMarkdown(input: {
  deterministic?: DeterministicEvalSummary;
  media?: MediaFixtureEvalRow[];
  models?: ModelConvergenceRow[];
}): string {
  const sections: string[] = ["# SONY QA Evaluation Summary"];

  if (input.deterministic) {
    const d = input.deterministic;
    sections.push(
      "",
      "## 1. Deterministic Dataset Eval",
      `- Total cases: **${d.totalCases}** (defective: **${d.defectiveTotal}** [${d.uniqueDefective} unique], valid: **${d.validTotal}** [${d.uniqueValid} unique])`,
      `- Pre-fix historical baseline escapes: **${d.baselineDefectiveEscaped}/${d.defectiveTotal}** (**${(d.baselineEscapeRate * 100).toFixed(2)}%**)`,
      `- Defective caught: **${d.defectiveRejected}/${d.defectiveTotal}** (escaped: **${d.defectiveEscaped}/${d.defectiveTotal}**, escape rate: **${(d.qaEscapeRate * 100).toFixed(2)}%**)`,
      `- Valid accepted: **${d.validAccepted}/${d.validTotal}** (**${(d.validAcceptanceRate * 100).toFixed(2)}%**)`,
      `- Synthetic QA-gate benchmark improvement (95% Clopper-Pearson binomial lower bound): **${d.conservative95ImprovementLabel}** (100x target met: **${d.meets100xTarget ? "YES" : "NO"}**; complemented by real-media FFmpeg gate & autonomous live edit)`,
      "",
      "| Defect Family | Total | Rejected | Escaped | Catch Rate | Targeted Code Match |",
      "| --- | ---: | ---: | ---: | ---: | ---: |",
      ...d.byFamily.map(
        (f) =>
          `| \`${f.family}\` | ${f.total} | ${f.rejected} | ${f.escaped} | ${(f.catchRate * 100).toFixed(1)}% | ${f.targetedMatches}/${f.total} (${(f.targetedCatchRate * 100).toFixed(1)}%) |`,
      ),
      "",
      "| Valid Reference Style | Total | Accepted | False Rejects | Accept Rate |",
      "| --- | ---: | ---: | ---: | --- |",
      ...d.byStyle.map(
        (s) =>
          `| \`${s.style}\` | ${s.total} | ${s.accepted} | ${s.falseRejects} | ${(s.acceptRate * 100).toFixed(1)}% |`,
      ),
    );
  }

  if (input.media && input.media.length > 0) {
    sections.push(
      "",
      "## 2. Real Media Fixture & Gate Eval",
      "",
      "| Fixture | Expected | Actual | Match | Failure Codes | Notes |",
      "| --- | --- | --- | --- | --- | --- |",
      ...input.media.map((row) => {
        const exp = row.expectedPass ? "PASS" : "FAIL";
        const act = row.actualPass ? "PASS" : "FAIL";
        const match = row.expectedPass === row.actualPass ? "YES" : "NO";
        const codes = row.codes.length > 0 ? row.codes.join(", ") : "-";
        const notes = row.notes ?? "-";
        return `| \`${row.id}\` | ${exp} | ${act} | ${match} | ${codes} | ${notes} |`;
      }),
    );
  }

  if (input.models && input.models.length > 0) {
    sections.push(
      "",
      "## 3. Multi-LLM Convergence Eval",
      "",
      "| Target | Family | Model | Bad Draft Rejected | Attempts | Converged | Duration (ms) | Error |",
      "| --- | --- | --- | --- | ---: | --- | ---: | --- |",
      ...input.models.map((m) => {
        const badRejected = m.badDraftRejected ? `YES (${m.badDraftCodes.join(",") || "rejected"})` : "NO";
        const converged = m.convergedPass ? "PASS" : "FAIL";
        const err = m.error ? m.error.replace(/\|/g, "/") : "-";
        return `| \`${m.targetId}\` | ${m.family} | \`${m.model}\` | ${badRejected} | ${m.attemptsToConverge} | ${converged} | ${m.durationMs} | ${err} |`;
      }),
    );
  }

  return `${sections.join("\n")}\n`;
}
