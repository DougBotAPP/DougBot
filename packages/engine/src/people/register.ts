import { cnpjOf } from "./cnpj";
import { createShared, createTurns, jsonOf } from "./http";
import { isAccountantMail, isMailProvider, ownDomain } from "./mail-domains";
import { digits, nameCase, plain, withoutCpf } from "./text";
import { TtlCache } from "./ttl-cache";

/**
 * One company in Brazil's open register (Receita Federal's CNPJ data, which the law makes public), asked of the free
 * copies that answer by number (docs/adr/doug-0199-people-search.md §4). What is personal and isn't the company's
 * stops here, before anything keeps or shows it: tax numbers of people (masked ones too), age bands, and a sole
 * trader's own address, phone and mailbox.
 */

export interface Owner {
  name: string;
  role: string;
  /** Year they joined. */
  since: string | null;
}

export interface Company {
  cnpj: string;
  name: string;
  legalName: string;
  active: boolean;
  status: string;
  opened: string | null;
  activity: string;
  /** The main activity's code, when the copy gives it. */
  activityCode: number | null;
  size: string | null;
  kind: string | null;
  capital: number | null;
  address: string | null;
  district: string | null;
  city: string;
  uf: string;
  phones: string[];
  /** The mailbox in the register, when it reads as the company's. */
  email: string | null;
  /** The company's own domain, from that mailbox. */
  domain: string;
  owners: Owner[];
  soleTrader: boolean;
}

type Json = Record<string, unknown>;
type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

const obj = (v: unknown): Json => (v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {});
const str = (v: unknown): string =>
  typeof v === "string" ? v.slice(0, 300).trim() : typeof v === "number" ? String(v) : "";
const list = (v: unknown): Json[] => (Array.isArray(v) ? v.slice(0, 200).map(obj) : []);

/** A register's phone as "(41) 3333-4444", or null when it isn't one. */
export function phoneText(raw: string): string | null {
  const d = digits(raw).replace(/^0+/, "");
  if (d.length !== 10 && d.length !== 11) return null;
  if (/^(\d)\1+$/.test(d.slice(2))) return null;
  return `(${d.slice(0, 2)}) ${d.slice(2, -4)}-${d.slice(-4)}`;
}

/** A mailbox at a provider is kept only when it carries the company's name: else it may be a person's own. */
function companyMailbox(raw: string, names: string): string | null {
  const email = raw.toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/.test(email) || isAccountantMail(email)) return null;
  const [box = "", domain = ""] = email.split("@");
  if (!isMailProvider(domain)) return email;
  const own = plain(names)
    .split(" ")
    .filter((w) => w.length > 3 && !/^(?:ltda|eireli|clinica|comercio|servicos?|empresa|brasil)$/.test(w));
  return own.some((w) => box.includes(w)) ? email : null;
}

interface Raw {
  cnpj: string;
  legal: string;
  trade: string;
  status: string;
  opened: string;
  activity: string;
  activityCode: string;
  size: string;
  kindCode: string;
  kind: string;
  capital: number | null;
  street: string;
  district: string;
  city: string;
  uf: string;
  phones: string[];
  email: string;
  owners: { name: string; role: string; since: string }[];
}

function clean(r: Raw): Company {
  const soleTrader = digits(r.kindCode) === "2135";
  const legal = nameCase(withoutCpf(r.legal));
  const trade = nameCase(withoutCpf(r.trade));
  const email = soleTrader ? null : companyMailbox(r.email, `${r.trade} ${r.legal}`);
  const owners = r.owners
    .filter((o) => o.name)
    .map((o) => ({ name: nameCase(withoutCpf(o.name)), role: o.role, since: /^\d{4}/.exec(o.since)?.[0] ?? null }));
  return {
    cnpj: r.cnpj,
    name: plain(trade).length > 1 ? trade : legal,
    legalName: legal,
    active: plain(r.status) === "ativa",
    status: r.status,
    opened: /^\d{4}-\d{2}/.exec(r.opened)?.[0] ?? null,
    activity: r.activity,
    activityCode: Number(digits(r.activityCode)) || null,
    size: r.size || null,
    kind: r.kind || null,
    capital: r.capital,
    address: soleTrader ? null : nameCase(r.street) || null,
    district: nameCase(r.district) || null,
    city: nameCase(r.city),
    uf: r.uf,
    phones: soleTrader ? [] : [...new Set(r.phones.map(phoneText).filter((p): p is string => p !== null))],
    email,
    domain: ownDomain(r.email.toLowerCase()),
    // A sole trader has no partners: the person is the business.
    owners: owners.length === 0 && soleTrader ? [{ name: legal, role: "Titular", since: null }] : owners,
    soleTrader,
  };
}

