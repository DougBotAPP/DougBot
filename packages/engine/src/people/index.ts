import type { AnswerCard } from "@dougbot/ui/answer/cards";
import { nextAnswerIds } from "../answer-cards";
import { TtlCache } from "../cache";
import { cutText } from "../format";
import { hiddenData } from "../hidden-instructions";
import { outboundFetch, type ResolveHost } from "../net-guard";
import { outboundRefusal } from "../outbound";
import type { ToolContext, ToolDefinition, ToolOutput, ToolSource } from "../tools/types";
import { ANSWER_HINT, WEB_USAGE_PROVIDER } from "../web-tools";
import { type Activity, activityCode, findActivities } from "./activities";
import { cnpjOf, cnpjsIn, cnpjText } from "./cnpj";
import { createShared, jsonOf } from "./http";
import type { IndexedCompany } from "./index-format";
import { createCompanyIndex } from "./index-reader";
import { type City, findCity, stateOf } from "./places-br";
import { type Company, createRegister, PEOPLE_HEADERS, parseMinhaReceita } from "./register";
import { bodyText, type CompanySite, createSiteFinder, createSiteReader, isDirectBox } from "./site";
import { plain } from "./text";

/**
 * People and companies, for every agent with nothing to set up (docs/adr/doug-0199-people-search.md): `people_search`
 * finds the companies of a kind in a Brazilian city with who owns each and how to reach it, one company by its name,
 * number or site, and a person or a role on the open web. One call does the whole work in parallel: which companies
 * (the index, else the open register's own search), who owns them (the register), their site, proven to be theirs,
 * and the contacts published on it. Every fact says where it comes from, no address is ever guessed, and nothing of a
 * person is stored by the server.
 */
export const PEOPLE_SEARCH_TOOL = "people_search";

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

/** What a web search gave: results, or the results page as text where only a browser could open it. */
export type PeopleWebSearch = (
  ctx: ToolContext,
  query: string,
  limit: number,
) => Promise<{ cards: AnswerCard[]; text: string } | null>;

export interface PeopleToolDeps {
  /** Where the company index is (`COMPANY_INDEX_URL`); without it, the open register's own search. */
  indexUrl?: string | null;
  fetch?: Fetch;
  resolveHost?: ResolveHost | undefined;
  lent?: (orgId: string) => Promise<Fetch | null>;
  webSearch?: PeopleWebSearch | null;
  usage?: {
    recordExternalUsage(input: {
      orgId: string;
      agentId: string;
      runId?: string;
      kind: "agent";
      provider: string;
      model: string;
      inputTokens: number;
      outputTokens: number;
      costNanoUsd: number;
    }): Promise<unknown>;
  } | null;
  /** Tests: how long a list and one company may take. */
  budget?: { list: number; one: number };
}

const BUDGET = { list: 10_000, one: 15_000 };
/** How long a list waits for each company's site: past it, the register's contacts are the answer. */
const LIST_SITE_MS = 3500;
const LIMIT = { max: 15, usual: 8 };
const LIST_CHARS = 9000;
const ONE_CHARS = 6000;
/** The register's own search is shared by everyone who uses it: asked once for a place, and left alone when it says so. */
const LIVE_SEARCH = "https://minhareceita.org/";
const LIVE_ROWS = 300;
const LIVE_KEPT_MS = 24 * 60 * 60_000;
const LIVE_REST_MS = 2 * 60_000;
const LIVE_WAIT_MS = 8000;
const LIVE_BYTES = 8 * 1024 * 1024;

interface Found {
  company: Company;
  site: CompanySite | null;
}

const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");

/**
 * The agent's own words said back to it, with no address in them: what this tool answers counts as seen on the public
 * web, and an address the agent made is not (docs/adr/0117-injection-hardening.md).
 */
