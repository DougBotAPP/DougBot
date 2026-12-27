import { decodeEntities } from "@dougbot/adapters";
import { cutText, editDistance } from "./format";
import { createPublicReader, type PublicReadDeps } from "./public-read";

/**
 * The page an address that answers "not found" was meant to be. An agent opens an address it remembers or guesses, and
 * the site keeps that page under another one: what the site lists of itself (the folders above the address, its start
 * page, its map) says which. Only that site is asked, for public pages, and no service is paid.
 */

/** A page a site lists: its address, and the words of the link to it. */
export interface SiteLink {
  url: string;
  title: string;
}

/** The most links read from one page or map, and of a whole site; of one link, the attributes and the words. */
const LINKS_MAX = 5000;
const SITE_LINKS_MAX = 6000;
const ATTRIBUTES_MAX = 2000;
const LABEL_MAX = 600;
const TITLE_MAX = 80;
/** How many folders above the address are opened, the nearest first. */
const FOLDERS_MAX = 3;
/** How many pages an answer names. */
export const NEAR_MAX = 8;
/** Below this share of the asked address's words, a page isn't called near. */
const NEAR_BAR = 0.34;

/** How long the whole look may take, and how many maps of a long list are read. */
const LOOK_MS = 8000;
const MAPS_READ = 3;
const MAP_TYPES = /xml|text\/plain/i;

/** `nearestPages` of a site read now: its own links and maps, whatever answered in `LOOK_MS`. */
export function createSiteLook(deps: PublicReadDeps) {
  const read = createPublicReader(deps);
  return async (asked: URL, orgId: string, signal?: AbortSignal): Promise<ReturnType<typeof nearestPages>> => {
    const limit = AbortSignal.timeout(LOOK_MS);
    const stop = signal ? AbortSignal.any([signal, limit]) : limit;
    // A place that can't be read, or not in time, says nothing.
    const open = (url: string, types?: RegExp) =>
      read(url, orgId, { signal: stop, ...(types ? { types } : {}) }).catch(() => null);
    const ownMap = `${asked.origin}/sitemap.xml`;
    const [places, map, robots] = await Promise.all([
      Promise.all(placesAbove(asked).map((url) => open(url))),
      open(ownMap, MAP_TYPES),
      open(`${asked.origin}/robots.txt`, MAP_TYPES),
    ]);
    const first = mapAddresses(map?.body ?? "");
    const named = new Set([...first.maps, ...robotsMaps(robots?.body ?? "")]);
    named.delete(ownMap);
    const more = await Promise.all(
      likelyMaps(asked, [...named])
        .slice(0, MAPS_READ)
        .map((url) => open(url, MAP_TYPES)),
    );
    const mapped = likeliestFirst(asked, [...first.pages, ...more.flatMap((m) => mapAddresses(m?.body ?? "").pages)]);
    const links = places.map((page) => (page ? pageLinks(page.body, page.url.href) : []));
    const listed = [...links.flat(), ...mapped.map((url) => ({ url, title: "" }))];
    return nearestPages(asked, listed.slice(0, SITE_LINKS_MAX), links.at(-1));
  };
}

/** Where to look on the asked page's own site: the folders above it, the nearest first, and its start page. */
export function placesAbove(asked: URL): string[] {
  const parts = asked.pathname.split("/").filter(Boolean);
  const folders: string[] = [];
  for (let n = parts.length - 1; n > 0; n--) folders.push(`${asked.origin}/${parts.slice(0, n).join("/")}`);
  // The nearest ones, and the top one, which is often a section's own list.
  const picked = folders.length > FOLDERS_MAX ? [...folders.slice(0, FOLDERS_MAX - 1), ...folders.slice(-1)] : folders;
  return [...picked, `${asked.origin}/`];
}

/** The links of a page, in its order, each address once. Read by index: the time is the page's length. */
export function pageLinks(html: string, base: string): SiteLink[] {
  const out = new Map<string, SiteLink>();
  const open = /<a\s/gi;
  for (let m = open.exec(html); m && out.size < LINKS_MAX; m = open.exec(html)) {
    const end = html.indexOf(">", open.lastIndex);
    if (end < 0) break;
    const attrs = html.slice(open.lastIndex, Math.min(end, open.lastIndex + ATTRIBUTES_MAX));
    const href = /(?:^|\s)href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i.exec(attrs);
    const url = addressOf(decodeEntities((href?.[1] ?? href?.[2] ?? href?.[3] ?? "").trim()), base);
    open.lastIndex = end + 1;
    if (!url) continue;
    const label = html.slice(end + 1, end + 1 + LABEL_MAX);
    const close = label.search(/<\/a\s*>/i);
    const title = labelText(close < 0 ? "" : label.slice(0, close));
    const seen = out.get(url);
    if (!seen) out.set(url, { url, title });
    else if (!seen.title) seen.title = title;
  }
  return [...out.values()];
}

