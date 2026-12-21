import type { CraftFinding } from "./social-check";

/**
 * Deterministic Paid Media & Ad Policy QA Gate (docs/adr/doug-0220-hardened-house-craft-and-bot-upgrades.md):
 * eliminates LLM math hallucinations on ROAS/CPA/CTR/CPC/budget caps, enforces Meta/Google/TikTok copy limits and
 * policy rules (no personal attributes or prohibited guarantees), verifies 3-concept diversification, and audits UTMs.
 */

export type AdsPlatform = "meta" | "google_search" | "tiktok";

export interface AdCreativeInput {
  concept?: string;
  primary_text?: string;
  headline?: string;
  description?: string;
  destination_url?: string;
}

export interface AdsCheckInput {
  platform: AdsPlatform;
  creatives?: AdCreativeInput[];
  daily_budget?: number;
  days?: number;
  monthly_cap?: number;
  spend?: number;
  revenue?: number;
  conversions?: number;
  clicks?: number;
  impressions?: number;
  gross_margin_pct?: number;
  claimed_roas?: number;
  claimed_cpa?: number;
  claimed_ctr_pct?: number;
  claimed_cpc?: number;
}

export interface AdsCheckResult {
  pass: boolean;
  score: number;
  calculated: {
    projectedPeriodSpend: number | null;
    roas: number | null;
    cpa: number | null;
    ctrPct: number | null;
    cpc: number | null;
    conversionRatePct: number | null;
    breakEvenRoas: number | null;
    distinctConcepts: number;
  };
  fixes: CraftFinding[];
  looks: CraftFinding[];
}

const AD_LIMITS: Record<AdsPlatform, { primaryFold: number; headlineMax: number; descriptionMax: number }> = {
  meta: { primaryFold: 125, headlineMax: 40, descriptionMax: 30 },
  google_search: { primaryFold: 90, headlineMax: 30, descriptionMax: 90 },
  tiktok: { primaryFold: 100, headlineMax: 100, descriptionMax: 100 },
};

/** Meta/Google/CDC high-risk policy triggers: personal attributes & unrealistic guarantees. */
const PERSONAL_ATTRIBUTE =
  /\b(?:voc[êe]\s+(?:est[áa]|tem|sofre\s+de|anda)\s+(?:acima do peso|gord[oa]|endividad[oa]|com d[íi]vidas|depress[ãa]o|ansiedade|calv[oa]|doente|quebrad[oa]|sem dinheiro)|are you (?:overweight|broke|depressed|in debt|diabetic))\b/i;

const PROHIBITED_GUARANTEE =
  /\b(?:fature\s+r?\$?\s*\d+[\d.,]*\s*(?:mil|k)?\s*(?:garantid[oa]|no primeiro m[êe]s|sem esforço)|ganhe dinheiro f[áa]cil|dinheiro r[áa]pido sem trabalhar|cura definitiva|100%\s*garantid[oa]|resultado garantido em \d+\s*dias|emagre[çc]a\s+\d+\s*kg\s+em\s+\d+\s*dias|guaranteed income|get rich quick|miracle cure)\b/i;

const round2 = (n: number) => Math.round(n * 100) / 100;

function relDiff(claimed: number, actual: number): number {
  if (actual === 0) return claimed === 0 ? 0 : 1;
  return Math.abs(claimed - actual) / Math.abs(actual);
}

