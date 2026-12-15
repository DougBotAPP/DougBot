import { TtlCache } from "../cache";
import { isAccountantMail, isMailProvider, ownDomain } from "./mail-domains";
import { digits, nameCase, plain } from "./text";

/**
 * One company in Brazil's open register (Receita Federal's CNPJ data, which the law makes public), asked of the free
 * copies that answer by number (docs/adr/doug-0191-people-search.md §4). What is personal and isn't the company's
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
const str = (v: unknown): string => (typeof v === "string" ? v.trim() : typeof v === "number" ? String(v) : "");
const list = (v: unknown): Json[] => (Array.isArray(v) ? v.map(obj) : []);

/** A CNPJ's two last digits check the rest. */
export function isCnpj(raw: string): boolean {
  const d = digits(raw);
  if (d.length !== 14 || /^(\d)\1+$/.test(d)) return false;
  const check = (n: number) => {
    let sum = 0;
    for (let i = 0, w = n - 7; i < n; i++) {
      sum += Number(d[i]) * w;
      w = w === 2 ? 9 : w - 1;
    }
    const r = sum % 11;
    return r < 2 ? 0 : 11 - r;
  };
  return check(12) === Number(d[12]) && check(13) === Number(d[13]);
}

export const cnpjText = (d: string): string => d.replace(/^(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})$/, "$1.$2.$3/$4-$5");

/** The CNPJs a text names: written as one, or fourteen digits that check. */
export function cnpjsIn(text: string): string[] {
  const found = text.match(/(?<![\d./-])\d{2}\.?\d{3}\.?\d{3}\/?\d{4}-?\d{2}(?!\d)/g) ?? [];
  return [...new Set(found.map(digits).filter(isCnpj))];
}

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
  const legal = nameCase(r.legal.replace(/\d{8,}/g, ""));
  const trade = nameCase(r.trade.replace(/\d{8,}/g, ""));
  const email = soleTrader ? null : companyMailbox(r.email, `${r.trade} ${r.legal}`);
  const owners = r.owners
    .filter((o) => o.name)
    .map((o) => ({ name: nameCase(o.name), role: o.role, since: /^\d{4}/.exec(o.since)?.[0] ?? null }));
  return {
    cnpj: r.cnpj,
    name: plain(trade).length > 1 ? trade : legal,
    legalName: legal,
    active: plain(r.status) === "ativa",
    status: r.status,
    opened: /^\d{4}-\d{2}/.exec(r.opened)?.[0] ?? null,
    activity: r.activity,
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
  const cnpj = digits(str(r.cnpj));
  if (cnpj.length !== 14) return null;
  const activity = list(r.cnaes).find((c) => c.is_principal === true);
  return clean({
    cnpj,
    legal: str(r.razao_social),
    trade: str(r.nome_fantasia),
    status: str(r.situacao_cadastral),
    opened: str(r.data_inicio_atividade),
    activity: str(activity?.descricao),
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
  const cnpj = digits(str(r.cnpj));
  if (cnpj.length !== 14) return null;
  return clean({
    cnpj,
    legal: str(r.razao_social),
    trade: str(r.nome_fantasia),
    status: str(r.descricao_situacao_cadastral),
    opened: str(r.data_inicio_atividade),
    activity: str(r.cnae_fiscal_descricao),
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
/** How long a copy that failed is left alone. */
const REST_MS = 60_000;
const KEPT_MS = 24 * 60 * 60_000;

export const PEOPLE_HEADERS = { "user-agent": "DougBot/1.0 (+https://dougbot.app)", accept: "application/json" };

/** A company by its number, from the first copy that answers; null when none knows it, throws when none answers. */
export function createRegister(deps: { fetch?: Fetch; now?: () => number } = {}) {
  const http = deps.fetch ?? ((url: string, init?: RequestInit) => fetch(url, init));
  const now = deps.now ?? Date.now;
  const kept = new TtlCache<Company | null>(KEPT_MS, 3000);
  const resting = new Map<string, number>();
  return async (cnpj: string, signal?: AbortSignal): Promise<Company | null> => {
    const seen = kept.get(cnpj);
    if (seen !== undefined) return seen;
    let unknown = false;
    for (const copy of COPIES) {
      if ((resting.get(copy.id) ?? 0) > now()) continue;
      signal?.throwIfAborted();
      try {
        const wait = AbortSignal.timeout(COPY_TIMEOUT_MS);
        const res = await http(copy.url + cnpj, {
          headers: PEOPLE_HEADERS,
          signal: signal ? AbortSignal.any([signal, wait]) : wait,
        });
        if (res.status === 404) {
          await res.body?.cancel();
          unknown = true;
          continue;
        }
        if (!res.ok) {
          await res.body?.cancel();
          throw new Error(`answered ${res.status}`);
        }
        const company = copy.parse(await res.json());
        if (!company) continue;
        kept.set(cnpj, company);
        return company;
      } catch {
        signal?.throwIfAborted();
        resting.set(copy.id, now() + REST_MS);
      }
    }
    if (!unknown) throw new Error("the company register didn't answer");
    kept.set(cnpj, null);
    return null;
  };
}
export type Register = ReturnType<typeof createRegister>;