const amount = (v: unknown): number | null => {
  const n =
    typeof v === "number"
      ? v
      : Number(
          str(v)
            .replace(/\.(?=\d{3})/g, "")
            .replace(",", "."),
        );
  return Number.isFinite(n) && n > 0 ? n : null;
};

const join = (...parts: string[]) => parts.filter(Boolean).join(" ");

/** OpenCNPJ's record: the fullest one (it keeps the mailbox), free for commercial use. */
export function parseOpenCnpj(data: unknown): Company | null {
  const r = obj(data);
  const cnpj = cnpjOf(str(r.cnpj));
  if (!cnpj) return null;
  const activity = list(r.cnaes).find((c) => c.is_principal === true);
  return clean({
    cnpj,
    legal: str(r.razao_social),
    trade: str(r.nome_fantasia),
    status: str(r.situacao_cadastral),
    opened: str(r.data_inicio_atividade),
    activity: str(activity?.descricao),
    activityCode: str(r.cnae_principal) || str(activity?.codigo),
    size: str(r.porte_empresa),
    kindCode: str(r.codigo_natureza_juridica),
    kind: str(r.natureza_juridica),
    capital: amount(r.capital_social),
    street: join(str(r.tipo_logradouro), [str(r.logradouro), str(r.numero)].filter(Boolean).join(", ")),
    district: str(r.bairro),
    city: str(r.municipio),
    uf: str(r.uf),
    phones: list(r.telefones)
      .filter((p) => p.is_fax !== true)
      .map((p) => str(p.ddd) + str(p.numero)),
    email: str(r.email),
    owners: list(r.QSA).map((o) => ({
      name: str(o.nome_socio),
      role: str(o.qualificacao_socio),
      since: str(o.data_entrada_sociedade),
    })),
  });
}

/** Minha Receita's record, which BrasilAPI gives in the same fields. Neither has the mailbox. */
export function parseMinhaReceita(data: unknown): Company | null {
  const r = obj(data);
  const cnpj = cnpjOf(str(r.cnpj));
  if (!cnpj) return null;
  return clean({
    cnpj,
    legal: str(r.razao_social),
    trade: str(r.nome_fantasia),
    status: str(r.descricao_situacao_cadastral),
    opened: str(r.data_inicio_atividade),
    activity: str(r.cnae_fiscal_descricao),
    activityCode: str(r.cnae_fiscal),
    size: str(r.porte),
    kindCode: str(r.codigo_natureza_juridica),
    kind: str(r.natureza_juridica),
    capital: amount(r.capital_social),
    street: join(str(r.descricao_tipo_de_logradouro), [str(r.logradouro), str(r.numero)].filter(Boolean).join(", ")),
    district: str(r.bairro),
    city: str(r.municipio),
    uf: str(r.uf),
    phones: [str(r.ddd_telefone_1), str(r.ddd_telefone_2)],
    email: str(r.email),
    owners: list(r.qsa).map((o) => ({
      name: str(o.nome_socio),
      role: str(o.qualificacao_socio),
      since: str(o.data_entrada_sociedade),
    })),
  });
}

const COPIES: { id: string; url: string; parse: (data: unknown) => Company | null }[] = [
  { id: "opencnpj", url: "https://api.opencnpj.org/", parse: parseOpenCnpj },
  { id: "minhareceita", url: "https://minhareceita.org/", parse: parseMinhaReceita },
  { id: "brasilapi", url: "https://brasilapi.com.br/api/cnpj/v1/", parse: parseMinhaReceita },
];
const COPY_TIMEOUT_MS = 3500;
/** Delay before hedging onto the next healthy register copy when the primary is slow. */
const HEDGE_DELAY_MS = 1200;
/** How long a copy that failed is left alone. */
const REST_MS = 60_000;
const KEPT_MS = 24 * 60 * 60_000;
const RECORD_BYTES = 2 * 1024 * 1024;
/** Asked at once of each copy by this whole server, however many agents want something. */
const AT_ONCE = 8;

export const PEOPLE_HEADERS = { "user-agent": "DougBot/1.0 (+https://dougbot.app)", accept: "application/json" };

/**
 * A company by its number, from the first copy that answers; null when none knows it, throws when none answers. A
 * lookup under way serves everyone who asks for that number, aborts when every caller gives up, and never counts a
 * caller's cancellation as a copy's failure.
 */