export function checkAdCampaign(input: AdsCheckInput): AdsCheckResult {
  const fixes: CraftFinding[] = [];
  const looks: CraftFinding[] = [];
  const limits = AD_LIMITS[input.platform];
  const creatives = Array.isArray(input.creatives) ? input.creatives : [];

  // 1. Deterministic unit-economics math
  const days = input.days ?? 30;
  const projectedPeriodSpend =
    typeof input.daily_budget === "number" && input.daily_budget >= 0 ? round2(input.daily_budget * days) : null;
  const roas =
    typeof input.spend === "number" && input.spend > 0 && typeof input.revenue === "number"
      ? round2(input.revenue / input.spend)
      : null;
  const cpa =
    typeof input.spend === "number" && typeof input.conversions === "number" && input.conversions > 0
      ? round2(input.spend / input.conversions)
      : null;
  const ctrPct =
    typeof input.clicks === "number" && typeof input.impressions === "number" && input.impressions > 0
      ? round2((input.clicks / input.impressions) * 100)
      : null;
  const cpc =
    typeof input.spend === "number" && typeof input.clicks === "number" && input.clicks > 0
      ? round2(input.spend / input.clicks)
      : null;
  const conversionRatePct =
    typeof input.conversions === "number" && typeof input.clicks === "number" && input.clicks > 0
      ? round2((input.conversions / input.clicks) * 100)
      : null;
  const breakEvenRoas =
    typeof input.gross_margin_pct === "number" && input.gross_margin_pct > 0 && input.gross_margin_pct <= 100
      ? round2(100 / input.gross_margin_pct)
      : null;

  if (typeof input.daily_budget === "number" && input.daily_budget < 0) {
    fixes.push({ level: "fix", code: "negative_budget", message: "daily_budget cannot be negative." });
  }
  if (
    projectedPeriodSpend !== null &&
    typeof input.monthly_cap === "number" &&
    projectedPeriodSpend > input.monthly_cap
  ) {
    fixes.push({
      level: "fix",
      code: "budget_cap_exceeded",
      message: `Projected spend (${projectedPeriodSpend} over ${days}d) exceeds monthly_cap (${input.monthly_cap}). Reduce daily_budget or request cap approval.`,
    });
  }
  if (roas !== null && typeof input.claimed_roas === "number" && relDiff(input.claimed_roas, roas) > 0.05) {
    fixes.push({
      level: "fix",
      code: "math_mismatch_roas",
      message: `Claimed ROAS (${input.claimed_roas}) does not match revenue/spend (${roas}). Use the computed value.`,
    });
  }
  if (cpa !== null && typeof input.claimed_cpa === "number" && relDiff(input.claimed_cpa, cpa) > 0.05) {
    fixes.push({
      level: "fix",
      code: "math_mismatch_cpa",
      message: `Claimed CPA (${input.claimed_cpa}) does not match spend/conversions (${cpa}). Use the computed value.`,
    });
  }
  if (ctrPct !== null && typeof input.claimed_ctr_pct === "number" && relDiff(input.claimed_ctr_pct, ctrPct) > 0.05) {
    fixes.push({
      level: "fix",
      code: "math_mismatch_ctr",
      message: `Claimed CTR (${input.claimed_ctr_pct}%) does not match clicks/impressions (${ctrPct}%).`,
    });
  }
  if (cpc !== null && typeof input.claimed_cpc === "number" && relDiff(input.claimed_cpc, cpc) > 0.05) {
    fixes.push({
      level: "fix",
      code: "math_mismatch_cpc",
      message: `Claimed CPC (${input.claimed_cpc}) does not match spend/clicks (${cpc}).`,
    });
  }
  if (roas !== null && breakEvenRoas !== null && roas < breakEvenRoas) {
    looks.push({
      level: "look",
      code: "below_breakeven_roas",
      message: `Measured ROAS (${roas}x) is below break-even ROAS (${breakEvenRoas}x at ${input.gross_margin_pct}% gross margin).`,
    });
  }

  // 2. Creative copy, policy compliance, UTM integrity, and 3-concept diversification
  const concepts = new Set<string>();
  creatives.forEach((cr, i) => {
    const label = `Creative #${i + 1}`;
    if (cr.concept?.trim()) concepts.add(cr.concept.trim().toLowerCase());
    const primary = (cr.primary_text ?? "").trim();
    const headline = (cr.headline ?? "").trim();
    const desc = (cr.description ?? "").trim();
    const combined = `${primary}\n${headline}\n${desc}`;

    if (PERSONAL_ATTRIBUTE.test(combined)) {
      fixes.push({
        level: "fix",
        code: "policy_personal_attribute",
        message: `${label} asserts a sensitive personal attribute ("você está..."), which triggers immediate ad rejection.`,
      });
    }
    if (PROHIBITED_GUARANTEE.test(combined)) {
      fixes.push({
        level: "fix",
        code: "policy_prohibited_guarantee",
        message: `${label} contains an unsubstantiated income/health guarantee (policy & CDC Art. 37 violation).`,
      });
    }
    if (headline.length > limits.headlineMax) {
      fixes.push({
        level: "fix",
        code: "headline_too_long",
        message: `${label} headline is ${headline.length} chars (max ${limits.headlineMax} for ${input.platform}).`,
      });
    }
    if (desc.length > limits.descriptionMax) {
      const level = input.platform === "google_search" ? "fix" : "look";
      (level === "fix" ? fixes : looks).push({
        level,
        code: "description_too_long",
        message: `${label} description is ${desc.length} chars (max ${limits.descriptionMax} for ${input.platform}).`,
      });
    }
    if (primary.length > limits.primaryFold && input.platform === "tiktok") {
      fixes.push({
        level: "fix",
        code: "tiktok_text_too_long",
        message: `${label} TikTok text is ${primary.length} chars (max ${limits.primaryFold}).`,
      });
    }
    if (/[!?]{3,}/.test(combined)) {
      looks.push({
        level: "look",
        code: "punctuation_spam",
        message: `${label} uses excessive punctuation (!!!/???); platforms penalize clickbait signals.`,
      });
    }
    if (cr.destination_url !== undefined) {
      try {
        const u = new URL(cr.destination_url);
        if (u.protocol !== "https:") {
          fixes.push({
            level: "fix",
            code: "insecure_destination_url",
            message: `${label} destination_url must use https://.`,
          });
        }
        const missingUtms = ["utm_source", "utm_medium", "utm_campaign"].filter((k) => !u.searchParams.get(k));
        if (missingUtms.length > 0) {
          fixes.push({
            level: "fix",
            code: "missing_utm_params",
            message: `${label} destination_url is missing required tracking params: ${missingUtms.join(", ")}.`,
          });
        }
        if (!u.searchParams.get("utm_content")) {
          looks.push({
            level: "look",
            code: "missing_utm_content",
            message: `${label} destination_url lacks utm_content to attribute performance per creative.`,
          });
        }
      } catch {
        fixes.push({
          level: "fix",
          code: "invalid_destination_url",
          message: `${label} destination_url is not a valid URL.`,
        });
      }
    }
  });

  if (creatives.length > 0 && concepts.size > 0 && concepts.size < 3) {
    looks.push({
      level: "look",
      code: "low_concept_diversity",
      message: `Only ${concepts.size} distinct creative concept(s) provided; keep at least 3 distinct angles active to fight ad fatigue.`,
    });
  }

  const score = Math.max(0, 100 - fixes.length * 25 - looks.length * 8);
  return {
    pass: fixes.length === 0,
    score,
    calculated: {
      projectedPeriodSpend,
      roas,
      cpa,
      ctrPct,
      cpc,
      conversionRatePct,
      breakEvenRoas,
      distinctConcepts: concepts.size,
    },
    fixes,
    looks,
  };
}
