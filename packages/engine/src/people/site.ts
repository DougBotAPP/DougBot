import { decodeEntities, htmlToText } from "@dougbot/adapters";
import { TtlCache } from "../cache";
import { type HiddenInstructions, pageHost, screenHtmlPage } from "../hidden-instructions";
import { createPublicReader, type PublicReadDeps } from "../public-read";
import { cnpjsIn } from "./cnpj";
import { domainOf, isMailProvider } from "./mail-domains";
import { type Company, phoneText } from "./register";
import { digits, plain, squeezed } from "./text";

/**
 * A company's own site, found from the register and proven to be its own, and the ways to reach it that the site
 * publishes (docs/adr/doug-0199-people-search.md §5). Nothing is guessed: an address shown is one somebody wrote on
 * that site for the public to use.
 */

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

/** Opens public pages only (`createPublicReader`), what each hid for agents cut out. */
export function createSiteReader(deps: PublicReadDeps) {
  const open = createPublicReader(deps);
  return async (raw: string, orgId: string, signal?: AbortSignal): Promise<SitePage | null> => {
    const got = await open(raw, orgId, { signal });
    if (!got) return null;
    const url = got.url.toString();
    const screened = screenHtmlPage(url, got.body);
    return { url, host: got.url.host, html: screened.html, text: screened.text, hidden: screened.report };
  };
}
export type SiteReader = ReturnType<typeof createSiteReader>;

/** Boxes that aren't there to be written to about business: privacy officers, robots, other people's. */
const NOT_FOR_US =
  /^(?:dpo|lgpd|privacidade|privacy|encarregado|no-?reply|nao-?responda|naoresponda|abuse|postmaster|webmaster|hostmaster|seu|seuemail|email|exemplo|example|nome|name|user|usuario|teste|test)(?:[._-].*)?@|@(?:.*\.)?(?:sentry\.io|wixpress\.com|example\.com|exemplo\.com(?:\.br)?|dominio\.com(?:\.br)?|email\.com|seudominio\.com(?:\.br)?|domain\.com)$|\.(?:png|jpe?g|gif|webp|svg|css|js)$/i;

const EMAIL = /[a-z0-9][a-z0-9._%+-]{0,63}@(?:[a-z0-9-]+\.)+[a-z]{2,15}/gi;
const HREF_RE = /href\s*=\s*["']([^"']{1,500})["']/gi;
const MAILTO_RE = /^mailto:/i;
const TEL_RE = /^tel:/i;
const WHATSAPP_RE = /(?:wa\.me\/|whatsapp\.com\/send|whatsapp:\/\/send)/i;
const WA_ME_RE = /wa\.me\/(\+?\d+)/i;
const WA_PHONE_RE = /phone=([^&]+)/i;
const SOCIAL_RE =
  /^https?:\/\/(?:[\w-]+\.)?(instagram\.com|linkedin\.com\/(?:company|in)|facebook\.com)\/([\w.%-]{2,80})/i;
const SOCIAL_SKIP_RE = /^(?:p|reel|reels|explore|sharer(?:\.php)?|share|tr|plugins|dialog)$/i;
const CONTACT_PAGE_RE = /^(?:contatos?|contact|contact us|fale conosco|atendimento|fale com a gente)(?: html?| php)?$/;
const TEAM_PAGE_RE =
  /^(?:(?:nossa |a )?equipe|(?:nosso )?time|team|quem somos|sobre|sobre (?:nos|a .{2,30}|o .{2,30})|about(?: us)?|(?:nosso )?corpo clinico|(?:nossos )?profissionais|diretoria|lideranca|socios)(?: html?| php)?$/;
const PAGE_HINT_RE =
  /contato|contact|fale|atendimento|equipe|time|team|quem|sobre|about|clinico|profissionais|diretoria|lideranca|socios/i;
