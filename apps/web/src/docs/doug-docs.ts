import { BRAND_NAME } from "@dougbot/i18n/brand";
import {
  cachedHelpLocale,
  HELP_PAGES,
  type HelpBlock,
  type HelpDocument,
  type HelpInline,
  type HelpLocalePages,
  type HelpSlug,
  helpInline,
  isHelpSlug,
  loadHelpDocument,
  loadHelpLocale,
} from "@dougbot/i18n/help/load";

/** The help pages plus the open source credits linked from the public footer. */
export const BRAND = BRAND_NAME;

export const ABOUT_SLUG = "open-source";
export type DocSlug = HelpSlug | typeof ABOUT_SLUG;

/** The docs' menu, in order: each group and its pages. */
export const DOC_GROUPS: { id: "using" | "cloud" | "selfhost" | "about"; pages: DocSlug[] }[] = [
  {
    id: "using",
    pages: [
      "conversations",
      "import",
      "wiki",
      "memory",
      "approvals",
      "who-answers",
      "apps-de-ia",
      "integration-apps",
      "computers",
      "ai-plans",
    ],
  },
  { id: "selfhost", pages: ["install-on-a-server", "run-on-your-computer", "jev"] },
  // DougBot is run on one's own server: the Cloud, which takes accounts by invitation only, comes after and says so.
  { id: "cloud", pages: ["workspace-computer"] },
  { id: "about", pages: [ABOUT_SLUG] },
];

/** Addresses the original site uses for a page that has another name here. */
const ALIASES: Record<string, DocSlug> = { "ai-apps": "apps-de-ia" };

export function docSlug(slug: string): DocSlug | undefined {
  if (slug === ABOUT_SLUG || isHelpSlug(slug)) return slug;
  return ALIASES[slug];
}

/**
 * Sections that keep the original project's name. None now: the usage report goes to DougBot's own address
 * (`TELEMETRY_URL`), so the "data" section reads under DougBot's name like the rest.
 */
const NAMED: Partial<Record<DocSlug, string[]>> = {};

const NAME = /agentes\.chat/g;
/** The installer and its compose file, which this server hands out itself (`/install`). */
const INSTALL = /https:\/\/agentes\.chat\/install/g;

/**
 * A setup package on npm (`npx @dougbot/setup`) and the other project's container registry: DougBot publishes
 * neither (its image is `ghcr.io/dougbotapp/dougbot`, for invited people), so those blocks stay out.
 */
const THEIRS = /@dougbot\/|ghcr\.io\/agentes-chat\//;
const ours = (block: HelpBlock) => !THEIRS.test(typeof block === "string" ? block : "code" in block ? block.code : "");

/** Words a person reads: the product's name becomes DougBot. */
export const brandProse = (text: string) => text.replace(NAME, BRAND);

/**
 * A command or a value to type: only the installer's address changes, to this server's. Folder, program, package and
 * image names stay as they are on disk and in the registry, or the command wouldn't run.
 */
export const brandCode = (text: string, origin: string) => text.replace(INSTALL, `${origin}/install`);

/** Where a link of the pages goes here: `/help/<page>` is `/docs/<page>`, the rest as written. */
export const docHref = (href: string) => href.replace(/^\/help(?=\/|$)/, "/docs");

/** A line as pieces to draw, already under DougBot's name. */
export function docInline(line: string, origin: string, named = false): HelpInline[] {
  const words = (text: string) => (named ? text : brandProse(text));
  return helpInline(line).map((part) =>
    part.kind === "code"
      ? { ...part, text: brandCode(part.text, origin) }
      : part.kind === "link"
        ? { ...part, text: words(part.text), href: docHref(part.href) }
        : { ...part, text: words(part.text) },
  );
}

export interface DocSection {
  id: string;
  heading: string;
  blocks: HelpBlock[];
  /** Keeps the original project's name (`NAMED`). */
  named: boolean;
}
export interface DocPage {
  slug: DocSlug;
  title: string;
  summary: string;
  sections: DocSection[];
}

const HELP_SLUGS = Object.keys(HELP_PAGES) as HelpSlug[];

function formatDocPage(slug: DocSlug, doc: HelpDocument): DocPage {
  const named = slug === ABOUT_SLUG ? doc.sections.map((s) => s.id) : (NAMED[slug] ?? []);
  const words = (text: string) => (slug === ABOUT_SLUG ? text : brandProse(text));
  return {
    slug,
    title: words(doc.title),
    summary: words(doc.summary),
    sections: doc.sections.map((s) => ({
      id: s.id,
      heading: words(s.heading),
      blocks: slug === ABOUT_SLUG ? s.blocks : s.blocks.filter(ours),
      named: named.includes(s.id),
    })),
  };
}

/** Synchronously returns a locale's help pages when already loaded. */
export const cachedDocLocale = (locale: string): HelpLocalePages | undefined => cachedHelpLocale(locale);

