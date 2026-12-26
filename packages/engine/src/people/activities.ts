import { ACTIVITY_LINES } from "./tables.gen";
import { plain } from "./text";

/**
 * A kind of business in a person's words ("dentista", "loja de roupa") as codes of the CNAE, the official list every
 * Brazilian company is registered under. The words are IBGE's own index of activities (`tables.gen.ts`); how many
 * companies each code has, from the register, settles what the words leave open (a bakery is the shop, not the
 * factory of ovens).
 */
export interface Activity {
  code: number;
  name: string;
  companies: number;
}

interface Entry extends Activity {
  bonus: number;
  askedMask: number;
}

interface Posting {
  idf: number;
  list: { idx: number; tf: number }[];
}

/** Everyday names IBGE's index says another way, or that its words would send elsewhere. */
const SAID: [RegExp, number[]][] = [
  [/\b(dentist|odontolog|ortodont|implantodont)/, [8630504]],
  [/\b(advogad|advoca|juridic)/, [6911701]],
  [/\b(contador|contabil|contabeis)/, [6920601]],
  [
    /\b(agencias? de (marketing|publicidade|propaganda|social media|trafego|conteudo|comunicacao|midia)|marketing( digital)?|publicidade|social media|trafego pago)\b/,
    [7311400, 7319003, 7319004, 7319099],
  ],
  [/\b(barbearias?|barbeiros?|cabeleireir\w*|sal(ao|oes) de beleza|manicures?)\b/, [9602501]],
  [/\b(clinicas? de estetica|estetica|esteticistas?|depilacao|spa)\b/, [9602502]],
  [/\b(estudios? de tatuage\w*|tatuador\w*|tatuage\w*|piercing)\b/, [9609206]],
  [/\b(academias?|crossfit|musculacao|personal trainer)\b/, [9313100]],
  [/\bpilates\b/, [9313100, 8650004]],
  [/\b(pet ?shops?|banho e tosa)\b/, [9609208, 4789004]],
  [/\b(veterinari\w*)\b/, [7500100]],
  [/\b(psicolog\w*)\b/, [8650003]],
  [/\b(fisioterap\w*)\b/, [8650004]],
  [/\b(nutricion\w*|nutrolog\w*)\b/, [8650002]],
  [
    /\b(clinicas? medicas?|medic[oa]s?|dermatolog\w*|cardiolog\w*|pediatr\w*|ginecolog\w*|ortoped\w*|oftalmolog\w*|psiquiatr\w*)\b/,
    [8630503, 8630502, 8630501],
  ],
  [/\b(padarias?|panificadoras?|confeitarias?)\b/, [4721102, 1091102]],
  [/\b(restaurantes?|churrascarias?|pizzarias?)\b/, [5611201]],
  [/\b(lanchonetes?|hamburguerias?|cafeterias?|cafes?|sorveterias?)\b/, [5611203]],
  [/\b(bares?|pubs?|botecos?)\b/, [5611204, 5611205]],
  [/\b(deliver(y|ies)|marmitas?|marmitaria)\b/, [5620104]],
  [/\b(buffets?|bufes?)\b/, [5620102]],
  [/\b(supermercados?|hipermercados?)\b/, [4711302, 4711301]],
  [/\b(mercadinhos?|minimercados?|mercearias?|emporios?)\b/, [4712100]],
  [/\b(acougues?)\b/, [4722901]],
  [/\b(farmacias?|drogarias?)\b/, [4771701, 4771702, 4771703]],
  [/\b(oticas?)\b/, [4774100]],
  [/\b(lojas? de roupas?|boutiques?|moda|vestuario)\b/, [4781400]],
  [/\b(lojas? de (calcados?|sapatos?)|sapatarias?)\b/, [4782201]],
  [/\b(lojas? de moveis|moveis)\b/, [4754701]],
  [/\b(material de construcao|materiais de construcao)\b/, [4744099, 4744005]],
  [/\b(floriculturas?)\b/, [4789002]],
  [/\b(joalherias?|relojoarias?)\b/, [4783101, 4783102]],
  [/\b(concessionarias?|lojas? de (carros?|veiculos)|revendas? de (carros?|veiculos)|seminovos)\b/, [4511101, 4511102]],
  [/\b(oficinas? mecanicas?|mecanic[oa]s?|oficinas?)\b/, [4520001]],
  [/\b(autopecas|auto pecas)\b/, [4530703]],
  [/\b(lava ?jatos?|lava ?rapidos?)\b/, [4520005]],
  [/\b(imobiliarias?|corretor\w* de imoveis)\b/, [6821801, 6821802, 6822600]],
  [/\b(corretor\w* de seguros?|corretoras? de seguros?|seguros?)\b/, [6622300]],
  [/\b(construtoras?)\b/, [4120400]],
  [/\b(incorporadoras?)\b/, [4110700]],
  [/\b(arquitet\w*)\b/, [7111100]],
  [/\b(engenhari\w*|engenheir\w*)\b/, [7112000]],
  [/\b(design(er)?s? de interiores|decorador\w*)\b/, [7410202]],
  [/\b(designers?|design grafico)\b/, [7410299, 7410203]],
  [/\b(fotograf\w*)\b/, [7420001]],
  [/\b(produtoras? de (video|audiovisual|filmes)|filmmakers?|videomakers?)\b/, [5911199, 5911102, 7420004]],
  [/\b(energia solar|fotovoltaic\w*)\b/, [4321500]],
  [/\b(eletricistas?|instalacoes eletricas)\b/, [4321500]],
  [/\b(ar condicionado|refrigeracao|climatizacao)\b/, [4322302]],
  [
    /\b(empresas? de (software|tecnologia|ti)|software houses?|desenvolvimento de (software|sistemas|sites|aplicativos)|programador\w*|startups?)\b/,
    [6201501, 6202300, 6203100, 6204000],
  ],
  [/\b(consultorias? (empresaria\w*|de gestao)|consultor\w* empresaria\w*)\b/, [7020400]],
  [/\b(hot(el|eis)|pousadas?)\b/, [5510801, 5590699]],
  [/\b(agencias? de (viagens|viagem|turismo))\b/, [7911200]],
  [/\b(escolas? de idiomas?|cursos? de ingles|ingles)\b/, [8593700]],
  [/\b(autoescolas?|auto escolas?)\b/, [8599601]],
  [/\b(escolas? infantis?|educacao infantil|creches?)\b/, [8512100, 8511200]],
  [/\b(graficas?)\b/, [1813001, 1813099]],
  [/\b(eventos|cerimonialistas?|festas)\b/, [8230001]],
  [/\b(transportadoras?|fretes?|mudancas)\b/, [4930202, 4930201, 4930204]],
  [/\b(lavanderias?)\b/, [9601701]],
  [/\b(limpeza|faxina|diaristas?)\b/, [8121400]],
  [/\b(laboratorios? (de analises )?clinicos?)\b/, [8640202]],
  [/\b(coworkings?)\b/, [8211300]],
  [/\b(papelarias?)\b/, [4761003]],
  [/\b(paisagis\w*|jardinagem|jardineiros?)\b/, [8130300]],
  [/\b(lan houses?)\b/, [8299707, 9329804]],
  [/\b(lojas? virtua(l|is)|e commerces?|ecommerces?)\b/, [4789099, 4781400]],
  [/\b(serralheri\w*|serralheiros?)\b/, [2542000]],
  [/\b(marcenari\w*|marceneiros?|moveis planejados|moveis sob medida)\b/, [3101200, 3329501, 4754701]],
  [/\b(vidracari\w*|vidraceiros?)\b/, [4743100, 4330499]],
  [/\b(cervejarias?|chopperias?)\b/, [1113502, 5611204, 5611205]],
  [/\b(dedetiza\w*|controle de pragas)\b/, [8122200]],
  [/\b(acai|sorvetes?)\b/, [5611203, 4729699]],
  [/\b(gesseiros?|gesso|drywall)\b/, [4330403]],
  [/\b(pintor(es)?|pintura predial)\b/, [4330404]],
  [/\b(encanador\w*|hidraulica)\b/, [4322301]],
  [/\b(igrejas?|templos?)\b/, [9491000]],
  [/\b(conserto|assistencia tecnica|reparo) de (celular(es)?|smartphones?)\b/, [9512600, 9521500]],
  [/\b(lojas? de (celular(es)?|smartphones?))\b/, [4752100]],
  [/\b((conserto|assistencia tecnica|manutencao) de (computador(es)?|notebooks?))\b/, [9511800]],
  [/\b(seguranca eletronica|alarmes?|cameras de seguranca|cftv)\b/, [8020001, 4321500]],
  [/\b(escolas? de musica|aulas? de musica)\b/, [8592903]],
  [/\b(locadoras? de (carros?|veiculos)|alugue[lr] de (carros?|veiculos))\b/, [7711000]],
];

