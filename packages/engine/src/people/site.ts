import { decodeEntities, htmlToText } from "@dougbot/adapters";
import { TtlCache } from "../cache";
import { type HiddenInstructions, pageHost, screenHtmlPage } from "../hidden-instructions";
import { assertPublicHttpsUrl, type ResolveHost } from "../net-guard";
import { cnpjsIn } from "./cnpj";
import { bodyOf } from "./http";
import { domainOf, isMailProvider } from "./mail-domains";
import { type Company, phoneText } from "./register";
import { digits, plain, squeezed } from "./text";

/**
 * A company's own site, found from the register and proven to be its own, and the ways to reach it that the site
 * publishes (docs/adr/doug-0199-people-search.md §5). Nothing is guessed: an address shown is one somebody wrote on
 * that site for the public to use.
 */

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

export interface SitePage {
  url: string;
  host: string;
  html: string;
  text: string;
  hidden: HiddenInstructions;
}

export interface SiteContacts {
  emails: string[];
  whatsapp: string[];
  phones: string[];
  social: string[];
  /** Pages of the same site worth a look, by what they are. */
  pages: { contact: string | null; team: string | null };
  /** People the page names in its structured data. */
  people: { name: string; role: string | null }[];
}

export interface CompanySite {
  url: string;
  host: string;
  /** What on the site is the company's own in the register. */
  proof: "cnpj" | "phone" | "address" | "mailbox";
  contacts: SiteContacts;
  hidden: HiddenInstructions[];
}

const USER_AGENT = "Mozilla/5.0 (compatible; DougBot; +https://dougbot.app)";
const MAX_BYTES = 700 * 1024;
const MAX_HOPS = 4;
const PAGE_MS = 4000;

