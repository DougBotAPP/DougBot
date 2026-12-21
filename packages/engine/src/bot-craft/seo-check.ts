import type { CraftFinding } from "./social-check";

/**
 * Deterministic Technical SEO & GEO (AI Search) Audit Gate (docs/adr/doug-0220-hardened-house-craft-and-bot-upgrades.md):
 * parses real HTML to verify title, meta description, heading hierarchy, canonical, robots/noindex traps, Open Graph,
 * JSON-LD Schema.org validity, image alt coverage, and AI citation readiness.
 */

export interface SeoCheckInput {
  url?: string;
  html: string;
}

export interface SeoCheckResult {
  pass: boolean;
  score: number;
  metrics: {
    titleLength: number;
    descriptionLength: number;
    h1Count: number;
    headingSkips: number;
    hasCanonical: boolean;
    hasNoindex: boolean;
    jsonLdCount: number;
    imagesTotal: number;
    imagesWithAlt: number;
    wordCount: number;
  };
  fixes: CraftFinding[];
  looks: CraftFinding[];
}

function attrOf(tag: string, name: string): string | null {
  const re = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i");
  const m = re.exec(tag);
  return m ? (m[1] ?? m[2] ?? m[3] ?? "").trim() : null;
}

const stripTags = (html: string) =>
  html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();

