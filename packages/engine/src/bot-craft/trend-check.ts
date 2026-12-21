import type { CraftFinding } from "./social-check";

/**
 * Deterministic Trend Intelligence QA Gate (docs/adr/doug-0220-hardened-house-craft-and-bot-upgrades.md):
 * verifies every reported trend item has real https:// sources, falls within the recency window, avoids uncited
 * numbers, avoids duplicate topics, and includes an actionable content angle for the brand.
 */

export interface TrendItemInput {
  topic: string;
  why_trending: string;
  sources: string[];
  published_date?: string;
  content_angle?: string;
}

export interface TrendReportInput {
  items: TrendItemInput[];
  window_days?: number;
  today_iso?: string;
}

export interface TrendReportResult {
  pass: boolean;
  score: number;
  metrics: {
    itemCount: number;
    validSources: number;
    staleItems: number;
  };
  fixes: CraftFinding[];
  looks: CraftFinding[];
}

const STAT_CLAIM = /\b\d+(?:[.,]\d+)?\s*(?:%|milh(?:ões|oes)|bilh(?:ões|oes)|x\b|k\b|M\b|B\b)/i;

export function checkTrendReport(input: TrendReportInput): TrendReportResult {
  const fixes: CraftFinding[] = [];
  const looks: CraftFinding[] = [];
  const items = Array.isArray(input.items) ? input.items : [];
  const windowDays = input.window_days ?? 30;
  const todayMs = Date.parse(input.today_iso ?? new Date().toISOString());

  if (items.length === 0) {
    fixes.push({ level: "fix", code: "empty_report", message: "Trend report has zero items." });
  }
  if (items.length > 8) {
    looks.push({
      level: "look",
      code: "too_many_trends",
      message: `Report lists ${items.length} trends; curate to top 3–5 highest-signal opportunities.`,
    });
  }

  let validSources = 0;
  let staleItems = 0;
  const seenTopics = new Set<string>();

  items.forEach((item, idx) => {
    const label = `Trend #${idx + 1}`;
    const normTopic = (item.topic ?? "")
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ");
    if (!normTopic) {
      fixes.push({ level: "fix", code: "empty_topic", message: `${label} is missing a topic.` });
    } else if (seenTopics.has(normTopic)) {
      fixes.push({ level: "fix", code: "duplicate_topic", message: `${label} duplicates an earlier topic.` });
    } else {
      seenTopics.add(normTopic);
    }

    const srcs = (item.sources ?? []).filter((s) => {
      try {
        const u = new URL(s);
        return u.protocol === "https:" || u.protocol === "http:";
      } catch {
        return false;
      }
    });
    validSources += srcs.length;
    if (srcs.length === 0) {
      fixes.push({
        level: "fix",
        code: "missing_source_url",
        message: `${label} ("${item.topic}") has no valid source URL. Never report trends or numbers without sources.`,
      });
    } else if (srcs.length < 2) {
      looks.push({
        level: "look",
        code: "single_source",
        message: `${label} has only 1 source URL; corroborate with a second independent source when possible.`,
      });
    }

    if (STAT_CLAIM.test(item.why_trending ?? "") && srcs.length === 0) {
      fixes.push({
        level: "fix",
        code: "uncited_stat",
        message: `${label} cites a numerical claim without any verified source URL.`,
      });
    }

    if (item.published_date) {
      const pubMs = Date.parse(item.published_date);
      if (!Number.isFinite(pubMs)) {
        fixes.push({
          level: "fix",
          code: "invalid_published_date",
          message: `${label} published_date ("${item.published_date}") is not a valid date.`,
        });
      } else if (Number.isFinite(todayMs)) {
        const ageDays = (todayMs - pubMs) / 86_400_000;
        if (ageDays > windowDays) {
          staleItems++;
          fixes.push({
            level: "fix",
            code: "stale_trend",
            message: `${label} is ${Math.round(ageDays)} days old (outside the ${windowDays}-day recency window).`,
          });
        }
      }
    }

    if (!item.content_angle?.trim()) {
      looks.push({
        level: "look",
        code: "missing_content_angle",
        message: `${label} lacks a concrete brand-specific content angle.`,
      });
    }
  });

  const score = Math.max(0, 100 - fixes.length * 25 - looks.length * 8);
  return {
    pass: fixes.length === 0,
    score,
    metrics: { itemCount: items.length, validSources, staleItems },
    fixes,
    looks,
  };
}