const URL_TOKEN = /:\/\/|www\.|[?=&#%]/i;

const echo = (words: string) =>
  cutText(words.replace(/\S+/g, (token) => (URL_TOKEN.test(token) ? "…" : token)).replace(/[\r\n]+/g, " "), 80);

/** Words that say what a company is, not which one. */
const COMMON = new Set(
  "ltda eireli epp mei slu cia companhia empresa empresas grupo comercio comercial servicos servico industria clinica clinicas consultorio hospital instituto centro escola colegio loja lojas restaurante padaria mercado supermercado farmacia academia salao studio estudio espaco casa oficina auto agencia escritorio advocacia advogados contabilidade consultoria assessoria imobiliaria construtora engenharia transportes hotel pousada distribuidora tecnologia sistemas solucoes brasil the and".split(
    " ",
  ),
);

/** Whether a company goes by the name asked: its own word is there, and most of the rest. */
function goesBy(c: Company, asked: string): boolean {
  const words = plain(asked)
    .split(" ")
    .filter((w) => w.length > 1 && !/^(?:de|da|do|das|dos|em|me|sa)$/.test(w));
  const own = words.filter((w) => !COMMON.has(w));
  const names = ` ${plain(`${c.name} ${c.legalName}`)} `;
  const has = (w: string) => names.includes(` ${w}`);
  if (own.length === 0) return words.length > 0 && words.every(has);
  return has(own[0] as string) && own.filter(has).length * 2 >= own.length;
}

const bare = (host: string) => host.toLowerCase().replace(/^www\./, "");

/** What the register's live search gives, in the index's order: the ones easiest to reach first. */
function rankLive(companies: Company[], openedAfter: number | null, district: string): IndexedCompany[] {
  const score = (c: Company) =>
    (c.phones.length ? 2 : 0) + (c.owners.length ? 1 : 0) + (c.name !== c.legalName ? 1 : 0);
  return companies
    .filter((c) => c.active && !(c.soleTrader && c.name === c.legalName))
    .filter((c) => !openedAfter || Number(c.opened?.slice(0, 4) ?? 0) >= openedAfter)
    .filter((c) => !district || plain(c.district ?? "").includes(plain(district)))
    .sort((a, b) => score(b) - score(a))
    .map((c) => ({ cnpj: c.cnpj, name: c.name, opened: 0, size: 0, district: c.district ?? "", domain: "" }));
}

/** One company of each group: a chain's branches share the first eight digits. */
const onePerGroup = (list: IndexedCompany[]): IndexedCompany[] => {
  const seen = new Set<string>();
  return list.filter((c) => {
    const root = c.cnpj.slice(0, 8);
    return !seen.has(root) && seen.add(root);
  });
};

const placeOf = (c: Company) => [c.address, c.district, `${c.city}/${c.uf}`].filter(Boolean).join(", ");

const PROOFS: Record<CompanySite["proof"], string> = {
  cnpj: "its CNPJ is on it",
  phone: "its registered phone is on it",
  address: "its registered address is on it",
  mailbox: "the domain of its registered mailbox",
};

/** The ways to reach a company, the surest first, each with where it was published. */
function contactLines({ company, site }: Found): string[] {
  const out: string[] = [];
  const person = (email: string) => company.owners.find((o) => isDirectBox(email, o.name));
  for (const email of site?.contacts.emails ?? []) {
    const owner = person(email);
    out.push(`email: ${email} (on its site${owner ? `, ${owner.name}'s` : ", general"})`);
  }
  for (const w of site?.contacts.whatsapp ?? []) out.push(`WhatsApp: ${w} (on its site)`);
  const registered = company.email && !site?.contacts.emails.includes(company.email) ? company.email : null;
  if (registered) {
    const owner = person(registered);
    out.push(`email: ${registered} (in the register${owner ? `, ${owner.name}'s` : ""})`);
  }
  const phones = [
    ...(site?.contacts.phones ?? []).map((p) => `${p} (on its site)`),
    ...company.phones.filter((p) => !site?.contacts.phones.includes(p)).map((p) => `${p} (in the register)`),
  ].slice(0, 3);
  if (phones.length) out.push(`phone: ${phones.join(" · ")}`);
  return out;
}

function ownersLine(c: Company, max: number): string | null {
  if (c.owners.length === 0) return null;
  const shown = c.owners.slice(0, max).map((o) => `${o.name} (${o.role}${o.since ? `, since ${o.since}` : ""})`);
  const more = c.owners.length - shown.length;
  return `who runs it: ${shown.join("; ")}${more > 0 ? `; and ${more} more` : ""}`;
}

function companyLines(id: string, f: Found, full = false): string {
  const c = f.company;
  const contacts = contactLines(f);
  return [
    `[${id}] ${c.name}${c.legalName && plain(c.legalName) !== plain(c.name) && !c.soleTrader ? ` (${c.legalName})` : ""}${c.active ? "" : ` · NOT OPEN: ${c.status}`}`,
    `   ${[c.activity, c.opened ? `opened ${c.opened.slice(0, 4)}` : null, c.size, `CNPJ ${cnpjText(c.cnpj)}`].filter(Boolean).join(" · ")}`,
    full && (c.kind || c.capital)
      ? `   ${[c.kind, c.capital ? `share capital R$ ${c.capital.toLocaleString("pt-BR")}` : null].filter(Boolean).join(" · ")}`
      : null,
    `   ${placeOf(c)}`,
    ownersLine(c, full ? 10 : 3) ? `   ${ownersLine(c, full ? 10 : 3)}` : null,
    ...contacts.slice(0, full ? 10 : 4).map((l) => `   ${l}`),
    contacts.length === 0 ? "   contact: none published that was found" : null,
    f.site ? `   site: ${f.site.url} (${PROOFS[f.site.proof]})` : null,
    f.site?.contacts.social.length ? `   ${f.site.contacts.social.slice(0, full ? 4 : 2).join(" · ")}` : null,
  ]
    .filter((l): l is string => l !== null)
    .join("\n");
}

function cardOf(id: string, f: Found): AnswerCard {
  const c = f.company;
  const where = [c.name, c.address, c.city, c.uf].filter(Boolean).join(", ");
  return {
    id,
    kind: "place",
    title: cutText(c.name, 120),
    url: `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(where)}`,
    site: f.site?.host ?? null,
    // Kept with the message: what the company does, never who its people are.
    text: cutText(c.activity, 200) || null,
    image: null,
    address: placeOf(c),
    phone: f.site?.contacts.whatsapp[0] ?? f.site?.contacts.phones[0] ?? c.phones[0] ?? null,
    website: f.site?.url ?? null,
  };
}

/** As many whole lines as fit: half an address would be another one. */
function fitted(block: string, max: number): string {
  const lines = block.split("\n");
  while (lines.length > 1 && lines.join("\n").length > max) lines.pop();
  return lines.join("\n");
}

/** What the run's steps keep of an answer: which companies, with no person and no way to reach one. */
const keptOf = (head: string[], found: Found[], ids: string[]) =>
  [
    ...head,
    ...found.map(
      (f, i) => `[${ids[i]}] ${f.company.name} · ${f.company.city}/${f.company.uf}${f.site ? ` · ${f.site.url}` : ""}`,
    ),
    "Owners and contacts went to the agent and aren't kept here.",
  ]
    .filter(Boolean)
    .join("\n");

const RULES =
  "Say where a contact comes from when you pass it on. One in the register may be outdated or the accountant's. Never make up an address that isn't here.";

export function createPeopleToolSource(deps: PeopleToolDeps = {}): ToolSource {
  const http: Fetch = deps.fetch ?? ((url, init) => fetch(url, init));
  const register = createRegister({ fetch: http });
  const index = createCompanyIndex({ url: deps.indexUrl, fetch: http });
  const read = createSiteReader({
    fetch: deps.fetch ?? (outboundFetch({ resolveHost: deps.resolveHost }) as Fetch),
    resolveHost: deps.resolveHost,
    lent: deps.lent,
  });
  const findSite = createSiteFinder(read);
  const budget = deps.budget ?? BUDGET;
  const live = new TtlCache<Company[]>(LIVE_KEPT_MS, 100);
  let liveRests = 0;

  /** The register's own search by city and activity, when there is no index. */
  const asking = createShared<Company[] | null>();
  const searchLive = (city: City, activities: Activity[], signal: AbortSignal): Promise<Company[] | null> => {
    const key = `${city.ibge}/${activities.map((a) => a.code).join(",")}`;
    const held = live.get(key);
    if (held) return Promise.resolve(held);
    return asking(key, () => askLive(key, city, activities), signal);
  };
  const askLive = async (key: string, city: City, activities: Activity[]): Promise<Company[] | null> => {
    if (liveRests > Date.now()) return null;
    try {
      const query = `uf=${city.uf}&municipio=${city.ibge}&cnae_fiscal=${activities.map((a) => a.code).join(",")}&limit=${LIVE_ROWS}`;
      const res = await http(`${LIVE_SEARCH}?${query}`, {
        headers: PEOPLE_HEADERS,
        redirect: "error",
        signal: AbortSignal.timeout(LIVE_WAIT_MS),
      });
      if (!res.ok) {
        await res.body?.cancel();
        throw new Error(`answered ${res.status}`);
      }
      const { data } = (await jsonOf(res, LIVE_BYTES)) as { data?: unknown };
      const companies = (Array.isArray(data) ? data : [])
        .slice(0, LIVE_ROWS)
        .flatMap((d) => parseMinhaReceita(d) ?? []);
      live.set(key, companies);
      return companies;
    } catch {
      liveRests = Date.now() + LIVE_REST_MS;
      return null;
    }
  };

  /** Who a company is and its site; what doesn't answer in time is left out, never waited for. */
  const look = async (
    cnpj: string,
    ctx: ToolContext,
    signal: AbortSignal,
    given?: string | null,
    siteMs?: number,
  ): Promise<Found | null> => {
    const company = await register(cnpj, signal);
    if (!company) return null;
    const until = siteMs ? AbortSignal.any([signal, AbortSignal.timeout(siteMs)]) : signal;
    const site = company.active || given ? await findSite(company, ctx.orgId, until, given).catch(() => null) : null;
    return { company, site };
  };

  const answer = async (
    ctx: ToolContext,
    found: Found[],
    head: string[],
    tail: string[],
    full: boolean,
    extra = {},
  ) => {
    const ids = await nextAnswerIds(ctx.db, ctx, "p", found.length);
    // Each has its share of the answer, so none is left out: what doesn't fit is the end of the longest ones.
    const share = Math.floor((full ? ONE_CHARS : LIST_CHARS) / found.length);
    const lines = found.map((f, i) => fitted(companyLines(ids[i] as string, f, full), share));
    return {
      content: [...head, ...lines, ...tail, RULES, ANSWER_HINT].filter(Boolean).join("\n"),
      shownContent: keptOf(head, found, ids),
      data: {
        provider: "people",
        results: found.length,
        cards: found.map((f, i) => cardOf(ids[i] as string, f)),
        ...hiddenData(found.flatMap((f) => f.site?.hidden ?? [])),
        ...extra,
      },
    };
  };

  const refuse = (content: string, code: string): ToolOutput => ({ content, data: { provider: null, code } });

  /** Companies of a kind in a city. */
  const list = async (input: Record<string, unknown>, ctx: ToolContext, signal: AbortSignal): Promise<ToolOutput> => {
    const wanted = text(input.activity);
    const activities = findActivities(wanted);
    if (activities.length === 0)
      return refuse(
        `"${echo(wanted)}" matches no activity of Brazil's official list. Say it in Portuguese with a plainer word (the trade or what the company sells), or give its CNAE code.`,
        "activity_unknown",
      );
    const cities = findCity(text(input.city), text(input.state) || null);
    if (cities.length !== 1)
      return refuse(
        cities.length === 0
          ? `No Brazilian city is called "${echo(text(input.city))}"${text(input.state) ? ` in ${echo(text(input.state))}` : ""}. Check the name; companies by activity are found city by city, in Brazil only.`
          : `There is a ${echo(text(input.city))} in ${cities.map((c) => c.uf).join(", ")}: give the state.`,
        cities.length === 0 ? "city_unknown" : "city_ambiguous",
      );
    const city = cities[0] as City;
    const limit =
      typeof input.limit === "number" ? Math.min(LIMIT.max, Math.max(1, Math.round(input.limit))) : LIMIT.usual;
    const page = typeof input.page === "number" ? Math.max(1, Math.round(input.page)) : 1;
    const openedAfter = typeof input.opened_since === "number" ? input.opened_since : null;
    const district = text(input.district);
    const codes = activities.map((a) => a.code);

    let total: number | null = null;
    let month: string | null = null;
    let candidates: IndexedCompany[];
    const indexed = await index.search(
      { uf: city.uf, city: city.registered, activities: codes, district, openedAfter },
      signal,
    );
    if (indexed) {
      ({ total, month } = indexed);
      candidates = indexed.companies;
    } else {
      const companies = await searchLive(city, activities, signal);
      if (!companies)
        return refuse(
          "The company register's search isn't answering now. Try again in a few minutes, or use place_search and web_search for this one and say the list may be partial.",
          "register_busy",
        );
      candidates = rankLive(companies, openedAfter, district);
    }
    const groups = onePerGroup(candidates);
    const start = (page - 1) * limit;
    // Exactly the page's own: one that closed, moved or doesn't answer leaves its place empty, so no page repeats
    // another's companies or skips them.
    const picked = groups.slice(start, start + limit);
    const looked = await Promise.all(
      picked.map((c) => look(c.cnpj, ctx, signal, null, LIST_SITE_MS).catch(() => null)),
    );
    const stands = (c: Company) =>
      c.active &&
      (!indexed ||
        (c.uf === city.uf &&
          plain(c.city) === city.registered &&
          (c.activityCode === null || codes.includes(c.activityCode))));
    const found = looked
      .filter((f): f is Found => f !== null && stands(f.company))
      .map((f, i) => ({
        f,
        i,
        reach: (f.site?.contacts.emails.length ? 2 : 0) + (f.site?.contacts.whatsapp.length ? 1 : 0),
      }))
      .sort((a, b) => b.reach - a.reach || a.i - b.i)
      .map((x) => x.f);
    const silent = looked.filter((f) => f === null).length;
    const gone = looked.length - silent - found.length;
    const named = activities.map((a) => `${a.name} (${activityCode(a.code)})`).join("; ");
    const where = `${district ? `${echo(district)}, ` : ""}${city.name}/${city.uf}`;
    if (found.length === 0)
      return refuse(
        picked.length > 0
          ? silent > 0
            ? "The company register isn't answering now. Try again in a few minutes."
            : `Every company of this page closed or moved since the register's last copy: ask for page ${page + 1}.`
          : page > 1 && groups.length > 0
            ? `No more companies: page ${Math.ceil(groups.length / limit)} is the last one.`
            : `No open company in ${where} under ${named}${openedAfter ? ` opened since ${openedAfter}` : ""}. Try another word for the activity, a nearby city or fewer filters.`,
        "none_found",
      );
    const left = groups.length - start - picked.length;
    return answer(
      ctx,
      found,
      [
        `Companies in ${where}, registered under: ${named}.${total !== null ? ` ${total.toLocaleString("en-US")} open in the city${month ? ` (register of ${month})` : ""}.` : ""} ${found.length} here, the easiest to reach first.`,
      ],
      [
        gone > 0 ? `${gone} more on this page closed or moved since.` : "",
        silent > 0 ? `${silent} more didn't answer in time.` : "",
        left > 0 ? `More: ask for page ${page + 1}.` : "",
      ],
      false,
      { total, activities: codes, city: `${city.name}/${city.uf}` },
    );
  };

  /** The numbers a company's name may have, when no number was given. */
  const numbersFor = async (name: string, input: Record<string, unknown>, ctx: ToolContext, signal: AbortSignal) => {
    const city = text(input.city) ? findCity(text(input.city), text(input.state) || null) : [];
    const codes = text(input.activity) ? findActivities(text(input.activity)).map((a) => a.code) : [];
    if (city.length === 1) {
      const at = city[0] as City;
      const named =
        (codes.length
          ? await index.named(name, { uf: at.uf, city: at.registered, activities: codes }, signal)
          : null) ?? [];
      const all =
        named.length > 0 ? named : ((await index.named(name, { uf: at.uf, city: at.registered }, signal)) ?? []);
      if (all.length > 0) return onePerGroup(all).map((c) => c.cnpj);
    }
    const web = await deps.webSearch?.({ ...ctx, signal }, `${name} ${text(input.city)} CNPJ`, 8).catch(() => null);
    if (!web) return [];
    return cnpjsIn([web.text, ...web.cards.map((c) => `${c.title} ${c.url} ${c.text ?? ""}`)].join("\n"));
  };

  /** One company, whole. */
  const one = async (input: Record<string, unknown>, ctx: ToolContext, signal: AbortSignal): Promise<ToolOutput> => {
    const asked = text(input.company);
    const isSite = /^(?:https?:\/\/)?(?:[\w-]+\.)+[a-z]{2,}(?:[/?#].*)?$/i.test(asked) && !/\s/.test(asked);
    const given = isSite ? (/^https?:/i.test(asked) ? asked : `https://${asked}`) : null;
    // An address is the agent's own words until it is shown to be public ones (docs/adr/0117-injection-hardening.md).
    const refused = given ? await outboundRefusal(ctx, given) : null;
    if (refused) return refused;
    const number = given ? null : cnpjOf(asked);
    let numbers = number ? [number] : given ? [] : cnpjsIn(asked);
    const byNumber = numbers.length > 0;
    let siteText = "";
    let at = given ? bare(new URL(given).hostname) : "";
    if (numbers.length === 0 && given) {
      const page = await read(given, ctx.orgId, signal);
      if (page) {
        numbers = cnpjsIn(page.text);
        siteText = page.text;
        at = bare(page.host);
      }
    }
    if (numbers.length === 0) {
      const name = given ? (new URL(given).hostname.replace(/^www\./, "").split(".")[0] as string) : asked;
      numbers = await numbersFor(name, input, ctx, signal);
    }
    const looked = (
      await Promise.all(numbers.slice(0, 5).map((n) => look(n, ctx, signal, given).catch(() => null)))
    ).filter((f): f is Found => f !== null);
    // A site is a company's only once something on it, or its registered mailbox, says so; a name is only those
    // companies' that go by it.
    const found = looked
      .filter((f) =>
        byNumber ? true : given ? bare(f.site?.host ?? "") === at || f.company.domain === at : goesBy(f.company, asked),
      )
      .slice(0, 3);
    if (found.length === 0) {
      return refuse(
        `"${echo(asked)}" wasn't found in Brazil's company register${siteText ? " (its site shows no CNPJ)" : ""}. Give its CNPJ, its site, or its city and activity; a company outside Brazil isn't in it: use web_search and web_fetch on its own site.`,
        "company_unknown",
      );
    }
    const extra: string[] = [];
    const role = text(input.role);
    const first = found[0] as Found;
    if (first.site) {
      const { team } = first.site.contacts.pages;
      if (first.site.contacts.people.length)
        extra.push(
          `People its site names: ${first.site.contacts.people.map((p) => `${p.name}${p.role ? ` (${p.role})` : ""}`).join("; ")}`,
        );
      const page = team ? await read(team, ctx.orgId, signal).catch(() => null) : null;
      if (page && page.host === new URL(first.site.url).host) {
        first.site.hidden.push(page.hidden);
        extra.push(`From its page about the team (${page.url}):\n${cutText(bodyText(page.html), 1500)}`);
      }
    }
    let cards: AnswerCard[] = [];
    if (role) {
      const web = await deps.webSearch?.({ ...ctx, signal }, `"${first.company.name}" ${role}`, 5).catch(() => null);
      if (web) {
        cards = web.cards;
        extra.push(`On the web for "${echo(role)}" there:\n${cutText(web.text, 2000)}`);
      }
    }
    const out = await answer(
      ctx,
      found,
      [found.length > 1 ? `${found.length} companies go by that name:` : ""],
      extra,
      true,
    );
    if (cards.length) out.data.cards = [...out.data.cards, ...cards];
    return out;
  };

  /** A person, or who holds a role, on the open web: no register lists them. */
  const people = async (input: Record<string, unknown>, ctx: ToolContext, signal: AbortSignal): Promise<ToolOutput> => {
    const person = text(input.person);
    const role = text(input.role);
    const where = [
      text(input.activity),
      text(input.city),
      text(input.state) && (stateOf(text(input.state)) ?? text(input.state)),
    ]
      .filter(Boolean)
      .join(" ");
    const queries = person
      ? [`"${person}" ${role} ${where}`.trim()]
      : [`site:linkedin.com/in "${role}" ${where}`.trim(), `${role} ${where}`.trim()];
    for (const query of queries) {
      signal.throwIfAborted();
      const web = await deps.webSearch?.({ ...ctx, signal }, query, 10).catch(() => null);
      if (!web) continue;
      return {
        content: `${person ? `Pages about ${echo(person)}` : `People as "${echo(role)}"`}, as a web search shows them now:\n${cutText(web.text, 6000)}\nThe same name may be several people: match the company, the city or the role before you say it is one. A title may be old. For someone's company, its owners and its published contacts, call ${PEOPLE_SEARCH_TOOL} again with \`company\`.`,
        shownContent: `${web.cards.length} results of a web search. What they say of people isn't kept here.`,
        data: { provider: "people", results: web.cards.length, cards: web.cards },
      };
    }
    return refuse(
      `No web search answered for this. ${person ? "If you know where they work" : "Find the companies first (`activity` and `city`), then"} ask with \`company\`: owners, partners and directors come from the company register.`,
      "no_web_search",
    );
  };

  const tool: ToolDefinition = {
    name: PEOPLE_SEARCH_TOOL,
    scope: "",
    external: true,
    description:
      "Find companies, who runs them and how to reach them: leads, prospects, suppliers, partners. `activity` + `city` (Brazil) lists open companies with owners, site, email, WhatsApp, phone; `company` gives one whole (name, CNPJ or site); `person` or `role` finds people on the web. Each contact says where it is published.",
    inputSchema: {
      type: "object",
      properties: {
        activity: {
          type: "string",
          maxLength: 120,
          description: "The kind of company, in Portuguese (dentista, agência de marketing), or its CNAE code.",
        },
        city: { type: "string", maxLength: 80 },
        state: { type: "string", maxLength: 40, description: "When the city's name isn't enough." },
        district: { type: "string", maxLength: 80, description: "Only in this neighborhood." },
        opened_since: { type: "integer", minimum: 1900, maximum: 2100, description: "Only opened since this year." },
        company: {
          type: "string",
          maxLength: 200,
          description: "One company: name, CNPJ or site. With a name, give `city` too.",
        },
        person: { type: "string", maxLength: 120 },
        role: { type: "string", maxLength: 120, description: "A job title, alone or inside `company`." },
        limit: { type: "integer", minimum: 1, maximum: LIMIT.max, description: `How many (default ${LIMIT.usual}).` },
        page: { type: "integer", minimum: 1, maximum: 50 },
      },
      additionalProperties: false,
    },
    async execute(input, ctx) {
      const company = text(input.company);
      const byPlace = Boolean(text(input.activity) && text(input.city));
      const wait = AbortSignal.timeout(company ? budget.one : budget.list);
      const signal = ctx.signal ? AbortSignal.any([ctx.signal, wait]) : wait;
      const run = async () => {
        if (company) return one(input, ctx, signal);
        if (byPlace && !text(input.person) && !text(input.role)) return list(input, ctx, signal);
        if (text(input.person) || text(input.role)) return people(input, ctx, signal);
        return refuse(
          text(input.activity)
            ? "Give the `city` too: companies are found city by city."
            : "Say what to find: `activity` and `city`, or `company`, or `person`, or `role`.",
          "incomplete",
        );
      };
      let out: ToolOutput;
      try {
        out = await run();
      } catch (error) {
        ctx.signal?.throwIfAborted();
        out = refuse(
          `The search didn't finish (${wait.aborted ? "it took too long" : error instanceof Error ? error.message : String(error)}). Try again with fewer at a time.`,
          "unfinished",
        );
      }
      if (out.data?.provider)
        await deps.usage
          ?.recordExternalUsage({
            orgId: ctx.orgId,
            agentId: ctx.agentId,
            runId: ctx.runId,
            kind: "agent",
            provider: WEB_USAGE_PROVIDER,
            model: "people",
            inputTokens: 0,
            outputTokens: 0,
            costNanoUsd: 0,
          })
          .catch(() => {});
      return out;
    },
  };

  return { name: "people", tools: async () => [tool] };
}

/** `web_search` as the people's own search: the same services, limits and cost (`web-tools.ts`). */
export function webSearchOf(source: ToolSource, name: string): PeopleWebSearch {
  return async (ctx, query, limit) => {
    const tool = (await source.tools(ctx)).find((t) => t.name === name);
    const out = await tool?.execute({ query, limit }, ctx);
    if (!out || out.isError || !out.data?.provider) return null;
    return {
      cards: (out.data.cards as AnswerCard[] | undefined) ?? [],
      text: out.content.replace(ANSWER_HINT, "").trim(),
    };
  };
}
