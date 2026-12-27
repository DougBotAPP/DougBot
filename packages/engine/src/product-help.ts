import { createRequire } from "node:module";
import { brandName, brandText } from "@dougbot/i18n/brand";
import { BRAND_SITE, docsUrl } from "@dougbot/i18n/docs";
import type { HELP, HELP_PAGES, HelpBlock, HelpDocument, HelpSlug } from "@dougbot/i18n/help";
import type { AppLocale } from "@dougbot/i18n/locale";
import { lineLocale } from "./requester";
import type { ToolDefinition, ToolSource } from "./tools/types";

type Edition = Exclude<(typeof HELP_PAGES)[HelpSlug], "both">;
type HelpModule = { HELP: typeof HELP; HELP_PAGES: typeof HELP_PAGES };

let helpModule: HelpModule | null = null;
let helpModulePromise: Promise<HelpModule> | null = null;

async function loadHelpModule(): Promise<HelpModule> {
  if (helpModule) return helpModule;
  helpModulePromise ??= import("@dougbot/i18n/help").then((mod) => {
    helpModule = mod;
    return mod;
  });
  return helpModulePromise;
}

function getHelpModuleSync(): HelpModule {
  if (!helpModule) {
    const req = createRequire(import.meta.url);
    helpModule = req("@dougbot/i18n/help") as HelpModule;
  }
  return helpModule;
}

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

const wordsOf = (text: string) =>
  text
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w.length > 1);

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

interface IndexedSection {
  slug: HelpSlug;
  locale: AppLocale;
  title: string;
  headingText: string;
  section: HelpDocument["sections"][number];
  body: string;
  key: string;
  headingHaystack: string;
  bodyHaystack: string;
}

interface IndexedEdition {
  allSlugSet: Set<HelpSlug>;
  notFoundText: string;
  sections: IndexedSection[];
  bySlug: Map<HelpSlug, IndexedSection[]>;
}

const editionCache = new Map<string, IndexedEdition>();

function indexedEdition(mod: HelpModule, locale: AppLocale, edition: Edition): IndexedEdition {
  const cacheKey = `${brandName()}:${locale}:${edition}`;
  const cached = editionCache.get(cacheKey);
  if (cached) return cached;
  const all = (Object.keys(mod.HELP_PAGES) as HelpSlug[]).filter(
    (s) => mod.HELP_PAGES[s] === "both" || mod.HELP_PAGES[s] === edition,
  );
  const allSlugSet = new Set<HelpSlug>(all);
  const sections: IndexedSection[] = [];
  const bySlug = new Map<HelpSlug, IndexedSection[]>();
  const locales: readonly AppLocale[] = locale === "en" ? ["en"] : [locale, "en"];
  for (const at of locales) {
    for (const slug of all) {
      const doc = mod.HELP[at][slug];
      if (!doc) continue;
      const title = brandLine(doc.title);
      for (const section of doc.sections) {
        const blocks = section.blocks.filter(ours);
        if (blocks.length === 0) continue;
        const headingText = brandLine(section.heading);
        const body = blocks.map(blockText).join("\n\n");
        const headingWords = [...new Set(wordsOf(`${title} ${headingText}`))];
        const bodyWords = [...new Set(wordsOf(body))];
        const entry: IndexedSection = {
          slug,
          locale: at,
          title,
          headingText,
          section,
          body,
          key: `${slug}#${section.id}`,
          headingHaystack: headingWords.length > 0 ? ` ${headingWords.join(" ")}` : "",
          bodyHaystack: bodyWords.length > 0 ? ` ${bodyWords.join(" ")}` : "",
        };
        sections.push(entry);
        let list = bySlug.get(slug);
        if (!list) {
          list = [];
          bySlug.set(slug, list);
        }
        list.push(entry);
      }
    }
  }
  const pages = all.map((slug) => `${slug} (${brandLine(mod.HELP.en[slug]?.title ?? slug)})`);
  const built: IndexedEdition = {
    allSlugSet,
    notFoundText: `Nothing in the help pages matches that. Try other words, or one page with \`page\`: ${pages.join(", ")}. If it isn't there, say you're not sure rather than guess.`,
    sections,
    bySlug,
  };
  if (editionCache.size >= 64) editionCache.clear();
  editionCache.set(cacheKey, built);
  return built;
}

interface Hit {
  entry: IndexedSection;
  score: number;
}

function searchProductHelp(mod: HelpModule, query: string, locale: AppLocale, edition: Edition, page?: string): string {
  const index = indexedEdition(mod, locale, edition);
  const wanted = [...new Set(wordsOf(query))];
  if (wanted.length === 0) return index.notFoundText;
  const sections =
    page && index.allSlugSet.has(page as HelpSlug) ? (index.bySlug.get(page as HelpSlug) ?? []) : index.sections;
  const needles = wanted.map((w) => ` ${w}`);
  // A word few sections hold says more about which one is meant ("VPS" more than "agent").
  const weighted = needles.map((needle) => {
    let holding = 0;
    for (const s of sections) {
      if (s.headingHaystack.includes(needle) || s.bodyHaystack.includes(needle)) holding++;
    }
    return { needle, weight: 1 + Math.log((sections.length + 1) / (holding + 1)) };
  });
  const best = new Map<string, Hit>();
  for (const entry of sections) {
    let score = 0;
    for (const { needle, weight } of weighted) {
      if (entry.headingHaystack.includes(needle)) score += weight * 2;
      else if (entry.bodyHaystack.includes(needle)) score += weight;
    }
    // The person's language comes first, so it wins a tie with English.
    if (score > 0 && score > (best.get(entry.key)?.score ?? 0)) best.set(entry.key, { entry, score });
  }
  const hits = [...best.values()].sort((a, b) => b.score - a.score).slice(0, MAX_SECTIONS);
  if (!hits.length) return index.notFoundText;
  return hits
    .map(({ entry: { slug, locale: at, title, headingText, section, body } }) =>
      [`## ${title} › ${headingText}`, `Link: ${docsUrl(at, slug, section.id)}`, publicLinks(body, at, slug)].join(
        "\n",
      ),
    )
    .join("\n\n");
}

/**
 * The help pages' best sections for `query`, in `locale` with English beside it (an agent may ask in either), each
 * with its public link. `page` keeps the search to one page. Only the pages `edition` reads: a Cloud agent never answers
 * from the self-host install, nor a self-hosted one from the Cloud's managed computer.
 * ponytail: a naive word match (prefix, rarer words weigh more, a heading's twice); the hybrid search in
 * `search.ts` over the pages if agents miss sections that are there.
 */
export function productHelp(query: string, locale: AppLocale, edition: Edition, page?: string): string {
  return searchProductHelp(getHelpModuleSync(), query, locale, edition, page);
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
        const [locale, mod] = await Promise.all([lineLocale(ctx.db, ctx.orgId, null, ctx.runId), loadHelpModule()]);
        return {
          content: searchProductHelp(
            mod,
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