export function checkSeoPage(input: SeoCheckInput): SeoCheckResult {
  const fixes: CraftFinding[] = [];
  const looks: CraftFinding[] = [];
  const html = input.html ?? "";

  // 1. Title
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const title = titleMatch ? stripTags(titleMatch[1] ?? "") : "";
  if (!title) {
    fixes.push({ level: "fix", code: "missing_title", message: "Page is missing a <title> tag." });
  } else if (title.length < 25 || title.length > 65) {
    looks.push({
      level: "look",
      code: "title_length",
      message: `<title> is ${title.length} chars (target 30–60 chars to avoid SERP truncation or weak keywords).`,
    });
  }

  // 2. Meta tags (description, robots, OG)
  const metaTags = [...html.matchAll(/<meta\b[^>]*>/gi)].map((m) => m[0]);
  let description = "";
  let robots = "";
  const ogProps = new Set<string>();
  for (const tag of metaTags) {
    const name = attrOf(tag, "name")?.toLowerCase();
    const prop = attrOf(tag, "property")?.toLowerCase();
    const content = attrOf(tag, "content") ?? "";
    if (name === "description" && !description) description = content;
    if (name === "robots") robots = `${robots} ${content}`.trim();
    if (prop?.startsWith("og:") && content) ogProps.add(prop);
  }
  if (!description) {
    fixes.push({ level: "fix", code: "missing_meta_description", message: 'Missing <meta name="description">.' });
  } else if (description.length < 110 || description.length > 165) {
    looks.push({
      level: "look",
      code: "description_length",
      message: `Meta description is ${description.length} chars (target 120–160 chars).`,
    });
  }
  const hasNoindex = /\bnoindex\b/i.test(robots);
  if (hasNoindex) {
    fixes.push({
      level: "fix",
      code: "robots_noindex",
      message: `Page carries robots="${robots}" (noindex blocks Google and AI search engines from indexing it).`,
    });
  }

  // 3. Canonical
  const linkTags = [...html.matchAll(/<link\b[^>]*>/gi)].map((m) => m[0]);
  const canonicalTag = linkTags.find((t) => attrOf(t, "rel")?.toLowerCase().split(/\s+/).includes("canonical"));
  const canonicalHref = canonicalTag ? attrOf(canonicalTag, "href") : null;
  if (!canonicalHref) {
    looks.push({ level: "look", code: "missing_canonical", message: 'Missing <link rel="canonical">.' });
  } else if (!/^https?:\/\//i.test(canonicalHref)) {
    fixes.push({
      level: "fix",
      code: "relative_canonical",
      message: `Canonical href ("${canonicalHref}") should be an absolute https:// URL.`,
    });
  }

  // 4. Headings (single H1 + no skipped levels)
  const headings = [...html.matchAll(/<h([1-6])\b[^>]*>/gi)].map((m) => Number(m[1]));
  const h1Count = headings.filter((h) => h === 1).length;
  if (h1Count === 0) {
    fixes.push({ level: "fix", code: "missing_h1", message: "Page has no <h1> heading." });
  } else if (h1Count > 1) {
    looks.push({
      level: "look",
      code: "multiple_h1",
      message: `Page has ${h1Count} <h1> headings (prefer 1 primary H1).`,
    });
  }
  let headingSkips = 0;
  for (let i = 1; i < headings.length; i++) {
    if ((headings[i] as number) > (headings[i - 1] as number) + 1) headingSkips++;
  }
  if (headingSkips > 0) {
    looks.push({
      level: "look",
      code: "heading_hierarchy_skip",
      message: `Heading hierarchy skips levels ${headingSkips} time(s) (e.g., H1 straight to H3).`,
    });
  }

  // 5. Open Graph
  const missingOg = ["og:title", "og:description", "og:image"].filter((p) => !ogProps.has(p));
  if (missingOg.length > 0) {
    looks.push({
      level: "look",
      code: "missing_open_graph",
      message: `Missing Open Graph tags for social/AI previews: ${missingOg.join(", ")}.`,
    });
  }

  // 6. JSON-LD Schema.org (crucial for rich results & GEO citations)
  const ldBlocks = [
    ...html.matchAll(/<script\b[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi),
  ];
  let validJsonLd = 0;
  for (const m of ldBlocks) {
    try {
      const parsed = JSON.parse((m[1] ?? "").trim()) as Record<string, unknown>;
      if (parsed && typeof parsed === "object" && ("@type" in parsed || "@graph" in parsed)) {
        validJsonLd++;
      } else {
        fixes.push({
          level: "fix",
          code: "invalid_jsonld_schema",
          message: "JSON-LD block parses as JSON but lacks @type/@graph Schema.org entity.",
        });
      }
    } catch {
      fixes.push({
        level: "fix",
        code: "broken_jsonld",
        message: "Malformed JSON-LD <script type='application/ld+json'> block (invalid JSON syntax).",
      });
    }
  }
  if (ldBlocks.length === 0) {
    looks.push({
      level: "look",
      code: "missing_structured_data",
      message:
        "No Schema.org JSON-LD found (add Organization/Article/Product/FAQPage schema for Google & GEO visibility).",
    });
  }

  // 7. Image alt coverage
  const imgs = [...html.matchAll(/<img\b[^>]*>/gi)].map((m) => m[0]);
  const imgsWithAlt = imgs.filter((t) => {
    const alt = attrOf(t, "alt");
    return alt !== null && alt.length > 0;
  }).length;
  if (imgs.length > 0 && imgsWithAlt < imgs.length) {
    looks.push({
      level: "look",
      code: "missing_image_alt",
      message: `${imgs.length - imgsWithAlt} of ${imgs.length} <img> tag(s) lack descriptive alt text.`,
    });
  }

  // 8. Content depth
  const bodyMatch = /<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(html);
  const text = stripTags(bodyMatch ? (bodyMatch[1] ?? "") : html);
  const words = text ? text.split(/\s+/).filter(Boolean).length : 0;
  if (words < 120) {
    looks.push({
      level: "look",
      code: "thin_content",
      message: `Page body has only ~${words} words (thin content struggles to rank or be cited by AI engines).`,
    });
  }

  const score = Math.max(0, 100 - fixes.length * 25 - looks.length * 8);
  return {
    pass: fixes.length === 0,
    score,
    metrics: {
      titleLength: title.length,
      descriptionLength: description.length,
      h1Count,
      headingSkips,
      hasCanonical: Boolean(canonicalHref),
      hasNoindex,
      jsonLdCount: validJsonLd,
      imagesTotal: imgs.length,
      imagesWithAlt: imgsWithAlt,
      wordCount: words,
    },
    fixes,
    looks,
  };
}
