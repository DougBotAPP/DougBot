import { brandName, brandText } from "@dougbot/i18n/brand";
import { BRAND_SITE, docsUrl } from "@dougbot/i18n/docs";
import { HELP, HELP_PAGES, type HelpBlock, type HelpDocument, type HelpSlug } from "@dougbot/i18n/help";
import type { AppLocale } from "@dougbot/i18n/locale";
import { lineLocale } from "./requester";
import type { ToolDefinition, ToolSource } from "./tools/types";

type Edition = Exclude<(typeof HELP_PAGES)[HelpSlug], "both">;

/** At most this many sections per answer: enough to answer, little enough to stay cheap. */
const MAX_SECTIONS = 3;

/**
 * Blocks and addresses specific to the upstream project (mirror of `apps/web/src/docs/doug-docs.ts`):
 * - `THEIRS`: npm setup package (`@dougbot/`) or upstream registry image that DougBot does not publish;
 * - `INSTALL`: upstream installer URL replaced by this brand's `/install`.
 */
const THEIRS = /@dougbot\/|ghcr\.io\/agentes-chat\//;
const INSTALL = /https:\/\/agentes\.chat\/install/g;

const ours = (b: HelpBlock) => !THEIRS.test(typeof b === "string" ? b : "code" in b ? b.code : b.list.join("\n"));

const brandLine = (text: string) => brandText(text.replace(INSTALL, `${BRAND_SITE}/install`));

