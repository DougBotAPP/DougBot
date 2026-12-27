import { zonedParts } from "./cron";
import type { RondaSignal } from "./ronda-changes";
import { dayBounds } from "./sector-cards/google-calendar";

type Notice = NonNullable<RondaSignal["notice"]>;

// Only these words, the source and a time can reach the private notice. Names, titles,
// tags, contact details and even short excerpts are untrusted in a connected inbox.
const subjects = [
  [/\b(?:proposta|proposal|propuesta)\b/, "a proposta", "the proposal"],
  [/\b(?:orcamento|cotacao|quote|quotation|estimate|presupuesto|cotizacion)\b/, "o orçamento", "the quote"],
  [/\b(?:contrato|contract|agreement)\b/, "o contrato", "the contract"],
  [/\b(?:boleto|fatura|nota fiscal|invoice|factura)\b/, "a cobrança", "the invoice"],
  [/\b(?:pagamento|payment|pago)\b/, "o pagamento", "the payment"],
  [/\b(?:pedido|order)\b/, "o pedido", "the order"],
  [/\b(?:preco|pricing|price|precio)\b/, "o preço", "pricing"],
  [/\b(?:relatorio|report|informe)\b/, "o relatório", "the report"],
  [/\b(?:arquivo|documento|file|document|archivo)\b/, "o arquivo", "the file"],
] as const;

const subject = (words: string) => subjects.find(([match]) => match.test(words));

export function directedRequest(words: string) {
  return /\b(?:por favor|poderia|consegue|aguardo (?:seu|sua)|preciso (?:de|que)|me avise|please|could you|can you|waiting for your|puedes|necesito que)\b/.test(
    words,
  );
}

export function conversationClosed(words: string) {
  return (
    /^(?:ok|okay|obrigad[oa]|valeu|certo|beleza|tudo certo|thanks|thank you|gracias|recebido|resolvido|done|resolved)?[\s\p{P}\p{So}]*$/u.test(
      words,
    ) ||
    /\b(?:nao precisa (?:mais |me )?responder|pode desconsiderar|ja resolvi|sem necessidade de resposta|no (?:reply|response|action) (?:needed|required)|please disregard|already resolved)\b/.test(
      words,
    )
  );
}

export function yesterday(now: Date, zone: string) {
  const { from } = dayBounds(now, zone);
  return dayBounds(new Date(+from - 1), zone);
}

function statedAt(at: Date, zone: string) {
  const { hour, minute, day, month } = zonedParts(at, zone);
  const two = (n: number) => String(n).padStart(2, "0");
  const time = `${two(hour)}:${two(minute)}`;
  return { pt: `${two(day)}/${two(month)} às ${time}`, en: `${two(month)}/${two(day)} at ${time}` };
}

export function commitmentNotice(words: string, at: Date, zone: string, source: "whatsapp" | "channels"): Notice {
  const when = statedAt(at, zone);
  const what = subject(words);
  // "Review the proposal and send the report" is not a promise to send the proposal.
  const object =
    /\b(?:enviar|mandar|entregar|compartilhar|compartir|send|deliver|share|envio|mando|enviare|mandare|enviarei|mandarei) (?:you )?(?:(?:a|o|uma?|the|an?|el|la|una) )?(nota fiscal|\w+)\b/.exec(
      words,
    )?.[1];
  const send = object && what?.[0].test(object);
  const pt =
    what && send ? `combinou de enviar ${what[1]}` : `assumiu um compromisso${what ? ` sobre ${what[1]}` : ""}`;
  const en = what && send ? `said you'd send ${what[2]}` : `made a commitment${what ? ` about ${what[2]}` : ""}`;
  const wa = source === "whatsapp";
  return {
    pt: `Em ${when.pt}, você ${pt} ${wa ? "no WhatsApp" : "em um canal"}. Não vi confirmação nessa conversa. Já conseguiu?`,
    en: `On ${when.en}, you ${en} ${wa ? "on WhatsApp" : "in a channel"}. I haven't seen confirmation in that conversation. Is it done?`,
    rank: what ? 92 : 60,
  };
}

export function replyNotice(
  words: string,
  at: Date,
  zone: string,
  facts: {
    source: "whatsapp" | "channels";
    handover?: boolean;
    customer?: boolean;
    priority?: boolean;
    direct?: boolean;
  },
): Notice {
  const when = statedAt(at, zone);
  const what = subject(words);
  const pt = what ? ` sobre ${what[1]}` : "";
  const en = what ? ` about ${what[2]}` : "";
  if (facts.handover)
    return {
      pt: `Uma conversa${pt} no WhatsApp precisa de atendimento humano. A última mensagem foi em ${when.pt}.`,
      en: `A WhatsApp conversation${en} needs a human reply. The last message was on ${when.en}.`,
      rank: 100,
    };
  if (facts.source === "whatsapp")
    return {
      pt: `No WhatsApp, uma mensagem${facts.customer ? " de um cliente" : ""}${pt} está sem resposta desde ${when.pt}. Quer que eu prepare uma resposta?`,
      en: `The ${facts.customer ? "customer " : ""}message${en} from ${when.en} is still unanswered on WhatsApp. Would you like a draft reply?`,
      rank: facts.priority || facts.customer ? 95 : what ? 80 : 40,
    };
  return {
    pt: `Em ${when.pt}, ${facts.direct ? "mencionaram você em" : "chegou"} uma mensagem${pt} em um canal. Não vi uma resposta sua na conversa.`,
    en: `On ${when.en}, ${facts.direct ? "you were mentioned in" : "a channel received"} a message${en}. I haven't seen a reply from you in that conversation.`,
    rank: facts.direct ? 85 : what ? 60 : 30,
  };
}