/** Loads the active locale's help pages lazily (only fetching English if a slug is missing). */
export async function loadDocLocale(locale: string): Promise<HelpLocalePages> {
  const pages = await loadHelpLocale(locale);
  if (HELP_SLUGS.every((slug) => Boolean(pages[slug]))) return pages;
  const english = await loadHelpLocale("en");
  return { ...english, ...pages };
}

/** Builds a docs page from already-loaded locale pages (the open-source page works synchronously). */
export function docPageFrom(slug: DocSlug, locale: string, pages?: HelpLocalePages): DocPage | undefined {
  if (slug === ABOUT_SLUG) return formatDocPage(slug, aboutPage(locale));
  const doc = pages?.[slug] ?? cachedHelpLocale(locale)?.[slug];
  return doc ? formatDocPage(slug, doc) : undefined;
}

/** Lazily loads one docs page in `locale` (English where that language has none), under DougBot's name. */
export async function loadDocPage(slug: DocSlug, locale: string): Promise<DocPage> {
  const doc: HelpDocument = slug === ABOUT_SLUG ? aboutPage(locale) : await loadHelpDocument(slug, locale);
  return formatDocPage(slug, doc);
}

const portuguese = (locale: string) => locale.toLowerCase().startsWith("pt");

/** The language a page's words really are in: the open source page is written in Portuguese and English only. */
export const docLang = (slug: DocSlug | undefined, locale: string) =>
  slug !== ABOUT_SLUG ? locale : portuguese(locale) ? "pt-BR" : "en";

/** The docs' own words (menu, titles), in Portuguese and English: the pages themselves come in every language. */
export function docsWords(locale: string) {
  return portuguese(locale)
    ? {
        title: `Documentação do ${BRAND}`,
        summary: `Como o ${BRAND} funciona: computadores, importação, wiki, memória, aprovações, quem responde e como rodar o seu.`,
        short: "Documentação",
        menu: "Páginas da documentação",
        groups: {
          using: `Usando o ${BRAND}`,
          selfhost: "No seu servidor",
          cloud: `${BRAND} Cloud (só por convite)`,
          about: "Sobre",
        },
      }
    : {
        title: `${BRAND} docs`,
        summary: `How ${BRAND} works: computers, importing, the wiki, memory, approvals, who answers and how to run your own.`,
        short: "Docs",
        menu: "Docs pages",
        groups: {
          using: `Using ${BRAND}`,
          selfhost: "On your server",
          cloud: `${BRAND} Cloud (invitation only)`,
          about: "About",
        },
      };
}

/** Where DougBot comes from: the attribution of the NOTICE (AGPL-3.0 section 7(b)), with our name beside it. */
function aboutPage(locale: string): HelpDocument {
  return portuguese(locale)
    ? {
        title: "Código aberto",
        summary: `O ${BRAND} é feito sobre um projeto de código aberto.`,
        sections: [
          {
            id: "based-on",
            heading: "De onde vem",
            blocks: [
              `O ${BRAND} é baseado no agentes.chat, da Codari Global, LLC (https://agentes.chat), um projeto de código aberto sob a licença AGPL-3.0.`,
              "Também inclui código modificado do MausBot (OpenMausBot, https://mausbot.com), de Milind Soni e contribuidores, sob a licença Apache-2.0.",
              "Esta documentação parte da documentação desse projeto, adaptada ao nosso produto.",
            ],
          },
          {
            id: "ours",
            heading: "O que é nosso",
            blocks: [
              `O nome ${BRAND}, a identidade visual e as mudanças feitas sobre o projeto são nossos.`,
              "“agentes”, “agentes.chat” e os logotipos deles são marcas da Codari Global, LLC, citadas aqui só para dizer de onde o trabalho vem.",
            ],
          },
          {
            id: "license",
            heading: "Licença e código-fonte",
            blocks: [
              `O ${BRAND} é distribuído sob a mesma licença, a AGPL-3.0. O código-fonte desta versão está em **Configurações › Sobre**, em **Código-fonte**.`,
            ],
          },
        ],
      }
    : {
        title: "Open source",
        summary: `${BRAND} is built on an open source project.`,
        sections: [
          {
            id: "based-on",
            heading: "Where it comes from",
            blocks: [
              `${BRAND} is based on agentes.chat by Codari Global, LLC (https://agentes.chat), an open source project under the AGPL-3.0 license.`,
              "It also includes modified code from MausBot (OpenMausBot, https://mausbot.com) by Milind Soni and contributors, under the Apache-2.0 license.",
              "These docs start from that project's docs, adapted to our product.",
            ],
          },
          {
            id: "ours",
            heading: "What is ours",
            blocks: [
              `The ${BRAND} name, the visual identity and the changes made on top of the project are ours.`,
              "“agentes”, “agentes.chat” and their logos are trademarks of Codari Global, LLC, named here only to say where the work comes from.",
            ],
          },
          {
            id: "license",
            heading: "License and source code",
            blocks: [
              `${BRAND} is distributed under the same license, AGPL-3.0. This version's source code is in **Settings › About**, under **Source code**.`,
            ],
          },
        ],
      };
}