export function createRegister(deps: { fetch?: Fetch; now?: () => number; hedgeMs?: number } = {}) {
  const http = deps.fetch ?? ((url: string, init?: RequestInit) => fetch(url, init));
  const now = deps.now ?? Date.now;
  const hedgeMs = deps.hedgeMs ?? HEDGE_DELAY_MS;
  const kept = new TtlCache<Company | null>(KEPT_MS, 3000, now);
  const resting = new Map<string, number>();
  const turns = new Map(COPIES.map((c) => [c.id, createTurns(AT_ONCE)]));
  const shared = createShared<Company | null>();
  const rests = (id: string) => (resting.get(id) ?? 0) > now();

  const lookup = async (cnpj: string, lookupSignal: AbortSignal): Promise<Company | null> => {
    if (lookupSignal.aborted) throw lookupSignal.reason;
    const candidates = COPIES.filter((c) => !rests(c.id));
    if (candidates.length === 0) throw new Error("the company register didn't answer");

    const { promise, resolve, reject } = Promise.withResolvers<Company | null>();
    const controllers = new Set<AbortController>();
    let nextIdx = 0;
    let active = 0;
    let unknown = false;
    let settled = false;
    let hedgeTimer: ReturnType<typeof setTimeout> | undefined;

    const clearHedge = () => {
      if (hedgeTimer !== undefined) {
        clearTimeout(hedgeTimer);
        hedgeTimer = undefined;
      }
    };
    const abortAll = (except?: AbortController) => {
      for (const ctrl of controllers) {
        if (ctrl !== except && !ctrl.signal.aborted) ctrl.abort();
      }
    };
    const finishIfDone = () => {
      if (settled || active > 0 || nextIdx < candidates.length) return;
      settled = true;
      clearHedge();
      if (!unknown) {
        reject(new Error("the company register didn't answer"));
      } else {
        kept.set(cnpj, null);
        resolve(null);
      }
    };
    const scheduleHedge = () => {
      clearHedge();
      if (settled || lookupSignal.aborted || nextIdx >= candidates.length || hedgeMs <= 0) return;
      hedgeTimer = setTimeout(() => {
        hedgeTimer = undefined;
        if (!settled && !lookupSignal.aborted && nextIdx < candidates.length) startNext();
      }, hedgeMs);
    };
    const startNext = () => {
      while (!settled && !lookupSignal.aborted && nextIdx < candidates.length) {
        const copy = candidates[nextIdx++];
        if (!copy || rests(copy.id)) continue;
        const ctrl = new AbortController();
        controllers.add(ctrl);
        active++;
        const attemptSignal = AbortSignal.any([lookupSignal, ctrl.signal]);
        const turn = turns.get(copy.id) as ReturnType<typeof createTurns>;
        void turn(async () => {
          // It may have failed or been superseded while waiting its turn.
          if (attemptSignal.aborted || rests(copy.id)) return undefined;
          const reqSignal = AbortSignal.any([AbortSignal.timeout(COPY_TIMEOUT_MS), attemptSignal]);
          const res = await http(copy.url + cnpj, {
            headers: PEOPLE_HEADERS,
            redirect: "error",
            signal: reqSignal,
          });
          if (!res.ok) await res.body?.cancel().catch(() => {});
          if (res.status === 404) return null;
          if (!res.ok) throw new Error(`answered ${res.status}`);
          const read = copy.parse(await jsonOf(res, RECORD_BYTES, reqSignal));
          // Another company's record, or none that reads: this copy isn't to be trusted now.
          if (read?.cnpj !== cnpj) throw new Error("another company");
          return read;
        }, attemptSignal).then(
          (company) => {
            active--;
            controllers.delete(ctrl);
            if (settled || lookupSignal.aborted) return;
            if (company) {
              settled = true;
              clearHedge();
              abortAll(ctrl);
              kept.set(cnpj, company);
              resolve(company);
              return;
            }
            if (company === null) unknown = true;
            if (nextIdx < candidates.length) {
              clearHedge();
              startNext();
            } else {
              finishIfDone();
            }
          },
          () => {
            active--;
            controllers.delete(ctrl);
            // Caller cancellation or hedge victory never blames a copy.
            if (!settled && !lookupSignal.aborted && !ctrl.signal.aborted) {
              resting.set(copy.id, now() + REST_MS);
            }
            if (settled || lookupSignal.aborted) return;
            if (nextIdx < candidates.length) {
              clearHedge();
              startNext();
            } else {
              finishIfDone();
            }
          },
        );
        scheduleHedge();
        return;
      }
      finishIfDone();
    };

    const onLookupAbort = () => {
      if (settled) return;
      settled = true;
      clearHedge();
      abortAll();
      reject(lookupSignal.reason);
    };
    lookupSignal.addEventListener("abort", onLookupAbort, { once: true });
    startNext();
    try {
      return await promise;
    } finally {
      clearHedge();
      lookupSignal.removeEventListener("abort", onLookupAbort);
    }
  };

  return async (cnpj: string, signal?: AbortSignal): Promise<Company | null> => {
    const seen = kept.get(cnpj);
    return seen !== undefined ? seen : shared(cnpj, (lookupSignal) => lookup(cnpj, lookupSignal), signal);
  };
}
export type Register = ReturnType<typeof createRegister>;