/** Opens public pages only, every hop checked, and only their first part. */
export function createSiteReader(deps: {
  fetch: Fetch;
  resolveHost?: ResolveHost | undefined;
  /** The workspace's own way out, when it has one (`EgressFetch.wayOut`). */
  lent?: ((orgId: string) => Promise<Fetch | null>) | undefined;
}) {
  return async (raw: string, orgId: string, signal?: AbortSignal): Promise<SitePage | null> => {
    const wait = AbortSignal.timeout(PAGE_MS);
    const stop = signal ? AbortSignal.any([signal, wait]) : wait;
    const lent = await deps.lent?.(orgId).catch(() => null);
    let next = raw;
    try {
      for (let hop = 0; hop <= MAX_HOPS; hop++) {
        const at = await assertPublicHttpsUrl(next.replace(/^http:\/\//i, "https://"), deps.resolveHost);
        const init: RequestInit = {
          redirect: "manual",
          headers: { "user-agent": USER_AGENT, accept: "text/html,*/*;q=0.5", "accept-language": "pt-BR,pt;q=0.9" },
          signal: stop,
        };
        const res = await (lent
          ? lent(at.toString(), init).catch(() => deps.fetch(at.toString(), init))
          : deps.fetch(at.toString(), init));
        const location = res.headers.get("location");
        if (res.status >= 300 && res.status < 400 && location) {
          await res.body?.cancel();
          next = new URL(location, at).toString();
          continue;
        }
        if (!res.ok || !/html/i.test(res.headers.get("content-type") ?? "text/html")) {
          await res.body?.cancel();
          return null;
        }
        const html = new TextDecoder().decode(await bodyOf(res, MAX_BYTES, { cut: true, signal: stop }));
        const screened = screenHtmlPage(at.toString(), html);
        return { url: at.toString(), host: at.host, html: screened.html, text: screened.text, hidden: screened.report };
      }
    } catch {
      signal?.throwIfAborted();
    }
    return null;
  };
}
export type SiteReader = ReturnType<typeof createSiteReader>;

/** Boxes that aren't there to be written to about business: privacy officers, robots, other people's. */
const NOT_FOR_US =
  /^(?:dpo|lgpd|privacidade|privacy|encarregado|no-?reply|nao-?responda|naoresponda|abuse|postmaster|webmaster|hostmaster|seu|seuemail|email|exemplo|example|nome|name|user|usuario|teste|test)(?:[._-].*)?@|@(?:.*\.)?(?:sentry\.io|wixpress\.com|example\.com|exemplo\.com(?:\.br)?|dominio\.com(?:\.br)?|email\.com|seudominio\.com(?:\.br)?|domain\.com)$|\.(?:png|jpe?g|gif|webp|svg|css|js)$/i;

const EMAIL = /[a-z0-9][a-z0-9._%+-]{0,63}@(?:[a-z0-9-]+\.)+[a-z]{2,15}/gi;

const unique = (list: string[], max: number) => [...new Set(list)].slice(0, max);

/** The people a page's structured data names (schema.org `Person`, `founder`, `employee`). */
function peopleOf(html: string): SiteContacts["people"] {
  const out: SiteContacts["people"] = [];
  const take = (v: unknown, depth: number): void => {
    if (depth > 8 || out.length >= 12) return;
    if (Array.isArray(v)) {
      for (const x of v) take(x, depth + 1);
      return;
    }
    if (!v || typeof v !== "object") return;
    const o = v as Record<string, unknown>;
    const types = [o["@type"]].flat();
    if (types.includes("Person") && typeof o.name === "string" && plain(o.name).split(" ").length > 1)
      out.push({
        name: o.name.trim().slice(0, 80),
        role: typeof o.jobTitle === "string" ? o.jobTitle.slice(0, 80) : null,
      });
    for (const x of Object.values(o)) if (x && typeof x === "object") take(x, depth + 1);
  };
  // Each script's end is looked for once, from where it starts: a page of open tags costs no more than its length.
  const open = /<script\b([^<>]{0,400})>/gi;
  const close = /<\/script/gi;
  for (let m = open.exec(html); m; m = open.exec(html)) {
    close.lastIndex = open.lastIndex;
    const end = close.exec(html);
    if (!end) break;
    const body = html.slice(open.lastIndex, end.index);
    open.lastIndex = close.lastIndex;
    if (body.length > 60_000 || !/application\/ld\+json/i.test(m[1] as string)) continue;
    try {
      take(JSON.parse(body), 0);
    } catch {
      // A page's broken data says nothing.
    }
  }
  return out;
}

/** What a page publishes for people to reach the company by. */
export function contactsOf(page: Pick<SitePage, "url" | "html" | "text">): SiteContacts {
  const hrefs = [...page.html.matchAll(/href\s*=\s*["']([^"']{1,500})["']/gi)].map((m) =>
    decodeEntities(m[1] as string).trim(),
  );
  const mailto = hrefs
    .filter((h) => /^mailto:/i.test(h))
    .map((h) => {
      try {
        return decodeURIComponent(h.slice(7).split("?")[0] ?? "");
      } catch {
        return "";
      }
    });
  const emails = [
    ...mailto,
    ...(page.text.match(EMAIL) ?? []),
    ...(page.html.match(/"email"\s*:\s*"[^"]{3,100}"/gi) ?? []),
  ]
    .flatMap((t) => t.match(EMAIL) ?? [])
    .map((e) => e.toLowerCase().replace(/\.+$/, ""))
    .filter((e) => !NOT_FOR_US.test(e));
  const whatsapp = hrefs
    .filter((h) => /(?:wa\.me\/|whatsapp\.com\/send|whatsapp:\/\/send)/i.test(h))
    .map((h) => digits(/wa\.me\/(\+?\d+)/i.exec(h)?.[1] ?? /phone=([^&]+)/i.exec(h)?.[1] ?? ""))
    .filter((d) => d.length >= 12 && d.length <= 13 && d.startsWith("55"))
    .map((d) => `+55 ${phoneText(d.slice(2)) ?? d.slice(2)}`);
  const phones = hrefs
    .filter((h) => /^tel:/i.test(h))
    .map((h) => phoneText(digits(h).replace(/^0?55(?=\d{10,11}$)/, "")))
    .filter((p): p is string => p !== null);
  const social = hrefs.flatMap((h) => {
    const m =
      /^https?:\/\/(?:[\w-]+\.)?(instagram\.com|linkedin\.com\/(?:company|in)|facebook\.com)\/([\w.%-]{2,80})/i.exec(h);
    if (!m || /^(?:p|reel|reels|explore|sharer(?:\.php)?|share|tr|plugins|dialog)$/i.test(m[2] as string)) return [];
    return [`https://www.${(m[1] as string).toLowerCase()}/${m[2]}`];
  });
  const own = hrefs.flatMap((h) => {
    try {
      const u = new URL(h, page.url);
      u.hash = "";
      return u.protocol.startsWith("http") && u.host === new URL(page.url).host && u.pathname !== "/" ? [u] : [];
    } catch {
      return [];
    }
  });
  // By the last part of the address, the shallowest first: "/quem-somos", never "/products/team-tools/pricing".
  const pageLike = (words: RegExp) =>
    own
      .map((u) => ({ u, parts: u.pathname.split("/").filter(Boolean) }))
      .filter(({ parts }) => parts.length <= 3 && words.test(plain(parts.at(-1) ?? "")))
      .sort((x, y) => x.parts.length - y.parts.length)[0]
      ?.u.toString() ?? null;
  return {
    emails: unique(emails, 6),
    whatsapp: unique(whatsapp, 3),
    phones: unique(phones, 4),
    social: unique(social, 4),
    pages: {
      contact: pageLike(/^(?:contatos?|contact|contact us|fale conosco|atendimento|fale com a gente)(?: html?| php)?$/),
      team: pageLike(
        /^(?:(?:nossa |a )?equipe|(?:nosso )?time|team|quem somos|sobre|sobre (?:nos|a .{2,30}|o .{2,30})|about(?: us)?|(?:nosso )?corpo clinico|(?:nossos )?profissionais|diretoria|lideranca|socios)(?: html?| php)?$/,
      ),
    },
    people: peopleOf(page.html),
  };
}

/** The page without what is inside its menus, in one pass: one that never closes takes nothing with it. */
function withoutMenus(html: string): string {
  let out = "";
  let from = 0;
  let start = 0;
  let depth = 0;
  for (const m of html.matchAll(/<(\/?)(?:nav|header|footer)\b[^<>]{0,1000}>/gi)) {
    if (!m[1]) {
      if (depth++ === 0) start = m.index;
    } else if (depth > 0 && --depth === 0) {
      out += `${html.slice(from, start)} `;
      from = m.index + m[0].length;
    }
  }
  return out + html.slice(from);
}

/** A page's own words, without its menus. */
export const bodyText = (html: string): string =>
  htmlToText(withoutMenus(html))
    .split("\n")
    .map((l) => l.trim())
    // A line that is only a link or a bullet is a menu wherever it is.
    .filter((l) => l.length > 2 && !(l.length < 400 && /^[-•*]?\s*\S{0,40}\s*\(https?:[^)]*\)$/.test(l)))
    .join("\n");

/** Why this page is the company's, or null: a name alone is never enough, many companies share one. */
export function proofOf(page: Pick<SitePage, "host" | "html" | "text">, company: Company): CompanySite["proof"] | null {
  if (cnpjsIn(page.text).some((c) => c.slice(0, 8) === company.cnpj.slice(0, 8))) return "cnpj";
  const numbers =
    digits(page.text) + digits((page.html.match(/(?:tel:|wa\.me\/|phone=)[^"'&]{6,30}/gi) ?? []).join(" "));
  if (company.phones.some((p) => numbers.includes(digits(p).slice(-8)) && numbers.includes(digits(p)))) return "phone";
  const text = plain(page.text);
  if (company.address) {
    const [street = "", number = ""] = company.address.split(/,\s*(?=\S+$)/);
    const words = plain(street).split(" ").slice(1).join(" ");
    if (words.length > 5 && number.length > 1 && text.includes(words) && text.includes(` ${plain(number)} `))
      return "address";
  }
  const host = page.host.replace(/^www\./, "");
  if (company.domain && (host === company.domain || host.endsWith(`.${company.domain}`))) {
    // The mailbox's domain is the company's when the page also speaks of it.
    const named = plain(company.name)
      .split(" ")
      .filter((w) => w.length > 3);
    if (text.includes(plain(company.city)) || named.some((w) => text.includes(w) || squeezed(host).includes(w)))
      return "mailbox";
  }
  return null;
}

/** The addresses a company's site may be at: its mailbox's domain, then its trade name. Each still has to be proven. */
export function candidatesFor(company: Company): string[] {
  const out: string[] = [];
  if (company.domain) out.push(company.domain);
  const name = squeezed(company.name.replace(/\b(?:ltda|me|epp|eireli|s\/?a|mei)\b\.?/gi, ""));
  if (name.length >= 6 && name.length <= 40) out.push(`${name}.com.br`, `${name}.com`);
  return [...new Set(out)].slice(0, 3);
}

const KEPT_MS = 12 * 60 * 60_000;
/** "No site found" may be a site that was slow: asked again sooner. */
const NONE_MS = 60 * 60_000;

/** Finds a company's site and reads its ways to be reached, with its contact page when the first shows no email. */
export function createSiteFinder(read: SiteReader) {
  const kept = new TtlCache<CompanySite>(KEPT_MS, 2000);
  const none = new TtlCache<true>(NONE_MS, 4000);
  return async (
    company: Company,
    orgId: string,
    signal?: AbortSignal,
    given?: string | null,
  ): Promise<CompanySite | null> => {
    const key = `${company.cnpj}:${given ?? ""}`;
    const seen = kept.get(key);
    if (seen) return seen;
    if (none.get(key)) return null;
    // All asked at once and taken in order, the surest first; the rest are let go once one is proven.
    const enough = new AbortController();
    const stop = signal ? AbortSignal.any([signal, enough.signal]) : enough.signal;
    const open = async (host: string) =>
      (await read(/^https?:\/\//i.test(host) ? host : `https://${host}/`, orgId, stop)) ??
      (host === company.domain ? await read(`https://www.${host}/`, orgId, stop) : null);
    const pages = [...new Set([...(given ? [given] : []), ...candidatesFor(company)])].map((host) =>
      open(host).catch(() => null),
    );
    for (const coming of pages) {
      const page = await coming;
      signal?.throwIfAborted();
      if (!page) continue;
      const proof = proofOf(page, company);
      if (!proof) continue;
      enough.abort();
      const contacts = contactsOf(page);
      const hidden = [page.hidden];
      if (contacts.emails.length === 0 && contacts.pages.contact) {
        // The site is found by now: running out of time here leaves this page out, not the site.
        const more = await read(contacts.pages.contact, orgId, signal).catch(() => null);
        if (more && more.host === page.host) {
          hidden.push(more.hidden);
          const also = contactsOf(more);
          contacts.emails = also.emails;
          contacts.whatsapp = unique([...contacts.whatsapp, ...also.whatsapp], 3);
          contacts.phones = unique([...contacts.phones, ...also.phones], 4);
          contacts.social = unique([...contacts.social, ...also.social], 4);
        }
      }
      contacts.emails = ownFirst(contacts.emails, page.host);
      const site: CompanySite = { url: `https://${page.host}/`, host: pageHost(page.url), proof, contacts, hidden };
      if (!signal?.aborted) kept.set(key, site);
      return site;
    }
    signal?.throwIfAborted();
    none.set(key, true);
    return null;
  };
}

/** The site's own domain first, then mailboxes at a provider; another company's (the agency that made it) are dropped. */
function ownFirst(emails: string[], host: string): string[] {
  const site = host.replace(/^www\./, "");
  const base = (d: string) => d.split(".")[0] as string;
  const own = emails.filter(
    (e) => domainOf(e) === site || site.endsWith(`.${domainOf(e)}`) || base(domainOf(e)) === base(site),
  );
  return [...own, ...emails.filter((e) => !own.includes(e) && isMailProvider(domainOf(e)))].slice(0, 4);
}

/** Whether a box is a person's: its name has the person's first name, or their initial and last name. */
export function isDirectBox(email: string, person: string): boolean {
  const box = plain((email.split("@")[0] ?? "").replace(/[._-]/g, " "));
  const words = plain(person)
    .split(" ")
    .filter((w) => w.length > 2);
  const first = words[0];
  const last = words.at(-1);
  if (!first || !last || words.length < 2) return false;
  const parts = box.split(" ");
  const joined = parts.join("");
  return (
    parts.includes(first) ||
    joined === first + last ||
    joined === first[0] + last ||
    parts.join(" ") === `${first[0]} ${last}`
  );
}