/** The addresses of a site's map (sitemaps.org): its pages, or, when it is a list of maps, those. */
export function mapAddresses(xml: string): { pages: string[]; maps: string[] } {
  const found: string[] = [];
  const loc = /<loc>\s*(?:<!\[CDATA\[)?\s*([^<\]\s]+)/gi;
  for (let m = loc.exec(xml); m && found.length < LINKS_MAX; m = loc.exec(xml)) {
    const url = addressOf(decodeEntities(m[1] as string));
    if (url) found.push(url);
  }
  return /<sitemapindex[\s>]/i.test(xml.slice(0, 4000)) ? { pages: [], maps: found } : { pages: found, maps: [] };
}

/** The maps a `robots.txt` names. */
export const robotsMaps = (robots: string): string[] =>
  [...robots.matchAll(/^[ \t]*sitemap[ \t]*:[ \t]*(\S+)/gim)].flatMap((m) => addressOf(m[1] as string) ?? []);

/** A site's maps, the one likeliest to hold the asked page first. */
export function likelyMaps(asked: URL, maps: readonly string[]): string[] {
  const wanted = new Set(partsOf(asked).flat());
  const score = (url: string) => {
    const words = partsOf(new URL(url)).flat();
    return (
      words.filter((w) => wanted.has(w)).length * 2 + (words.some((w) => /^(?:pages?|paginas?|main)$/.test(w)) ? 1 : 0)
    );
  };
  return maps
    .map((url, i) => ({ url, i, score: score(url) }))
    .sort((a, b) => b.score - a.score || a.i - b.i)
    .map((m) => m.url);
}

/** Of a big site's many addresses, the ones with the start of a word of the asked one, then the others. */
function likeliestFirst(asked: URL, urls: readonly string[]): string[] {
  const starts = tellingWords(partsOf(asked).flat()).flatMap((w) => (w.length > 3 ? w.slice(0, 5) : []));
  const likely = new Set(urls.filter((url) => starts.some((start) => url.includes(start))));
  return [...likely, ...urls.filter((url) => !likely.has(url))];
}

/**
 * Of what a site lists, the page that is the asked one under its real address (`same`, null when that isn't plain),
 * and the nearest ones, best first, `menu` (the start page's own links) filling the rest.
 */
export function nearestPages(
  asked: URL,
  listed: readonly SiteLink[],
  menu: readonly SiteLink[] = [],
): { same: SiteLink | null; near: SiteLink[] } {
  const wanted = partsOf(asked);
  const pages = distinct(asked, listed);
  const same = samePage(asked, wanted, pages);
  const closeness = closenessTo(wanted);
  const near = pages
    .map((page, i) => ({ page, i, score: closeness(page) }))
    .filter((p) => p.score >= NEAR_BAR)
    .sort((a, b) => b.score - a.score || a.page.parts.length - b.page.parts.length || a.i - b.i)
    .slice(0, NEAR_MAX)
    .map((p) => p.page);
  const named = new Set(near.map((p) => p.key));
  for (const page of distinct(asked, menu)) {
    if (near.length >= NEAR_MAX) break;
    if (!named.has(page.key) && page.parts.length > 0) {
      named.add(page.key);
      near.push(page);
    }
  }
  return { same: same && plainLink(same), near: near.map(plainLink) };
}

type Page = SiteLink & { parts: string[][]; key: string };

const plainLink = ({ url, title }: Page): SiteLink => ({ url, title });

/** The site's own pages among `links`, one for each: another language's copy is the same page. */
function distinct(asked: URL, links: readonly SiteLink[]): Page[] {
  const out = new Map<string, Page>();
  const askedHost = bareHost(asked);
  const askedHref = asked.href;
  for (const link of links) {
    const url = new URL(link.url);
    if (!sameSiteHost(askedHost, bareHost(url)) || url.href === askedHref || NOT_A_PAGE.test(url.pathname)) continue;
    const parts = partsOf(url);
    const key = `${keyOf(parts)}${url.search}`;
    const seen = out.get(key);
    if (!seen) out.set(key, { ...link, parts, key });
    else if (!seen.title) seen.title = link.title;
  }
  return [...out.values()];
}

/** A picture, a file of the site's own code, a feed: listed by a site, and never the page somebody asked for. */
const NOT_A_PAGE =
  /\.(?:png|jpe?g|gif|webp|avif|svg|ico|css|js|mjs|woff2?|ttf|rss|atom|xml|zip|mp[34]|webm)$|\/(?:feed|rss)\/?$/i;

const bareHost = (url: URL) => url.hostname.toLowerCase().replace(/^www\./, "");

/** The same site: one host, with or without `www.`, or one under the other (`docs.acme.com` and `acme.com`). */
function sameSiteHost(x: string, y: string): boolean {
  return x === y || x.endsWith(`.${y}`) || y.endsWith(`.${x}`);
}

const LANGUAGES = "en|pt|es|fr|de|it|ja|ko|zh|ru|nl|pl|tr|ar|sv|da|fi|no|nb|cs|uk|he|hi|id|th|vi|el|hu|ro|ca";
const LANGUAGE = new RegExp(`^(?:${LANGUAGES})(?:[-_][a-z]{2,4})?$`, "i");
/** The folder a documentation keeps its newest version in: the same page with or without it. */
const NEWEST = /^(?:latest|stable|current)$/i;
const ENDING = /\.(?:html?|xhtml|php\d?|aspx?|jsp|mdx?)$/i;
const START_FILE = /^(?:index|default|home)$/i;

/** An address's folders and name, each as its words; languages, "latest", endings and `index` say nothing of the page. */
function partsOf(url: URL): string[][] {
  const raw = url.pathname.split("/").filter(Boolean).map(decoded);
  const last = raw.length - 1;
  return raw
    .map((part, i) => (i === last ? part.replace(ENDING, "") : part))
    .filter(
      (part, i) => !(i < last && (LANGUAGE.test(part) || NEWEST.test(part))) && !(i === last && START_FILE.test(part)),
    )
    .map(wordsOf)
    .filter((words) => words.length > 0);
}

const keyOf = (parts: string[][]) => parts.map((words) => words.join("-")).join("/");

function decoded(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/** Words with no accents, case or marks; `gettingStarted` is two. */
function wordsOf(text: string): string[] {
  // What nearly every address is written in.
  if (/^[a-z\d_.-]*$/.test(text)) return text.split(/[_.-]+/).filter(Boolean);
  return text
    .replace(/([a-z\d])([A-Z])/g, "$1 $2")
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

/**
 * The asked page itself under another address: the same words in the same folders (a language, an ending, capitals or a
 * bar apart); the same long name in another folder, on one page alone; or its name a letter off in the same folder.
 * Anything less is only named, for the agent to choose.
 */
const splitPlainKey = (key: string): [folder: string, name: string] => {
  const slash = key.lastIndexOf("/");
  return slash < 0 ? ["", key] : [key.slice(0, slash), key.slice(slash + 1)];
};

function samePage(asked: URL, wanted: string[][], pages: readonly Page[]): Page | null {
  if (wanted.length === 0 || asked.search) return null;
  const key = keyOf(wanted);
  const exact = pages.find((p) => p.key === key);
  if (exact) return exact;
  const [folder, name] = splitPlainKey(key);
  const distinctive = isDistinctive(name);
  let movedHit: Page | null = null;
  let movedCount = 0;
  let misspelledHit: Page | null = null;
  let misspelledCount = 0;
  for (const p of pages) {
    if (p.parts.length === 0 || p.key.includes("?")) continue;
    const [pFolder, pName] = splitPlainKey(p.key);
    if (distinctive && pName === name) {
      movedCount += 1;
      movedHit = p;
    }
    if (pFolder === folder && isMisspelled(name, pName)) {
      misspelledCount += 1;
      misspelledHit = p;
    }
  }
  if (distinctive) {
    if (movedCount === 1) return movedHit;
    if (movedCount > 1) return null;
  }
  return misspelledCount === 1 ? misspelledHit : null;
}

/** A name two pages of a site wouldn't share by chance: two words of some length, or one long one. */
const isDistinctive = (name: string) => (name.includes("-") ? name.length >= 9 : name.length >= 12);

/** One letter off (two in a long name), and never a digit: `plan-2024` and `plan-2025` are two pages. */
function isMisspelled(a: string, b: string): boolean {
  if (a.length < 6 || Math.abs(a.length - b.length) > 2 || digitsOf(a) !== digitsOf(b)) return false;
  return editDistance(a, b) <= (a.length >= 12 ? 2 : 1);
}

const digitsOf = (text: string) => text.replace(/\D+/g, " ").trim();

/**
 * How much of the asked address a page says, 0 to 1: its name counts most, a long name about more things less. A site
 * repeats its words thousands of times, so how like each is to an asked one is worked out once.
 */
function closenessTo(wanted: string[][]): (page: Page) => number {
  const name = tellingWords(wanted.at(-1) ?? []);
  const folders = tellingWords(wanted.slice(0, -1).flat());
  const total = name.length * NAME_WEIGHT + folders.length;
  if (total === 0) return () => 0;
  const allWanted = [...name, ...folders];
  const known = new Map<string, Map<string, number>>(allWanted.map((word) => [word, new Map()]));
  const likeCached = (word: string, other: string) => {
    const seen = known.get(word) as Map<string, number>;
    let like = seen.get(other);
    if (like === undefined) {
      like = likeness(word, other);
      seen.set(other, like);
    }
    return like;
  };
  const best = (word: string, among: readonly string[]) => {
    const seen = known.get(word) as Map<string, number>;
    let top = 0;
    for (const other of among) {
      let like = seen.get(other);
      if (like === undefined) {
        like = likeness(word, other);
        seen.set(other, like);
      }
      if (like > top) top = like;
    }
    return top;
  };
  return (page) => {
    const own = page.parts.at(-1) ?? [];
    const label = page.title ? wordsOf(page.title) : [];
    const anywhere = (word: string) => {
      let top = 0;
      for (const part of page.parts) top = Math.max(top, best(word, part));
      return top;
    };
    let got = 0;
    for (const word of name) {
      got += NAME_WEIGHT * Math.max(best(word, own), 0.8 * anywhere(word), 0.8 * best(word, label));
    }
    for (const word of folders) got += Math.max(anywhere(word), 0.5 * best(word, label));
    if (got / total < NEAR_BAR) return 0;
    let beside = 0;
    for (const w of tellingWords(own)) {
      let matched = false;
      for (const word of allWanted) {
        if (likeCached(word, w) > 0) {
          matched = true;
          break;
        }
      }
      if (!matched) beside += 1;
    }
    return (got / total) * (1 - Math.min(0.25, 0.05 * beside));
  };
}

const NAME_WEIGHT = 3;
const SMALL_WORDS = new Set(
  "a an and as at de da das do dos e el em en for in la na no of on or os para por the to y".split(" "),
);

const tellingWords = (words: readonly string[]) => {
  const telling = words.filter((w) => !SMALL_WORDS.has(w));
  return telling.length > 0 ? telling : [...words];
};

/** What sites call the same page of a menu, in the languages agents here write in. */
const SAME_THING: readonly ReadonlySet<string>[] = [
  "pricing price prices plans plan planos plano precos preco valores tarifas precios planes",
  "about sobre company empresa quem somos acerca nosotros institucional",
  "contact contacts contato contatos contacto fale",
  "products product produtos produto productos shop store loja tienda catalogo catalog colecao colecoes collections",
  "services service servicos servico servicios solucoes solutions",
  "docs doc documentation documentacao documentacion manual reference referencia",
  "blog news noticias artigos articles posts",
  "help support ajuda suporte ayuda soporte faq duvidas",
  "team equipe time equipo people",
  "careers jobs vagas carreiras empleo",
  "cases clientes customers portfolio projetos projects proyectos trabalhos work",
  "features recursos funcionalidades funciones",
  "privacy privacidade privacidad",
  "terms termos terminos",
].map((line) => new Set(line.split(" ")));

/** Bitmask per word across `SAME_THING` groups for O(1) synonym checks. */
const SAME_GROUP: ReadonlyMap<string, number> = (() => {
  const map = new Map<string, number>();
  SAME_THING.forEach((group, i) => {
    const bit = 1 << i;
    for (const word of group) map.set(word, (map.get(word) ?? 0) | bit);
  });
  return map;
})();

/** 1 the same word, 0.8 another form or name of it, 0 another word. */
function likeness(a: string, b: string): number {
  if (a === b) return 1;
  if (/\d/.test(a) || /\d/.test(b)) return 0;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  if (short.length >= 4 && long.startsWith(short) && long.length - short.length <= 3) return 0.8;
  if (short.length >= 6 && commonStart(a, b) >= Math.max(5, long.length * 0.65)) return 0.8;
  if (short.length >= 6 && long.length - short.length <= 1 && editDistance(a, b) === 1) return 0.8;
  const ga = SAME_GROUP.get(a);
  return ga !== undefined && (ga & (SAME_GROUP.get(b) ?? 0)) !== 0 ? 0.8 : 0;
}

function commonStart(a: string, b: string): number {
  let n = 0;
  while (n < a.length && a[n] === b[n]) n++;
  return n;
}

/** An http(s) address as `https://`, without its fragment; null for anything else. */
function addressOf(raw: string, base?: string): string | null {
  if (!raw || raw.startsWith("#")) return null;
  try {
    const url = new URL(raw, base);
    if (url.protocol === "http:") url.protocol = "https:";
    if (url.protocol !== "https:" || url.username || url.password) return null;
    url.hash = "";
    return url.href;
  } catch {
    return null;
  }
}

/** A link's words on one line, its tags left out. */
const labelText = (html: string) =>
  cutText(
    decodeEntities(html.replace(/<[^<>]*>/g, " "))
      .replace(/\s+/g, " ")
      .trim(),
    TITLE_MAX,
  );