/** Making, wholesale, renting, building: only when the words ask for it, and then little else. */
const ASKED: { words: RegExp; codes: (division: number) => boolean }[] = [
  { words: /\b(fabric\w*|industri\w*|confecc\w*)\b/, codes: (d) => d >= 5 && d <= 33 },
  { words: /\b(atacad\w*|distribuid\w*|fornecedor\w*|import\w*|export\w*)\b/, codes: (d) => d === 46 },
  { words: /\b(alug\w*|locac\w*|locador\w*)\b/, codes: (d) => d === 77 },
  { words: /\b(constru\w*|obras?|empreit\w*|reform\w*)\b/, codes: (d) => d >= 41 && d <= 43 },
  { words: /\b(sindicat\w*|associac\w*|conselhos?|ongs?)\b/, codes: (d) => d === 94 },
  { words: /\b(cultivo|criacao|fazendas?|agro\w*|agricol\w*)\b/, codes: (d) => d < 5 },
];

const IGNORED = new Set(
  "de da do das dos e em com para por a o as os um uma que na no empresa empresas negocio negocios servico servicos loja lojas estabelecimento comercio venda vendas atividade atividades profissional profissionais".split(
    " ",
  ),
);

/** A word without its plural, gender and last vowel: enough for "clinicas odontologicas" to meet "odontologica". */
const stem = (word: string): string =>
  word.length < 4
    ? word
    : word
        .replace(/(?:oes|aes|aos)$/, "ao")
        .replace(/(?:eis)$/, "el")
        .replace(/s$/, "")
        .replace(/[aoe]$/, "");

