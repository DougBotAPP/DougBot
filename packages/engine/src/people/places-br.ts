import { CITY_LINES } from "./tables.gen";
import { plain } from "./text";

/** A Brazilian city: its IBGE code, its name as written and its state. */
export interface City {
  ibge: number;
  name: string;
  uf: string;
  /** The name the company register writes, without accents: a few cities go by another there. */
  registered: string;
}

const STATES: Record<string, string> = {
  acre: "AC",
  alagoas: "AL",
  amapa: "AP",
  amazonas: "AM",
  bahia: "BA",
  ceara: "CE",
  "distrito federal": "DF",
  "espirito santo": "ES",
  goias: "GO",
  maranhao: "MA",
  "mato grosso": "MT",
  "mato grosso do sul": "MS",
  "minas gerais": "MG",
  para: "PA",
  paraiba: "PB",
  parana: "PR",
  pernambuco: "PE",
  piaui: "PI",
  "rio de janeiro": "RJ",
  "rio grande do norte": "RN",
  "rio grande do sul": "RS",
  rondonia: "RO",
  roraima: "RR",
  "santa catarina": "SC",
  "sao paulo": "SP",
  sergipe: "SE",
  tocantins: "TO",
};
const UFS = new Set(Object.values(STATES));

/** How people say some cities. */
const NICKNAMES: Record<string, string> = {
  bh: "belo horizonte",
  beaga: "belo horizonte",
  floripa: "florianopolis",
  sampa: "sao paulo",
  poa: "porto alegre",
  rio: "rio de janeiro",
  sp: "sao paulo",
  rj: "rio de janeiro",
  df: "brasilia",
  "sp capital": "sao paulo",
  cwb: "curitiba",
  sjc: "sao jose dos campos",
  ribeirao: "ribeirao preto",
  foz: "foz do iguacu",
};

/** Cities the company register writes in another way, by IBGE's: "parati" for Paraty. */
const REGISTERED: Record<string, string> = {
  "BA:muquem do sao francisco": "muquem de sao francisco",
  "BA:santa terezinha": "santa teresinha",
  "MA:ribeiraozinho do maranhao": "governador edison lobao",
  "MG:amparo do serra": "amparo da serra",
  "MG:brazopolis": "brasopolis",
  "MT:santo antonio de leverger": "santo antonio do leverger",
  "PA:eldorado do carajas": "eldorado dos carajas",
  "PA:santa izabel do para": "santa isabel do para",
  "RJ:paraty": "parati",
  "RN:arez": "ares",
  "RN:januario cicco": "boa saude",
  "RR:sao luiz do anaua": "sao luiz",
  "RS:sant ana do livramento": "santana do livramento",
  "SC:balneario picarras": "balneario de picarras",
  "SE:amparo do sao francisco": "amparo de sao francisco",
  "TO:couto magalhaes": "couto de magalhaes",
  "TO:tabocao": "fortaleza do tabocao",
  "TO:sao valerio": "sao valerio da natividade",
};

/** State capitals win over towns of the same name. */
const CAPITALS = new Set([
  1200401, 2704302, 1600303, 1302603, 2927408, 2304400, 5300108, 3205309, 5208707, 2111300, 5103403, 5002704, 3106200,
  1501402, 2507507, 4106902, 2611606, 2211001, 3304557, 2408102, 4314902, 1100205, 1400100, 4205407, 3550308, 2800308,
  1721000,
]);

let byName: Map<string, City[]> | null = null;
function cities(): Map<string, City[]> {
  if (byName) return byName;
  byName = new Map();
  for (const line of CITY_LINES.split("\n")) {
    const [uf = "", rest = ""] = line.split(":");
    for (const item of rest.split(";")) {
      const at = item.indexOf("=");
      const name = item.slice(0, at);
      const key = plain(name);
      const registered = REGISTERED[`${uf}:${key}`] ?? key;
      const city = { ibge: Number(item.slice(at + 1)), name, uf, registered };
      for (const k of new Set([key, registered])) {
        const same = byName.get(k);
        if (same) same.push(city);
        else byName.set(k, [city]);
      }
    }
  }
  return byName;
}

export function stateOf(text: string): string | null {
  const t = plain(text);
  const uf = t.toUpperCase();
  return UFS.has(uf) ? uf : (STATES[t] ?? null);
}

/** Letters as written, marks included: "Poá" is a town, "POA" is how people write Porto Alegre. */
const written = (text: string) => text.normalize("NFC").toLowerCase().trim();

/** Splits `"Curitiba, PR"` or `"Curitiba (PR)"` at the last separator in O(n) without regex backtracking. */
function splitCityTail(text: string): [head: string, tail: string] | null {
  let end = text.trimEnd().length;
  if (end > 0 && text.charCodeAt(end - 1) === 41 /* ) */) end--;
  let mark = -1;
  for (let i = end - 1; i >= 0; i--) {
    const c = text.charCodeAt(i);
    if (c === 41 /* ) */) return null;
    if (c === 44 /* , */ || c === 47 /* / */ || c === 40 /* ( */ || c === 45 /* - */ || c === 0x2013 /* – */) {
      mark = i;
      break;
    }
  }
  if (mark <= 0) return null;
  const head = text.slice(0, mark).trimEnd();
  const tail = text.slice(mark + 1, end).trim();
  return head && tail ? [head, tail] : null;
}

/** The cities a person's words name ("BH", "Curitiba - PR", "Curitiba"): one, several to choose from, or none. */
export function findCity(text: string, state?: string | null): City[] {
  let uf = state ? stateOf(state) : null;
  let said = text.replace(/[,/(–-]\s*brasil\)?\s*$/i, "");
  // "Curitiba, PR", "Curitiba/Paraná": what follows the last mark may be the state.
  const tail = splitCityTail(text);
  if (tail && stateOf(tail[1])) {
    uf ??= stateOf(tail[1]);
    said = tail[0];
  }
  const name = plain(said);
  const among = (key: string | undefined) =>
    (key ? (cities().get(key) ?? []) : []).filter((c) => uf === null || c.uf === uf);
  const real = among(name);
  const nick = among(NICKNAMES[name]);
  // The town that really has that name, when its state is given or it is written just so; what people call another
  // city by it wins otherwise, unless both could be meant.
  if (nick.length > 0 && real.length > 0) {
    if (real.some((c) => written(c.name) === written(said))) return name.length <= 3 ? real : [...real, ...nick];
    return nick;
  }
  const here = real.length > 0 ? real : nick;
  if (here.length < 2) return here;
  const capital = here.find((c) => CAPITALS.has(c.ibge));
  return capital ? [capital] : here;
}
