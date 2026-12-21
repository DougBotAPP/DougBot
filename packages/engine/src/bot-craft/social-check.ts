/**
 * Deterministic Social Media QA Gate (docs/adr/doug-0220-hardened-house-craft-and-bot-upgrades.md):
 * validates platform character limits, above-the-fold hook cutoffs, carousel slide density, hashtag hygiene,
 * AI-cliché phrasing, brand isolation (no cross-client leakage), and 48h schedule queue gaps.
 */

export type SocialPlatform =
  | "instagram"
  | "instagram_carousel"
  | "instagram_reel"
  | "linkedin"
  | "tiktok"
  | "x"
  | "threads";

export interface SocialCheckInput {
  platform: SocialPlatform;
  caption?: string;
  slides?: { headline?: string; body?: string; art?: string }[];
  hashtags?: string[];
  brand?: string;
  other_brands?: string[];
  cta?: string;
  scheduled_iso?: string[];
}

export interface CraftFinding {
  level: "fix" | "look";
  code: string;
  message: string;
}

export interface SocialCheckResult {
  pass: boolean;
  score: number;
  metrics: {
    captionChars: number;
    foldChars: number;
    hashtagCount: number;
    slideCount: number;
    maxGapHours: number | null;
  };
  fixes: CraftFinding[];
  looks: CraftFinding[];
}

const PLATFORM_LIMITS: Record<
  SocialPlatform,
  { maxChars: number; foldChars: number; maxHashtags: number; hardHashtagCap?: boolean }
> = {
  instagram: { maxChars: 2200, foldChars: 125, maxHashtags: 5 },
  instagram_carousel: { maxChars: 2200, foldChars: 125, maxHashtags: 5 },
  instagram_reel: { maxChars: 2200, foldChars: 125, maxHashtags: 5 },
  linkedin: { maxChars: 3000, foldChars: 210, maxHashtags: 5 },
  tiktok: { maxChars: 2200, foldChars: 100, maxHashtags: 5 },
  x: { maxChars: 280, foldChars: 280, maxHashtags: 2, hardHashtagCap: true },
  threads: { maxChars: 500, foldChars: 500, maxHashtags: 1, hardHashtagCap: true },
};

const AI_CLICHES: readonly RegExp[] = [
  /\bno mundo digital de hoje\b/i,
  /\bno cen[áa]rio atual\b/i,
  /\bem um mundo cada vez mais\b/i,
  /\bmergulh(?:e|ar) fundo\b/i,
  /\balavanqu(?:e|ar) seus resultados\b/i,
  /\bdesbloquei(?:e|ar) todo o potencial\b/i,
  /\btransforme sua jornada\b/i,
  /\bdescubra o segredo\b/i,
  /\bneste post vamos explorar\b/i,
  /\bin today'?s fast[- ]paced world\b/i,
  /\bdelve into\b/i,
  /\bunlock your (?:full )?potential\b/i,
  /\bgame[- ]changer\b/i,
];

const INLINE_HASHTAG = /(?:^|\s)#[\p{L}\p{N}_]+/gu;
const EMOJI_SPAM = /(?:\p{Extended_Pictographic}\s*){4,}/gu;

