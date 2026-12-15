import { CITY_LINES } from "./tables.gen";
import { plain } from "./text";

/** A Brazilian city: its IBGE code, its name as written and its state. */
export interface City {
  ibge: number;
  name: string;
  uf: string;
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
      const city = { ibge: Number(item.slice(at + 1)), name, uf };
      const key = plain(name);
      const same = byName.get(key);
      if (same) same.push(city);
      else byName.set(key, [city]);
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

/** The cities a person's words name ("BH", "Curitiba - PR", "Curitiba"): one, several to choose from, or none. */
export function findCity(text: string, state?: string | null): City[] {
  let uf = state ? stateOf(state) : null;
  let said = text.replace(/[,/(–-]\s*brasil\)?\s*$/i, "");
  // "Curitiba, PR", "Curitiba/Paraná": what follows the last mark may be the state.
  const tail = /^(.*?)\s*[,/(–-]\s*([^,/()–-]+?)\)?\s*$/.exec(text);
  if (tail?.[1] && stateOf(tail[2] ?? "")) {
    uf ??= stateOf(tail[2] ?? "");
    said = tail[1];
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