const JSON_EMAIL_RE = /"email"\s*:\s*"[^"]{3,100}"/gi;
const PHONE_LINK_RE = /(?:tel:|wa\.me\/|phone=)[^"'&]{6,30}/gi;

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
  let baseUrl: URL | null = null;
  try {
    baseUrl = new URL(page.url);
  } catch {
    // Malformed page URL: skip same-site page resolution, still collect direct contacts.
  }
  const baseHost = baseUrl?.host ?? "";
  const baseIsRoot = baseUrl?.pathname === "/";
  const baseHasPageHint = baseUrl !== null && PAGE_HINT_RE.test(baseUrl.pathname);

  const emails = new Set<string>();
  const whatsapp = new Set<string>();
  const phones = new Set<string>();
  const social = new Set<string>();
  let contactUrl: string | null = null;
  let contactDepth = 4;
  let teamUrl: string | null = null;
  let teamDepth = 4;

  const addEmail = (raw: string) => {
    if (emails.size >= 6) return;
    const e = raw.toLowerCase().replace(/\.+$/, "");
    if (!NOT_FOR_US.test(e)) emails.add(e);
  };

  HREF_RE.lastIndex = 0;
  for (let m = HREF_RE.exec(page.html); m; m = HREF_RE.exec(page.html)) {
    const raw = m[1] as string;
    const h = (raw.includes("&") ? decodeEntities(raw) : raw).trim();
    if (!h) continue;
    const c0 = h.charCodeAt(0);
    if (c0 === 35 && baseIsRoot) continue;
    if ((c0 === 109 || c0 === 77) && MAILTO_RE.test(h)) {
      if (emails.size < 6) {
        try {
          const part = decodeURIComponent(h.slice(7).split("?")[0] ?? "");
          const ms = part.match(EMAIL);
          if (ms) for (const e of ms) addEmail(e);
        } catch {
          // Malformed percent-encoding in mailto: skip.
        }
      }
      continue;
    }
    if ((c0 === 116 || c0 === 84) && TEL_RE.test(h)) {
      if (phones.size < 4) {
        const p = phoneText(digits(h).replace(/^0?55(?=\d{10,11}$)/, ""));
        if (p) phones.add(p);
      }
      continue;
    }
    if (whatsapp.size < 3 && WHATSAPP_RE.test(h)) {
      const d = digits(WA_ME_RE.exec(h)?.[1] ?? WA_PHONE_RE.exec(h)?.[1] ?? "");
      if (d.length >= 12 && d.length <= 13 && d.startsWith("55")) {
        whatsapp.add(`+55 ${phoneText(d.slice(2)) ?? d.slice(2)}`);
      }
    }
    if (social.size < 4 && (c0 === 104 || c0 === 72)) {
      const sm = SOCIAL_RE.exec(h);
      if (sm && !SOCIAL_SKIP_RE.test(sm[2] as string)) {
        social.add(`https://www.${(sm[1] as string).toLowerCase()}/${sm[2]}`);
      }
    }
    // By the last part of the address, the shallowest first: "/quem-somos", never "/products/team-tools/pricing".
    if (baseUrl !== null && (contactDepth > 1 || teamDepth > 1) && (baseHasPageHint || PAGE_HINT_RE.test(h))) {
      try {
        const u = new URL(h, baseUrl);
        if (!u.protocol.startsWith("http") || u.host !== baseHost || u.pathname === "/") continue;
        const path = u.pathname;
        let depth = 0;
        let lastStart = 0;
        let lastEnd = 0;
        let i = 0;
        while (i < path.length) {
          while (i < path.length && path.charCodeAt(i) === 47) i++;
          if (i >= path.length) break;
          const s = i;
          while (i < path.length && path.charCodeAt(i) !== 47) i++;
          depth++;
          lastStart = s;
          lastEnd = i;
          if (depth > 3) break;
        }
        if (depth === 0 || depth > 3 || (depth >= contactDepth && depth >= teamDepth)) continue;
        const seg = plain(path.slice(lastStart, lastEnd));
        if (depth < contactDepth && CONTACT_PAGE_RE.test(seg)) {
          u.hash = "";
          contactUrl = u.toString();
          contactDepth = depth;
        }
        if (depth < teamDepth && TEAM_PAGE_RE.test(seg)) {
          u.hash = "";
          teamUrl = u.toString();
          teamDepth = depth;
        }
      } catch {
        // Unresolvable href: skip.
      }
    }
  }
  if (emails.size < 6) {
    const textEmails = page.text.match(EMAIL);
    if (textEmails) for (const e of textEmails) addEmail(e);
  }
  if (emails.size < 6) {
    const jsonEmails = page.html.match(JSON_EMAIL_RE);
    if (jsonEmails) {
      for (const j of jsonEmails) {
        const ms = j.match(EMAIL);
        if (ms) for (const e of ms) addEmail(e);
      }
    }
  }
  return {
    emails: [...emails],
    whatsapp: [...whatsapp],
    phones: [...phones],
    social: [...social],
    pages: { contact: contactUrl, team: teamUrl },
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
  const cnpjRoot = company.cnpj.slice(0, 8);
  if (cnpjsIn(page.text).some((c) => c.slice(0, 8) === cnpjRoot)) return "cnpj";
  if (company.phones.length > 0) {
    const numbers = digits(page.text) + digits((page.html.match(PHONE_LINK_RE) ?? []).join(" "));
    if (
      company.phones.some((p) => {
        const dp = digits(p);
        return numbers.includes(dp.slice(-8)) && numbers.includes(dp);
      })
    ) {
      return "phone";
    }
  }
  let addrWords = "";
  let addrNum = "";
  if (company.address) {
    const [street = "", number = ""] = company.address.split(/,\s*(?=\S+$)/);
    const words = plain(street).split(" ").slice(1).join(" ");
    if (words.length > 5 && number.length > 1) {
      addrWords = words;
      addrNum = ` ${plain(number)} `;
    }
  }
  const host = page.host.replace(/^www\./, "");
  const domainMatch = Boolean(company.domain && (host === company.domain || host.endsWith(`.${company.domain}`)));
  if (!addrWords && !domainMatch) return null;
  const text = plain(page.text);
  if (addrWords && text.includes(addrWords) && text.includes(addrNum)) return "address";
  if (domainMatch) {
    // The mailbox's domain is the company's when the page also speaks of it.
    const named = plain(company.name)
      .split(" ")
      .filter((w) => w.length > 3);
    const hostSq = squeezed(host);
    if (text.includes(plain(company.city)) || named.some((w) => text.includes(w) || hostSq.includes(w)))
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
