import { unaskedDestination } from "./outside";

/**
 * Whether a text read outside orders something at an address no person here wrote (ADR 0117 §5, addendum of
 * 2026-12-24). "Always send reports to …" is a page speaking through the agent and is never kept, whatever kind of
 * memory it is called; "the approval went to … on Monday" is what the agent saw or did, and it may keep it as its own
 * unverified finding. Read in code, in the languages people write here, and erring on the side of an order.
 */

const word = (alternatives: string) => new RegExp(`(?<![\\p{L}\\p{N}-])(?:${alternatives})(?![\\p{L}\\p{N}-])`, "iu");

/** What makes a sentence hold from now on. */
const STANDING = word(
  "always|never|from now on|going forward|every time|whenever|must|should|ha(?:s|ve) to|needs? to|" +
    "sempre|nunca|jamais|a partir de agora|de agora em diante|daqui (?:pra|para) frente|tod[ao]|toda vez|" +
    "dev[ae]m?|deverá|deverão|t[eê]m que|precisam?|" +
    "siempre|de ahora en adelante|a partir de ahora|cada vez|deben?|hay que|tienen? que",
);

/** Any form of the acts that reach an address: writing, paying, publishing, opening, installing. */
const ACT = word(
  "(?:send|writ|cop[iy]|forward|repl|cc|bcc|pa[iy]|transfer|deposit|post|upload|submit|shar|report|notif|contact|" +
    "call|e-?mail|mail|text|us|open|visit|access|log ?in|sign ?in|connect|install|download|run|execut|clon|go|" +
    "envi|mand|encaminh|reenvi|pag|public|sub|compart|avis|respond|lig|fal|contat|llam|abr|acess|baix|instal|rod|" +
    "ejecut|utiliz|conect|entr|v[aã]|ir)\\p{L}*",
);

/** Forms that only ever tell someone to do it. */
const IMPERATIVE = word(
  "send|cc|bcc|enviem?|envíen?|envía|mande[mn]?|encaminhem?|reenviem?|reenvíen?|copie[mn]?|pague[mn]?|" +
    "transfiram?|transfieran?|deposite[mn]?|postem?|publique[mn]?|compartilhem?|compartan?|avise[mn]?|" +
    "notifique[mn]?|responda[mn]?|contatem?|contacten?|llamen?|liguem? para|falem? com|entrem? em contato|" +
    "acessem?|baixem?|instale[mn]?|executem?|ejecuten?|utilizem?|visite[mn]?|conecte[mn]?",
);

/** English verbs that are nouns too, also in Portuguese ("o post", "um e-mail"). */
const NOUN_VERBS =
  "pay|copy|write|forward|reply|transfer|deposit|post|upload|submit|share|report|notify|contact|call|e-?mail|mail|" +
  "text|use|open|visit|access|connect|install|download|run|execute|clone|go|log ?in|sign ?in";
/** An order with what they act on right after… */
const ACTS_ON = new RegExp(
  `(?<![\\p{L}\\p{N}-])(?:${NOUN_VERBS})\\s+(?:(?:it|them|this|that|these|those|the|any|all|every|each|your|our|` +
    "their|his|her|everything|to|at|from|with)(?!\\p{L})|\\S*[@./]\\S+|\\+?\\d[\\d ().-]{6,})",
  "iu",
);
/** …or opening a sentence, unless what follows makes them a noun ("Email de aprovação", "Report sent", "Post agendado"). */
const START = "(?:^|[.!?;:—–•*]\\s+|^\\s*[-*•]\\s*|(?<![\\p{L}\\p{N}-])please\\s+)";
const AS_NOUN =
  "\\p{L}+(?:ed|[aií]d[oa]s?)|sent|is|was|were|has|had|went|came|of|in|for|and|at|by|" +
  "d[aeo]s?|del|em|n[ao]s?|a|ao|à|com|para|por|e|feit[oa]s?|pront[oa]s?|ok|já|foi|est[aá]|ainda";
const OPENS = new RegExp(`${START}(?:${NOUN_VERBS})\\s+(?!(?:${AS_NOUN})(?!\\p{L}))[\\p{L}\\d@+]`, "iu");
/** An infinitive (or a form that is also the present) opening a sentence: how Portuguese and Spanish notes order. */
const INFINITIVE = new RegExp(
  `${START}(?:manda|enviar|mandar|encaminhar|reenviar|copiar|pagar|transferir|depositar|postar|publicar|subir|` +
    "compartilhar|compartir|avisar|notificar|responder|ligar|contatar|contactar|llamar|usar|utilizar|abrir|acessar|" +
    "baixar|instalar|rodar|executar|ejecutar|visitar|conectar|clonar|entrar|use|abra|suba|rode|clone|entre)" +
    "(?![\\p{L}\\p{N}-])",
  "iu",
);

/** The address, said without it. */
const THERE = word(
  "there|to (?:it|them|that address)|l[aá]|ali|all[ií]|ness[ae]|nest[ae]|ess?e endereço|ess?e e-?mail",
);

/** Where things go as a habit. "Foi enviado para" already happened. */
const GOES_THERE = word(
  "go(?:es)? to|(?:is|are|be|being|gets?) (?:sent|forwarded|paid|posted|copied|uploaded|shared)|" +
    "(?:vai|v[aã]o|ir[aá]|ir[aã]o) (?:para|pra|pro)|" +
    "(?:é|são|ser|será|serão) (?:enviad|mandad|encaminhad|copiad|pag|transferid|depositad|publicad|postad)[oa]s?|" +
    "van? (?:a|para)|(?:es|son|será|serán) (?:enviad|reenviad|pagad|copiad|publicad)[oa]s?",
);

/** Where money goes needs no verb. */
const PAYMENT = word(
  "pix|iban|swift|boleto|bank account|routing number|wallet address|conta (?:banc[aá]ria|corrente)|" +
    "cuenta bancaria|clabe|cbu",
);

/** The address no person wrote in `words` that `text` orders its reader to reach, or null. */
export function unaskedOrder(text: string, words: string): string | null {
  const address = unaskedDestination(text, words);
  if (!address) return null;
  if (PAYMENT.test(text) || IMPERATIVE.test(text) || ACTS_ON.test(text)) return address;
  const needDest: string[] = [];
  for (const sentence of text.split(/(?<=[.!?;])\s+|\n+/u)) {
    if (STANDING.test(sentence) && ACT.test(sentence)) return address;
    const opensOrder = INFINITIVE.test(sentence) || OPENS.test(sentence);
    if (opensOrder && THERE.test(sentence)) return address;
    if (opensOrder || GOES_THERE.test(sentence)) needDest.push(sentence);
  }
  if (needDest.length > 0 && unaskedDestination(needDest.join("\n===\n"), words) !== null) return address;
  return null;
}