const wordCount = (s: string) => s.trim().split(/\s+/).filter(Boolean).length;

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function checkSocialPiece(input: SocialCheckInput): SocialCheckResult {
  const fixes: CraftFinding[] = [];
  const looks: CraftFinding[] = [];
  const limits = PLATFORM_LIMITS[input.platform];
  const caption = (input.caption ?? "").trim();
  const slides = Array.isArray(input.slides) ? input.slides : [];
  const inlineTags = caption.match(INLINE_HASHTAG)?.map((t) => t.trim()) ?? [];
  const explicitTags = (input.hashtags ?? []).map((t) => t.trim()).filter(Boolean);
  const allTags = [...new Set([...inlineTags, ...explicitTags].map((t) => t.toLowerCase()))];

  // 1. Caption presence & platform limits
  if (!caption && slides.length === 0) {
    fixes.push({ level: "fix", code: "empty_piece", message: "Piece has neither caption nor slides." });
  }
  if (caption.length > limits.maxChars) {
    fixes.push({
      level: "fix",
      code: "caption_too_long",
      message: `Caption is ${caption.length} chars, exceeding ${input.platform} limit of ${limits.maxChars}.`,
    });
  }

  // 2. Above-the-fold hook quality
  const firstLine = caption.split(/\r?\n/)[0]?.trim() ?? "";
  if (caption.length > limits.foldChars && firstLine.length > limits.foldChars) {
    looks.push({
      level: "look",
      code: "hook_past_fold",
      message: `Opening line is ${firstLine.length} chars; ${input.platform} cuts the fold at ~${limits.foldChars} chars. Front-load the hook.`,
    });
  }
  if (caption && firstLine.length < 12 && slides.length === 0) {
    looks.push({
      level: "look",
      code: "weak_opening",
      message: "Opening hook is very short (< 12 chars); make the first line stop the scroll.",
    });
  }

  // 3. Carousel slide density, cover punch & CTA
  if (input.platform === "instagram_carousel" && slides.length < 2) {
    fixes.push({
      level: "fix",
      code: "carousel_too_short",
      message: `Instagram carousel needs at least 2 slides (got ${slides.length}).`,
    });
  }
  if (slides.length > 10) {
    fixes.push({
      level: "fix",
      code: "carousel_too_many_slides",
      message: `Carousel has ${slides.length} slides (recommended max 10 for completion rate).`,
    });
  }
  if (slides.length > 0) {
    const coverHeadline = (slides[0]?.headline ?? slides[0]?.body ?? "").trim();
    if (!coverHeadline) {
      fixes.push({ level: "fix", code: "missing_cover_hook", message: "Slide 1 (cover) has no headline or hook." });
    } else if (wordCount(coverHeadline) > 14) {
      looks.push({
        level: "look",
        code: "cover_too_wordy",
        message: `Slide 1 cover has ${wordCount(coverHeadline)} words; keep covers under ~12 words for instant mobile scannability.`,
      });
    }
    slides.forEach((slide, idx) => {
      const combined = `${slide.headline ?? ""} ${slide.body ?? ""}`.trim();
      const words = wordCount(combined);
      if (words > 55) {
        fixes.push({
          level: "fix",
          code: "slide_wall_of_text",
          message: `Slide ${idx + 1} has ${words} words (wall of text). Split or trim to <= 45 words.`,
        });
      } else if (words > 45) {
        looks.push({
          level: "look",
          code: "slide_dense",
          message: `Slide ${idx + 1} has ${words} words; tighter copy reads faster on mobile.`,
        });
      }
    });
  }

  // 4. Hashtags & emoji spam
  if (allTags.length > limits.maxHashtags) {
    const level = limits.hardHashtagCap ? "fix" : "look";
    (level === "fix" ? fixes : looks).push({
      level,
      code: "hashtag_overload",
      message: `${allTags.length} hashtags used; keep ${input.platform} to at most ${limits.maxHashtags}.`,
    });
  }
  const fullText = [caption, ...slides.map((s) => `${s.headline ?? ""} ${s.body ?? ""}`), input.cta ?? ""].join("\n");
  if (EMOJI_SPAM.test(fullText)) {
    looks.push({
      level: "look",
      code: "emoji_spam",
      message: "4+ consecutive emojis detected; trim to preserve editorial credibility.",
    });
  }

  // 5. AI cliché detection
  const foundCliches = AI_CLICHES.filter((re) => re.test(fullText));
  if (foundCliches.length > 0) {
    fixes.push({
      level: "fix",
      code: "ai_cliche",
      message: `Generic AI cliché detected (${foundCliches.length} pattern${foundCliches.length > 1 ? "s" : ""}). Rewrite with concrete specifics from the brand.`,
    });
  }

  // 6. CTA check (for captions or multi-slide carousels)
  const hasCta =
    Boolean(input.cta?.trim()) ||
    /\b(comente|salve|compartilhe|envie|clique|link na bio|direct|dm|responda|agende|baixe|chama no|saiba mais|comment|save|share|dm|reply|book|click)\b/i.test(
      fullText,
    );
  if (!hasCta && (caption.length >= 60 || slides.length >= 3)) {
    looks.push({
      level: "look",
      code: "missing_cta",
      message: "No clear call-to-action found in caption or final slide.",
    });
  }

  // 7. Brand isolation check (critical for agencies serving multiple clients)
  const brandNorm = (input.brand ?? "").trim().toLowerCase();
  for (const other of input.other_brands ?? []) {
    const clean = other.trim();
    if (!clean || clean.length < 3 || clean.toLowerCase() === brandNorm) continue;
    const re = new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegex(clean)}(?![\\p{L}\\p{N}])`, "iu");
    if (re.test(fullText)) {
      fixes.push({
        level: "fix",
        code: "cross_brand_leak",
        message: `Cross-brand contamination: mentions another workspace brand ("${clean}") inside a piece for "${input.brand || "current brand"}".`,
      });
    }
  }

  // 8. Schedule queue gap & collision check
  let maxGapHours: number | null = null;
  if (Array.isArray(input.scheduled_iso) && input.scheduled_iso.length > 0) {
    const parsed = input.scheduled_iso
      .map((s) => ({ raw: s, ms: Date.parse(s) }))
      .filter((d) => Number.isFinite(d.ms))
      .sort((a, b) => a.ms - b.ms);
    if (parsed.length !== input.scheduled_iso.length) {
      fixes.push({
        level: "fix",
        code: "invalid_schedule_date",
        message: "One or more scheduled_iso entries are not valid ISO-8601 timestamps.",
      });
    }
    for (let i = 1; i < parsed.length; i++) {
      const gapH = ((parsed[i]?.ms ?? 0) - (parsed[i - 1]?.ms ?? 0)) / 3_600_000;
      maxGapHours = maxGapHours === null ? gapH : Math.max(maxGapHours, gapH);
      if (gapH < 3) {
        looks.push({
          level: "look",
          code: "schedule_collision",
          message: `Two posts scheduled only ${gapH.toFixed(1)}h apart (${parsed[i - 1]?.raw} and ${parsed[i]?.raw}).`,
        });
      }
      if (gapH > 48) {
        looks.push({
          level: "look",
          code: "queue_gap_48h",
          message: `Schedule gap of ${Math.round(gapH)}h (> 48h) between ${parsed[i - 1]?.raw} and ${parsed[i]?.raw}.`,
        });
      }
    }
  }

  const score = Math.max(0, 100 - fixes.length * 25 - looks.length * 8);
  return {
    pass: fixes.length === 0,
    score,
    metrics: {
      captionChars: caption.length,
      foldChars: limits.foldChars,
      hashtagCount: allTags.length,
      slideCount: slides.length,
      maxGapHours: maxGapHours === null ? null : Math.round(maxGapHours * 10) / 10,
    },
    fixes,
    looks,
  };
}