const stems = (text: string): string[] =>
  plain(text)
    .split(" ")
    .filter((w) => w.length > 1 && !IGNORED.has(w))
    .map(stem);

let loaded: {
  all: Entry[];
  byCode: Map<number, Entry>;
  postings: Map<string, Posting>;
  unknownWeight: number;
  accum: Float64Array;
} | null = null;
function load() {
  if (loaded) return loaded;
  const lines = ACTIVITY_LINES.split("\n");
  const all: Entry[] = new Array(lines.length);
  const byCode = new Map<number, Entry>();
  const rawPostings = new Map<string, { idx: number; tf: number }[]>();
  for (let idx = 0; idx < lines.length; idx++) {
    const [codeStr = "", companiesStr = "", name = "", wordsStr = ""] = (lines[idx] as string).split("|");
    const code = Number(codeStr);
    const companies = Number(companiesStr);
    const division = Math.floor(code / 100000);
    let askedMask = 0;
    for (let k = 0; k < ASKED.length; k++) {
      if ((ASKED[k] as (typeof ASKED)[number]).codes(division)) askedMask |= 1 << k;
    }
    const entry: Entry = {
      code,
      companies,
      name,
      bonus: 0.03 * Math.log10(1 + companies),
      askedMask,
    };
    all[idx] = entry;
    byCode.set(code, entry);
    const title = new Set(stems(name));
    const words = new Map<string, number>();
    for (const w of wordsStr.split(" ")) {
      if (!w) continue;
      const share = /\d$/.test(w) ? Number(w.at(-1)) : 0;
      words.set(stem(w.replace(/\d$/, "")), (share + 1) / 10);
    }
    for (const w of new Set([...title, ...words.keys()])) {
      const tf = title.has(w) ? 1 : 0.75 * (words.get(w) ?? 0) ** 0.5;
      let list = rawPostings.get(w);
      if (!list) {
        list = [];
        rawPostings.set(w, list);
      }
      list.push({ idx, tf });
    }
  }
  const n = all.length;
  const postings = new Map<string, Posting>();
  for (const [w, list] of rawPostings) {
    postings.set(w, { idf: Math.log(1 + n / list.length), list });
  }
  loaded = { all, byCode, postings, unknownWeight: Math.log(1 + n), accum: new Float64Array(n) };
  return loaded;
}