const wordsOf = (text: string) => (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((w) => w.length > 1);

const blockText = (b: HelpBlock) =>
  typeof b === "string"
    ? brandLine(b)
    : "list" in b
      ? b.list.map((l) => `- ${brandLine(l)}`).join("\n")
      : `\`\`\`\n${b.code.replace(INSTALL, `${BRAND_SITE}/install`)}\n\`\`\``;

/** The pages' links between themselves, made public addresses on this brand's site an agent can hand a person. */
const publicLinks = (text: string, locale: AppLocale, slug: HelpSlug) =>
  text
    .replace(
      /\]\(\/help\/([a-z-]+)(?:#([\w-]+))?\)/g,
      (_, targetSlug: string, id?: string) => `](${docsUrl(locale, targetSlug, id)})`,
    )
    .replace(/\]\(#([\w-]+)\)/g, (_, id: string) => `](${docsUrl(locale, slug, id)})`)
    .replace(/\]\((\/[^)\s]*)\)/g, (_, path: string) => `](${BRAND_SITE}${path})`);

// wordsOf keeps only terms of at least two UTF-16 code units.
const bucketOf = (word: string) => word.charCodeAt(0) * 65_536 + word.charCodeAt(1);

interface Passage {
  key: string;
  answer: string;
}

interface PageIndex {
  slug: HelpSlug;
  locale: AppLocale;
  name: string;
  passages: Passage[];
  terms: Map<number, { word: string; slot: number; points: number }[]>;
}

// Only shipped pages are cached, never query text or results. A different product name
// changes both the searchable words and the public answer, including its heading.
const indexed = new WeakMap<HelpDocument, PageIndex>();

function indexPage(doc: HelpDocument, slug: HelpSlug, locale: AppLocale): PageIndex {
  const name = brandName();
  const prior = indexed.get(doc);
  if (prior?.name === name && prior.slug === slug && prior.locale === locale) return prior;
  const title = brandLine(doc.title);
  const passages: Passage[] = [];
  const terms: PageIndex["terms"] = new Map();
  function add(text: string, points: number) {
    for (const word of wordsOf(text)) {
      const prefix = bucketOf(word);
      const term = { word, slot: passages.length, points };
      const bucket = terms.get(prefix);
      if (bucket) bucket.push(term);
      else terms.set(prefix, [term]);
    }
  }
  for (const section of doc.sections) {
    const blocks = section.blocks.filter(ours);
    if (!blocks.length) continue;
    const heading = brandLine(section.heading);
    const body = blocks.map(blockText).join("\n\n");
    add(`${title} ${heading}`, 2);
    add(body, 1);
    passages.push({
      key: `${slug}#${section.id}`,
      answer: [
        `## ${title} › ${heading}`,
        `Link: ${docsUrl(locale, slug, section.id)}`,
        publicLinks(body, locale, slug),
      ].join("\n"),
    });
  }
  const page = { name, slug, locale, passages, terms };
  indexed.set(doc, page);
  return page;
}

/**
 * The help pages' best sections for `query`, in `locale` with English beside it (an agent may ask in either), each
 * with its public link. `page` keeps the search to one page. Only the pages `edition` reads: a Cloud agent never answers
 * from the self-host install, nor a self-hosted one from the Cloud's managed computer.
 * Rarer prefixes weigh more within just those pages. Heading matches count double.
 */
export function productHelp(query: string, locale: AppLocale, edition: Edition, page?: string): string {
  const wanted = [...new Set(wordsOf(query))];
  const all = (Object.keys(HELP_PAGES) as HelpSlug[]).filter(
    (s) => HELP_PAGES[s] === "both" || HELP_PAGES[s] === edition,
  );
  const slugs = all.includes(page as HelpSlug) ? [page as HelpSlug] : all;
  const pages: PageIndex[] = [];
  let count = 0;
  if (wanted.length) {
    const languages: AppLocale[] = locale === "en" ? ["en"] : [locale, "en"];
    for (const at of languages) {
      for (const slug of slugs) {
        const doc = HELP[at][slug];
        if (!doc) continue;
        const index = indexPage(doc, slug, at);
        pages.push(index);
        count += index.passages.length;
      }
    }
  }

  const scores = new Float64Array(count);
  const points = new Uint8Array(count);
  for (const prefix of wanted) {
    const bucket = bucketOf(prefix);
    let holding = 0;
    let base = 0;
    points.fill(0);
    for (const index of pages) {
      const terms = index.terms.get(bucket);
      if (terms) {
        for (const term of terms) {
          if (prefix.length > 2 && !term.word.startsWith(prefix)) continue;
          const slot = base + term.slot;
          const previous = points[slot] ?? 0;
          if (!previous) holding++;
          if (term.points > previous) points[slot] = term.points;
        }
      }
      base += index.passages.length;
    }
    const weight = 1 + Math.log((count + 1) / (holding + 1));
    for (let i = 0; i < count; i++) scores[i] = (scores[i] ?? 0) + weight * (points[i] ?? 0);
  }

  // Visit passages in the original order, independent of the order of prefix matches.
  // A translation wins a tie with English. Replacing it keeps its position among ties.
  const best = new Map<string, { answer: string; score: number }>();
  let slot = 0;
  for (const { passages } of pages) {
    for (const { key, answer } of passages) {
      const score = scores[slot++] ?? 0;
      if (score > 0 && score > (best.get(key)?.score ?? 0)) best.set(key, { answer, score });
    }
  }
  const hits = [...best.values()].sort((a, b) => b.score - a.score).slice(0, MAX_SECTIONS);
  if (!hits.length) {
    const choices = all.map((slug) => `${slug} (${brandLine(HELP.en[slug]?.title ?? slug)})`);
    return `Nothing in the help pages matches that. Try other words, or one page with \`page\`: ${choices.join(", ")}. If it isn't there, say you're not sure rather than guess.`;
  }
  return hits.map((hit) => hit.answer).join("\n\n");
}

/**
 * The line "What you can do" gives every agent with `product_help`, the right hand included. The help pages are where
 * product facts live: a prompt points at them instead of copying them.
 */
export const productHelpGuidance = (openPage: boolean) =>
  `- Asked about ${brandName()} itself (where a setting is, what a feature does, whether something is possible): answer from \`product_help\` and link its page${openPage ? ", or open the screen with `offer_open_page`" : ""}. If it isn't there, say you're not sure rather than guess. A computer, a server or a VPS is connected under Settings › Devices.`;

/** `product_help` (context:read): how the product itself works, from the help pages the server ships with. */
export function createProductHelpToolSource(edition: Edition): ToolSource {
  const name = brandName();
  const tools: ToolDefinition[] = [
    {
      name: "product_help",
      description: `Look up how ${name} itself works in its help pages: where a setting is, what a feature does, whether something is possible. Returns the best 2 or 3 sections with their public links. Query with the words a person would use, in their language or in English.`,
      scope: "context:read",
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", minLength: 2, maxLength: 300 },
          page: { type: "string", description: "One page's slug, to search only it." },
        },
        required: ["query"],
        additionalProperties: false,
      },
      async execute(input, ctx) {
        const locale = await lineLocale(ctx.db, ctx.orgId, null, ctx.runId);
        return {
          content: productHelp(
            String(input.query ?? ""),
            locale,
            edition,
            typeof input.page === "string" ? input.page : undefined,
          ),
        };
      },
    },
  ];
  return { name: "product-help", tools: async () => tools };
}