const shown = (e: Entry): Activity => ({ code: e.code, name: e.name, companies: e.companies });

export const activityByCode = (code: number): Activity | null => {
  const e = load().byCode.get(code);
  return e ? shown(e) : null;
};

export const activityCode = (code: number): string =>
  String(code)
    .padStart(7, "0")
    .replace(/^(\d{4})(\d)(\d{2})$/, "$1-$2/$3");

/** The codes a kind of business is registered under, the likeliest first; none when no word of it is known. */
export function findActivities(text: string, max = 4): Activity[] {
  const { all, byCode, postings, unknownWeight, accum } = load();
  // A code given as one: 8630504, 8630-5/04.
  const given = [...text.matchAll(/\b\d{4}-?\d\/?\d{2}\b/g)].flatMap((m) => {
    const e = byCode.get(Number(m[0].replace(/\D/g, "")));
    return e ? [shown(e)] : [];
  });
  if (given.length > 0) return given.slice(0, max);
  const said = plain(text);
  let askedMask = 0;
  let rest = said;
  for (let k = 0; k < ASKED.length; k++) {
    const a = ASKED[k] as (typeof ASKED)[number];
    if (a.words.test(said)) {
      askedMask |= 1 << k;
      rest = rest.replace(a.words, " ");
    }
  }
  // A maker, a wholesaler or a renter of it isn't the everyday shop.
  if ((askedMask & 0b111) === 0) {
    for (const [words, codes] of SAID)
      if (words.test(said)) return codes.flatMap((c) => activityByCode(c) ?? []).slice(0, max);
  }
  // What asks for a kind of trade isn't what is traded: "distribuidora de bebidas" looks for drinks, in wholesale.
  const restStems = stems(rest);
  const query = [...new Set(restStems.length > 0 ? restStems : stems(said))];
  if (query.length === 0) return [];
  let whole = 0;
  const touched: number[] = [];
  const ranked: { idx: number; e: Entry; score: number }[] = [];
  try {
    for (const w of query) {
      const posting = postings.get(w);
      if (!posting) {
        whole += unknownWeight;
        continue;
      }
      const wIdf = posting.idf;
      whole += wIdf;
      for (const { idx, tf } of posting.list) {
        if (accum[idx] === 0) touched.push(idx);
        accum[idx] = (accum[idx] as number) + wIdf * tf;
      }
    }
    for (const idx of touched) {
      let score = (accum[idx] as number) / whole;
      // Half of what was said, or it is another trade.
      if (score < 0.35) continue;
      const e = all[idx] as Entry;
      score += e.bonus;
      let diff = e.askedMask ^ askedMask;
      while (diff !== 0) {
        diff &= diff - 1;
        score *= 0.5;
      }
      if (score > 0) ranked.push({ idx, e, score });
    }
  } finally {
    for (const idx of touched) accum[idx] = 0;
  }
  ranked.sort((a, b) => b.score - a.score || a.idx - b.idx);
  const best = ranked[0]?.score ?? 0;
  return ranked
    .filter((r) => r.score >= best * 0.82)
    .slice(0, max)
    .map((r) => shown(r.e));
}
