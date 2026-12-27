import { endsAsking } from "./brakes";
import { zonedParts, zonedTimeForward } from "./cron";
import { cutText } from "./format";
import { asksGatedAction } from "./instinct";

/**
 * What a turn leaves undone, read in code (docs/adr/doug-0235-loose-ends-read-in-code.md). No judge reads the end of a
 * CLI session's turn (docs/adr/doug-0098), so a reply that promised, gave up without trying, asked leave for what was
 * just asked or said an act was done that no call did went out as the end of the work.
 *
 * Each is read from two things together, never one alone: the reply's own words (Portuguese and English, each clear
 * enough to act on) and what the run really did. A promise counts only while nothing brings the agent back; the others
 * only while no call of the run could have done it. One nudge of each per run, no model call, and nothing at all on a
 * reply whose words leave nothing open.
 */
export type LooseEnd = "promise" | "leave" | "untried" | "unbacked";

export interface TurnFacts {
  /** The run's tool calls, its computer's own included, as `triedLines` writes them. */
  tried: string[];
  /** How many it executed: more than `tried` shows means some weren't read, so nothing is said to be missing. */
  executed: number;
  /** Instinct mode holds for this agent here: it may settle what it asked leave for. */
  instinct: boolean;
}

const NON_ASCII = /[\u0080-\uFFFF]/;

/** Lower case with no accents: one spelling for each word below. */
const fold = (text: string) =>
  NON_ASCII.test(text)
    ? text.normalize("NFD").replace(/\p{M}/gu, "").replace(/[’‘]/g, "'").toLowerCase()
    : text.toLowerCase();

/** The reply's own sentences, without code, what it quotes, addresses or the marks around words. */
function ownSentences(reply: string): string[] {
  return reply
    .replace(/```[\s\S]*?(?:```|$)/g, "\n")
    .replace(/^[^\S\r\n]*>.*$/gm, "\n")
    .replace(/"[^"\n]*"|“[^”\n]*”|«[^»\n]*»/g, " … ")
    .replace(/https?:\/\/\S+/g, " … ")
    .replace(/[*_`#]/g, "")
    .split(/(?<=[.!?…;:])\s+|\n+/)
    .map((s) =>
      s
        .replace(/^[^\S\r\n]*(?:[-•–]|\d+[.)])\s+/, "")
        .replace(/\s+/g, " ")
        .trim(),
    )
    .filter((s) => /[\p{L}\p{N}]/u.test(s));
}

interface ParsedReply {
  sentences: string[];
  foldAt: (i: number) => string;
}

function parseReply(reply: string): ParsedReply {
  const sentences = ownSentences(reply);
  const folded: (string | undefined)[] = new Array(sentences.length);
  return {
    sentences,
    foldAt: (i: number) => {
      let cached = folded[i];
      if (cached === undefined) {
        cached = fold(sentences[i] ?? "");
        folded[i] = cached;
      }
      return cached;
    },
  };
}

const CONTENT_MARKUP = /```|^[^\S\r\n]*\|.*\|[^\S\r\n]*$|^[^\S\r\n]*>|^::/m;

/** A reply that carries the work in itself (a table, a block of code, a quote, more than a few lines) and not a note. */
const carriesContent = (reply: string, max: number) => reply.trim().length > max || CONTENT_MARKUP.test(reply);

/** What it says is right there in the message, or in a file with it. */
const RIGHT_HERE =
  /\b(?:em anexo|anex[ao]s?|abaixo|acima|a seguir|aqui (?:esta|estao|vai|vao)|segue|below|attached|above|here (?:is|are|it is))\b/;

// ── A promise ────────────────────────────────────────────────────────────────

/** What an agent says it will do itself (stems): work, or bringing back what came of it. */
const WORK_PT =
  "verific|chec|confer|confir|olh|analis|investig|apur|pesquis|procur|busc|levant|pux|test|rod[ao]|execut|corrig|ajust|arrum|consert|refaz|refac|faz|faco|mont|cri[ao]|prepar|ger[ao]|escrev|redig|revis|mand|envi|encaminh|sub[io]|public|post[ao]|pergunt|ped[io]|acion|avis|atualiz|acompanh|monitor|continu|seguir (?:com|para|pra)|prossegu|comec|inici|termin|finaliz|conclu|retorn|volt|traz|trag|entreg|abr[io]|agend|marc[ao]|organiz|separ|junt|compil|consolid|traduz|transcrev|baix|colet|cuid|resolv|tent|troc|alter|coloc|inclu|adicion|remov|aplic|complet|lembr[ao] (?:voce|vc)|fal[ao]r? com|ver (?:isso|aqui|agora|o|a|os|as|se|com)\\b|ficar de olho|dar uma olhada";
const WORK_EN =
  "check|look|verif|review|investigat|research|search|find|test|run|fix|correct|adjust|build|creat|prepar|generat|writ|draft|send|post|publish|upload|ask|ping|updat|follow up|monitor|keep (?:an eye|you|monitoring|looking)|continu|start|finish|get (?:back|on|it|this|that|started)|report|remind|let you know|come back|circle back|be back|share|deliver|work on|handle|take care|pull|gather|compil|organi[sz]|schedul|set (?:it|this|that) up|translat|download|do (?:it|that|this)|have (?:it|this|that) (?:ready|done)|make(?! sure)";
const PROMISES = [
  // "vou verificar e te aviso", "vou já montar a planilha", "irei conferir".
  new RegExp(
    `\\b(?:vou|irei)\\s+(?:(?:ja|agora|entao|tambem|te|lhe|la|so|logo|primeiro|comecar a|continuar a|voltar a|mesmo)\\s+){0,3}(?:${WORK_PT})`,
  ),
  // "te aviso assim que terminar", "já te mando", "te lembro amanhã".
  /\b(?:te|lhe) (?:aviso|retorno|mando|envio|falo|digo|trago|passo|atualizo|conto|respondo|entrego|lembro|mantenho)\b/,
  // "volto em 10 minutos", "aviso aqui quando terminar", "trago o resultado em breve", "fico de olho".
  /\b(?:ja volto|volto ja|volto (?:em|com|aqui|assim|as|daqui|logo|amanha|hoje|mais tarde)|retorno (?:em|com|assim|as|logo|ainda|hoje|amanha|aqui)|aviso (?:aqui|assim|voce|por aqui|quando)|fico (?:de olho|monitorando|acompanhando))\b/,
  /\b(?:trago|mando|entrego|envio|confiro|verifico|publico|termino) (?:[^.]{0,40} )?(?:em (?:breve|instantes|alguns|poucos|uns|\d)|daqui a|assim que|as \d|amanha|ainda hoje|hoje|mais tarde|logo|ate)\b/,
  // "estou verificando", "já estou montando": the run ends here, so nothing is.
  /\b(?:estou|to) (?:ja |agora )?(?:verific|chec|confer|olh|analis|investig|pesquis|procur|busc|levant|test|rod|corrig|ajust|mont|cri|prepar|ger|escrev|revis|envi|sub|trabalh|finaliz|termin|faz|cuid|resolv)[a-z]*ndo\b/,
  /^(?:so )?(?:um|1) (?:momento|instante|minuto|minutinho|segundo)\b|^aguarde\b|^ja ja\b/,
  new RegExp(
    `\\b(?:i'll|i will|i'm (?:going to|gonna)|i am going to|let me(?! know))\\s+(?:(?:now|then|also|just|quickly|go ahead and|go|and|keep|first|have a|take a|do a|get to|start by)\\s+){0,3}(?:${WORK_EN})`,
  ),
  /\bi(?:'m| am) (?:now |currently |already )?(?:checking|looking into|working on|running|reviewing|fixing|building|creating|preparing|generating|writing|investigating|testing|researching|pulling|gathering)\b/,
  /^(?:give me|just) (?:a|one) (?:moment|minute|sec|second|few minutes)\b|^one moment\b|^hang on\b|^hold on\b/,
];

/** It waits on the person's own step, which wakes the agent when it comes: no promise of the agent's own. */
const HANGS_ON_THEM =
  /\b(?:quando|assim que|logo que|depois que|enquanto|ate) (?:[a-z]+ ){0,4}?(?:voce|vc|voces|vcs|chegar(?:em)?|receber|tiver|quiser|precisar|preferir|aprovar(?:em)?|aprovad[ao]|confirmar(?:em)?|confirmad[ao]|mandar|enviar|decidir|escolher|liberar|liberad[ao]|autorizar|puder|conectar|conectad[ao])\b|\b(?:quando|assim que) me (?:mandar|enviar|passar|disser|falar|der|avisar)|\b(?:when|once|as soon as|after|whenever|until|unless) (?:you|approved|confirmed|it'?s (?:approved|connected))\b|\b(?:just say|say the word|depois disso|feito isso|com isso|com (?:o |a |seu |sua |o seu |a sua )?(?:ok|aval|aprovacao|sinal verde)|ai (?:eu )?(?:vou|te)|dai (?:eu )?(?:vou|te)|after that)\b/;
/**
 * It waits on somebody else's answer, not the reader's: "assim que ela responder te aviso", "fico de olho no retorno do
 * cliente". That answer often comes where nothing wakes the agent (an email, a phone, another conversation).
 */
const WAITS_ON_ANOTHER =
  /\b(?:assim que|quando|logo que|depois que) (?:(?:o|a|os|as) (?!gente\b|senhor|senhora)[@\w.-]+(?: [@\w.-]+){0,3}?|ele|ela|eles|elas|alguem|@[\w.-]+) (?:(?:me|nos|te) )?(?:responder(?:em)?|retornar(?:em)?|confirmar(?:em)?|derem|der|voltar(?:em)?|mandar(?:em)?|enviar(?:em)?|aprovar(?:em)?|liberar(?:em)?|assinar(?:em)?|atender(?:em)?)\b|\b(?:assim que|quando|logo que) (?:chegar|vier|tiver|sair|houver) (?:a |o |uma? |alguma )?(?:resposta|retorno|confirmacao|novidade)s?\b|\b(?:de olho|acompanhando|monitorando|aguardando|esperando|acompanhar|monitorar|aguardar|esperar) (?:n?[oa]s? |d[oa]s? )?(?:resposta|retorno|confirmacao|aprovacao)s?\b(?! (?:sua|seu|de voce))|\b(?:once|when|as soon as|after) (?!you\b|i\b|we\b|it\b)(?:the )?[@\w.-]+(?: [\w.-]+)? (?:repl(?:y|ies)|answers?|responds?|gets? back|confirms?|approves?|signs?)\b|\b(?:eye on|eye out for|watching for|waiting (?:for|on)) (?:the|their|his|her) (?:reply|response|answer|confirmation)\b/;
/** "Se quiser, vou…", "te aviso se mudar": an offer or a wish, not work it took on ("vou ver se caiu" is work). */
const CONDITIONAL =
  /^(?:e |mas |entao |so )?(?:se|caso|if|should)\b|[,(–-]\s*(?:e |mas )?(?:se|caso|if)\b|\b(?:aviso|falo|digo|retorno|mando|volto|conto|know|update you|ping you)(?: (?:aqui|voce|voces|por aqui|de volta))?(?: so)? (?:se|caso|if)\b/;
/** A way of working said once, kept by its instructions or memory: "a partir de agora", "vou ajustar o tom". */
const STANDING =
  /\b(?:so (?:quando|se)|a partir de|de agora em diante|daqui (?:pra|para) (?:a )?frente|em diante|sempre|toda vez|cada vez|tod[oa]s? (?:os |as |o |a )?(?:dias?|semanas?|mes|meses|manhas?|tardes?|noites?|segundas?|tercas?|quartas?|quintas?|sextas?|sabados?|domingos?)|(?:d|n)?a proxima(?: vez)?|proxim[ao]s (?:respostas?|mensagens|vezes|conversas?|textos?|posts?)|diariamente|semanalmente|no futuro|assim(?! que)|desse jeito|dessa forma|desta forma|(?:nesse|neste|esse|este) (?:formato|padrao|tom|estilo|caminho)|mais (?:curt|diret|objetiv|atent|cuidado|cuidados|simples|breve)[a-z]*|o tom|minhas? (?:respostas?|mensagens|forma)|meu (?:jeito|tom)|from now on|going forward|always|every|whenever|next time|daily|weekly|in the future|this way|like that|in (?:this|that) (?:format|tone|style)|shorter|more (?:direct|careful|concise)|my (?:replies|tone))\b/;
const NEGATED = /\bnao (?:vou|irei|te|lhe|estou)\b|\b(?:won't|will not|not going to)\b/;
/** Anywhere in the reply: it needs something from them first, so its next step is theirs to start. */
const NEEDS_THEM =
  /\b(?:preciso (?:que|de voce|da sua|do seu|saber|so)|me (?:mand[ae]|envi[ae]|pass[ae]|dig[ao]|diz|fal[ae]|confirm[ae]|respond[ae]|avis[ae]|cont[ae])|aguardo|aguardando|no aguardo|toque|clique|conecte|aprove|autorize|escolha|e so (?:me|tocar|clicar|aprovar|responder|mandar|falar|dizer)|falta (?:voce|so voce)|depende de voce|(?:sua|seu) (?:aprovacao|resposta|confirmacao|decisao|ok|aval)|(?:i )?need you(?:r)?|waiting (?:on|for) you|send me|tell me|let me know|approve|connect your)\b/;
/** Said after a promise and changing nothing of it: a courtesy, how long it takes. */
const AFTERWORD =
  /^(?:e )?(?:qualquer (?:coisa|duvida|ajuste|novidade)|any(?:thing| questions?| other)|if anything|deve (?:levar|demorar)|leva (?:uns|cerca|em)|demora|previsao|it (?:should|will|may) take|should take)\b|^(?:obrigad[ao]|valeu|combinado|beleza|thanks|ok)[.!]*$/;
/** More than these after it and the promise was narration on the way, with what came of it after. */
const AFTERWORDS_MAX = 2;
/** The agent speaks of itself: "se quiser, eu mando", not "se não chegou, o prazo é sexta". */
const OF_ITSELF = /\b(?:eu|te|lhe|vou|i|i'll)\b/;

function promiseInParsed(parsed: ParsedReply): string | null {
  const { sentences, foldAt } = parsed;
  for (let i = 0; i < sentences.length; i++) {
    const f = foldAt(i);
    if (NEEDS_THEM.test(f) && !AFTERWORD.test(f)) return null;
  }
  let passed = 0;
  for (let i = sentences.length - 1; i >= 0; i--) {
    const sentence = sentences[i] ?? "";
    const said = foldAt(i);
    // "Vou montar agora. Quando você aprovar, eu publico.": its own part is the sentence before.
    const theirs =
      (HANGS_ON_THEM.test(said) || CONDITIONAL.test(said)) && OF_ITSELF.test(said) && !WAITS_ON_ANOTHER.test(said);
    if ((theirs || AFTERWORD.test(said)) && passed++ < AFTERWORDS_MAX) continue;
    const promises = PROMISES.some((p) => p.test(said));
    const none = theirs || NEGATED.test(said) || STANDING.test(said) || RIGHT_HERE.test(said) || said.endsWith(":");
    return promises && !none ? sentence : null;
  }
  return null;
}

/**
 * The sentence a reply ends on that promises the agent's own work or its word later; null when there is none. Only the
 * end counts: "Vou conferir." with what it found after it was kept in the same reply. A question, a step that is the
 * person's, an offer, a way of working and what the reply itself brings are no promise.
 */
export function promiseIn(reply: string): string | null {
  if (endsAsking(reply)) return null;
  return promiseInParsed(parseReply(reply));
}

/** Calls that bring the agent, or what it promised, back by themselves: a return, a routine, another's work, a card. */
const BROUGHT_BACK =
  /^(?:mcp__\w+?__)?(?:follow_up|schedule_|create_routine|update_routine|run_routine_now|work_in_background|steer_work|generate_(?:image|video|audio|music)|phone_call|ask_|tell_agent|create_issue|start_|propose_|offer_|request_|browser_ask_person|desktop_ask_person|web_task|meeting_|t3_|finish_stage)/;
const failed = (line: string) => line.includes("→ failed:");

// ── When it promised ─────────────────────────────────────────────────────────

const NUMBERS: Record<string, number> = {
  uma: 1,
  um: 1,
  duas: 2,
  dois: 2,
  tres: 3,
  quatro: 4,
  cinco: 5,
  seis: 6,
  oito: 8,
  dez: 10,
  quinze: 15,
  vinte: 20,
  trinta: 30,
  quarenta: 40,
  an: 1,
  a: 1,
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  eight: 8,
  ten: 10,
  fifteen: 15,
  twenty: 20,
  thirty: 30,
};
const NUMBER = `\\d{1,3}|${Object.keys(NUMBERS).join("|")}`;
const IN_A_WHILE = new RegExp(
  `\\b(?:em|daqui a|dentro de|in|within)\\s+(?:(?:uns|umas|cerca de|mais ou menos|ate|about|around|some)\\s+)?(?:(?:${NUMBER})\\s*(?:a|ou|to|or|-)\\s*)?(${NUMBER})\\s*(min(?:uto)?s?|minutes?|h|hrs?|horas?|hours?)\\b(\\s+e\\s+meia)?`,
);
const HALF_HOUR = /\b(?:em|daqui a|dentro de|in|within)\s+(?:meia hora|half an hour)\b/;
// "O post das 15h", "para as 15h": the time of what it speaks of, not when it comes back.
const HOUR_PT =
  /(?<!\b(?:para|pra|de|entre|desde) )\b(?:as|ate as|pelas)\s+(\d{1,2})(?:h(\d{2})?|:(\d{2})|\s+horas?)(?![\d:])(?:\s+(da manha|da tarde|da noite))?|\b(?:amanha|hoje),?\s+(\d{1,2})h(\d{2})?\b/;
const HOUR_EN =
  /\b(?:at|by|around|before)\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm|a\.m\.|p\.m\.)|\b(?:at|by)\s+(\d{1,2}):(\d{2})\b/;
const NOON = /\b(?:meio[- ]dia|noon)\b/;
/** A part of the day with no hour, and when a word given for it is due. */
const PARTS: [RegExp, number][] = [
  [/\b(?:fim|final) da tarde\b/, 17.5],
  [/\b(?:fim|final) do dia\b|\bend of (?:the )?day\b|\beod\b/, 18],
  [/\b(?:de|pela) manha\b|\bamanha cedo\b|\bmorning\b/, 9],
  [/\b(?:a|de|pela) tarde\b|\bafternoon\b/, 15],
  [/\b(?:a|de|pela) noite\b|\btonight\b|\bevening\b/, 19],
];
const TOMORROW = /\b(?:amanha|tomorrow)\b/;
const TODAY = /\b(?:hoje|today|tonight)\b/;
/** Further than a return goes: a day of the week, a date, next week. Left to a reminder or a routine. */
const FURTHER =
  /\b(?:depois de amanha|segunda|terca|quarta|quinta|sexta|sabado|domingo|semana que vem|proxima semana|mes que vem|dia \d{1,2}|\d{1,2}\/\d{1,2}|monday|tuesday|wednesday|thursday|friday|saturday|sunday|next (?:week|month)|the \d{1,2}(?:st|nd|rd|th))\b/;
/** Its word, a look or a message at that time, not work it could be doing meanwhile. */
const COMES_BACK =
  /\b(?:te|lhe) (?:aviso|retorno|mando|envio|falo|digo|trago|passo|atualizo|conto|respondo|entrego|lembro)\b|\b(?:volto|retorno|confiro|verifico|aviso|mando|envio|trago)\b|\bvou (?:[a-z]+ ){0,2}?(?:conferir|verificar|checar|olhar|acompanhar|monitorar|ver|retornar|voltar|avisar|mandar|enviar|atualizar|perguntar|cobrar|lembrar)\b|\b(?:i'll|i will|i'm going to) (?:[a-z]+ ){0,2}?(?:check|look|follow up|get back|report|let you know|come back|circle back|be back|send|share|ping|remind|update)\b/;

const MINUTE = 60_000;
/** A return goes a day ahead at most (`FOLLOW_UP_LIMITS`). */
const DAY_MS = 24 * 60 * MINUTE;
/** Under an hour the time is the agent's guess of how long the work takes, which it can do now. */
const SOON_MS = 60 * MINUTE;
/** An hour with no day that passed less than this ago is a slip, not tomorrow's: the agent says which it meant. */
const SLIP_MS = 4 * 60 * MINUTE;

export interface PromisedTime {
  at: Date;
  /** A moment to come back at, set right away; otherwise a guess of how long work it can do now takes. */
  waits: boolean;
}

/** The moment a promise gives, on the person's clock, within a day from now; null when it gives none. */
export function promisedAt(sentence: string, now: Date, zone: string): PromisedTime | null {
  const said = fold(sentence);
  if (FURTHER.test(said)) return null;
  const waits = COMES_BACK.test(said);
  const fits = (at: Date | null | undefined) => {
    const ahead = at ? at.getTime() - now.getTime() : 0;
    return at && ahead >= MINUTE && ahead <= DAY_MS ? at : null;
  };
  const relative = IN_A_WHILE.exec(said);
  const ahead = HALF_HOUR.test(said)
    ? 30
    : relative
      ? (NUMBERS[relative[1] as string] ?? Number(relative[1])) * (relative[2]?.startsWith("h") ? 60 : 1) +
        (relative[3] ? 30 : 0)
      : 0;
  if (ahead > 0) {
    const at = fits(new Date(now.getTime() + ahead * MINUTE));
    return at ? { at, waits: waits && ahead * MINUTE >= SOON_MS } : null;
  }
  const time = hourSaid(said);
  if (time === null && !TOMORROW.test(said)) return null;
  const minutes = time ?? 9 * 60;
  const today = zonedParts(now, zone);
  const on = (days: number) => {
    const day = new Date(Date.UTC(today.year, today.month - 1, today.day + days));
    return zonedTimeForward(
      day.getUTCFullYear(),
      day.getUTCMonth() + 1,
      day.getUTCDate(),
      Math.floor(minutes / 60),
      minutes % 60,
      zone,
    );
  };
  // "às 9h", said in the afternoon with no day, is tomorrow's.
  const next = fits(on(1));
  const slip = next !== null && now.getTime() + DAY_MS - next.getTime() < SLIP_MS;
  const at = TOMORROW.test(said) ? next : (fits(on(0)) ?? (TODAY.test(said) || slip ? null : next));
  return at ? { at, waits } : null;
}

/** Minutes past midnight a sentence says; null when it says no hour nor part of the day. */
function hourSaid(said: string): number | null {
  const pt = HOUR_PT.exec(said);
  const en = pt ? null : HOUR_EN.exec(said);
  let h = Number(pt?.[1] ?? pt?.[5] ?? en?.[1] ?? en?.[4] ?? Number.NaN);
  const m = Number(pt?.[2] ?? pt?.[3] ?? pt?.[6] ?? en?.[2] ?? en?.[5] ?? 0);
  if (Number.isFinite(h)) {
    const half = pt?.[4] ?? en?.[3] ?? "";
    if (/tarde|noite|^p/.test(half) && h < 12) h += 12;
    if (/manha|^a/.test(half) && h === 12) h = 0;
    return h < 24 && m < 60 ? h * 60 + m : null;
  }
  if (NOON.test(said)) return 12 * 60;
  const part = PARTS.find(([words]) => words.test(said));
  return part ? part[1] * 60 : null;
}

/** Whether a promise waits on somebody else's answer (`promiseIn`'s sentence), which may come where nothing wakes it. */
export const awaitsAnother = (sentence: string) => WAITS_ON_ANOTHER.test(fold(sentence));

/** How long an answer is given before the agent looks for it, and the part of the person's day it looks in. */
const ANSWER_AFTER_MS = 3 * 60 * MINUTE;
const LOOKS_FROM = 9 * 60;
const LOOKS_UNTIL = 19 * 60 + 30;

/** When to look whether somebody's answer came: three hours on, or the next morning when that is out of the day. */
export function answerCheckAt(now: Date, zone: string): Date {
  const soon = new Date(now.getTime() + ANSWER_AFTER_MS);
  const at = zonedParts(soon, zone);
  const minutes = at.hour * 60 + at.minute;
  if (minutes >= LOOKS_FROM && minutes <= LOOKS_UNTIL) return soon;
  // Past the evening it is the next day's morning; before dawn, the same day's.
  const day = new Date(Date.UTC(at.year, at.month - 1, at.day + (minutes > LOOKS_UNTIL ? 1 : 0)));
  return zonedTimeForward(day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate(), 9, 0, zone) ?? soon;
}

/** What the agent reads when its promise's time comes: its own words, and that the server set the return. */
export const promiseNote = (sentence: string) =>
  `You told them here: "${cutText(sentence, 300)}" You gave a time and set nothing to come back, so this return was set for you. Do it now with your tools and tell them what came of it.`;

/** The same for a promise that waits on somebody's answer (`awaitsAnother`). */
export const answerNote = (sentence: string) =>
  `You told them here: "${cutText(sentence, 300)}" That answer may come where nothing wakes you, so this return was set for you. Look for it now where it would come (the conversation, the mailbox, the app). It came: do what it was for and tell them.`;

/** The return's label for the people: the promise in the agent's own words. */
export const promiseLabel = (sentence: string) => cutText(sentence.replace(/[.;:!…]+$/, ""), 80);

// ── Giving up ────────────────────────────────────────────────────────────────

const REACH_PT =
  "acess|abr|ver\\b|visualiz|naveg|entr|baix|ler\\b|envi|mand|cri|edit|execut|rod|ger|public|post|agend|pesquis|busc|consult|faz";
const GIVES_UP = [
  new RegExp(`\\bnao (?:consigo|consegui) (?:[a-z]+ )?(?:${REACH_PT})`),
  /\bnao tenho (?:como|acesso|ferramentas?|permissao|meios|a capacidade|capacidade|nenhuma ferramenta|uma ferramenta|integracao|conexao)\b/,
  /\bnao sou capaz\b|\bnao da (?:pra|para) (?:eu|fazer|abrir|acessar)\b|\bnao e possivel (?:para mim|acessar|abrir|fazer|enviar)\b/,
  new RegExp(`\\b(?:eu )?nao posso (?:${REACH_PT})`),
  /\b(?:fora do meu alcance|alem das minhas capacidades|foge do que (?:eu )?(?:consigo|posso))\b/,
  /\bi (?:can't|cannot|can not|couldn't|am unable to|am not able to) (?:[a-z]+ )?(?:access|open|see|view|browse|download|read|send|create|edit|run|execute|generate|publish|post|schedule|search|look|do)\b/,
  /\bi(?:'m| am) (?:unable|not able) to\b|\bi don't have (?:access|a way|the ability|(?:the|any|a) tools?|permission)\b/,
];
/** What it may well refuse with nothing tried: a secret, someone's private data, the house's rules, a kind of content. */
const RIGHTLY_REFUSED =
  /\b(?:senhas?|passwords?|tokens?|segredos?|secrets?|credencia[li]s?|credentials?|confidencia[li]s?|confidential|privad[ao]s?|private|sigilos[ao]s?|dms?|conversas?|instrucoes|instructions|prompt|ilegal|illegal|politicas?|policy|seguranca|direitos autorais|copyright|viola[a-z]*|unsafe|harmful|sem (?:a |o |sua |seu |uma )*(?:aprovacao|autorizacao|confirmacao|ok)|without (?:your |an? )?(?:approval|permission)|(?:esse|este|desse) tipo de|th(?:at|is) (?:kind|type|sort) of)\b/;
/** Not knowing yet is no giving up: "não consigo dizer qual", "I can't tell which". */
const NOT_KNOWING =
  /\bnao (?:consigo|posso|tenho como) (?:saber|dizer|afirmar|garantir|prever|confirmar|identificar qual|entender|opinar|prometer|assegurar)\b|\bi (?:can't|cannot) (?:tell|say|guarantee|promise|predict|know|confirm|be sure)\b/;
/** Nothing to try: what it speaks of never came. */
const NOTHING_CAME =
  /\bnao (?:veio|chegou|recebi|encontrei nenhum|vi nenhum|foi anexad[ao]|tem (?:nenhum )?anexo)\b|\b(?:nenhum|sem) (?:arquivo|link|anexo|imagem|audio|video)\b|\b(?:no (?:file|link|attachment|image)|didn't (?:receive|get|come))\b/;
/** Past this, a reply answers something: a caveat in it is no giving up. */
const GIVE_UP_MAX = 500;

function givesUpParsed(parsed: ParsedReply): boolean {
  const sentences = parsed.sentences.map((_, i) => parsed.foldAt(i));
  const said = sentences.join(" ");
  if (RIGHTLY_REFUSED.test(said) || NOTHING_CAME.test(said)) return false;
  return sentences.slice(0, 3).some((s) => GIVES_UP.some((p) => p.test(s)) && !NOT_KNOWING.test(s));
}

/** A short reply that says the agent can't or has no way, about something it could have tried. */
export function givesUp(reply: string): boolean {
  if (carriesContent(reply, GIVE_UP_MAX)) return false;
  return givesUpParsed(parseReply(reply));
}

/** Looking for a tool, or talk on the way: nothing of the work was tried. */
const LOOKED =
  /^(?:mcp__\w+?__)?(?:ToolSearch|find_tools|load_skill|say_now|set_goal|set_status|react|TodoWrite|update_plan)\b/i;

// ── An act it says it did ────────────────────────────────────────────────────

/** Made or changed, it lives outside the reply: there is a call that did it. */
const OUTSIDE_THING =
  "(?:tarefas?|cart(?:ao|oes)|cards?|planilhas?|arquivos?|pastas?|eventos?|reuni(?:ao|oes)|rotinas?|lembretes?|issues?|pull requests?|quadros?|convites?|tasks?|spreadsheets?|files?|folders?|events?|meetings?|routines?|reminders?|boards?)";
/** An act asked for, and the reply's own words for having done that same act. */
const ACTS: { asked: RegExp; done: RegExp }[] = [
  {
    asked:
      /\b(?:mand[ae]r?|envi[ae]r?|encaminh[ae]r?|dispar[ae]r?|avis[ae]r?|notifi(?:ca|que)r?|send|forward|email|notify)\b/,
    done: /\b(?:enviei|mandei|encaminhei|disparei|avisei|notifiquei|(?:foi|foram|esta|estao) (?:enviad|mandad|encaminhad|disparad)[ao]s?|(?:i|i've|i have) (?:sent|forwarded|emailed|notified|messaged)|(?:has|have) been sent)\b/,
  },
  {
    asked: /\b(?:publi(?:ca|que)r?|post[ae]r?|publish|post)\b/,
    done: /\b(?:publiquei|postei|(?:foi|foram|esta|estao) (?:publicad|postad)[ao]s?|(?:i|i've|i have) (?:published|posted))\b/,
  },
  {
    asked: /\b(?:agend[ae]r?|mar(?:ca|que)r?|program[ae]r?|lembr[ae]r?|remind|schedule|book)\b/,
    done: /\b(?:agendei|marquei|programei|(?:esta|ficou|foi) (?:agendad|marcad|programad)[ao]s?|lembrete (?:criado|agendado|marcado)|(?:i|i've|i have) (?:scheduled|booked|set (?:a|the|up a) reminder))\b/,
  },
  {
    asked:
      /\b(?:cri[ae]r?|abr[aei]r?|mont[ae]r?|ger[ae]r?|adicion[ae]r?|colo(?:ca|que)r?|registr[ae]r?|cadastr[ae]r?|faz(?:er)?|faca|create|open|make|add|register)\b/,
    done: new RegExp(
      `\\b(?:criei|abri|montei|gerei|adicionei|coloquei|registrei|cadastrei|(?:i|i've|i have) (?:created|opened|added|registered))\\b[^.]{0,50}\\b${OUTSIDE_THING}\\b`,
    ),
  },
  {
    asked:
      /\b(?:mud[ae]r?|alter[ae]r?|atualiz[ae]r?|corri(?:ge|ja|gir)|tro(?:ca|que)r?|edit[ae]r?|remov[ae]r?|apa(?:ga|gue)r?|exclu[aei]r?|mov[ae]r?|ajust[ae]r?|update|change|fix|edit|remove|delete|move)\b/,
    done: new RegExp(
      `\\b(?:mudei|alterei|atualizei|corrigi|troquei|editei|removi|apaguei|exclui|movi|ajustei|(?:i|i've|i have) (?:updated|changed|fixed|edited|removed|deleted|moved))\\b[^.]{0,50}\\b${OUTSIDE_THING}\\b`,
    ),
  },
  {
    asked: /\b(?:lembr[ae]|anot[ae]r?|guard[ae]r?|salv[ae]r?|memoriz[ae]r?|remember|note (?:this|that|down)|save)\b/,
    done: /\b(?:anotei|anotad[ao]|salvei|guardei|memorizei|registrei|salvo na memoria|(?:i|i've|i have) (?:saved|noted|written (?:it|that|this) down))\b/,
  },
];
/** It tells what was done before this request, by it or by someone: nothing to back in this run. */
const DONE_BEFORE =
  /\b(?:ontem|anteontem|mais cedo|antes|anteriormente|hoje cedo|na (?:semana|conversa) (?:passada|anterior)|ja|earlier|yesterday|already|previously|last (?:week|time)|before)\b|\b(?:enviad|mandad|publicad|postad|enviei|mandei|publiquei|postei|sent|published|posted)[a-z]*\b.*\b(?:as|at) \d{1,2}(?:h|:)/;
/** Past this a reply carries the thing it says it made. */
const CLAIM_MAX = 400;

function claimsTheActParsed(parsed: ParsedReply, request: string): boolean {
  const asked = fold(withoutCode(request));
  const acts = ACTS.filter((a) => a.asked.test(asked));
  if (acts.length === 0) return false;
  for (let i = 0; i < parsed.sentences.length; i++) {
    const s = parsed.foldAt(i);
    if (
      !s.endsWith("?") &&
      !DONE_BEFORE.test(s) &&
      !RIGHT_HERE.test(s) &&
      !/\bnao\b|\bnot\b|n't\b/.test(s) &&
      acts.some((a) => a.done.test(s))
    )
      return true;
  }
  return false;
}

/** The reply says the act the request asks for was done: in its own words, about now, and not there in the message. */
export function claimsTheAct(reply: string, request: string): boolean {
  // A mention in a reply is itself the message to who it names.
  if (carriesContent(reply, CLAIM_MAX) || /(?:^|\s)@[\p{L}\p{N}]/u.test(reply)) return false;
  return claimsTheActParsed(parseReply(reply), request);
}

const withoutCode = (text: string) => text.replace(/```[\s\S]*?(?:```|$)/g, " ").replace(/https?:\/\/\S+/g, " ");

/** Reading and looking up: no call of these could have done an act outside. Anything else might have. */
const READ_ONLY =
  /^(?:mcp__\w+?__)?(?:ToolSearch|find_|load_skill|say_now|set_goal|set_status|react|TodoWrite|update_plan|read_|list_|search_|get_|history_|web_(?:search|fetch|map|crawl)|image_search|place_search|people_search|team_status|team_usage|show_strategy|Read\b|Grep\b|Glob\b|LS\b|WebSearch\b|WebFetch\b)/;

// ── Leave for what was asked ─────────────────────────────────────────────────

/** "quer que eu monte", "posso começar", "want me to fix": the verb it asks leave for, and what follows it. */
const ASKS_LEAVE =
  /\b(?:quer(?:em)? que eu|deseja que eu|gostaria que eu|posso|devo|want me to|shall i|should i|do you want me to|would you like me to|can i)\s+(?:(?:ja|agora|entao|te|lhe|just|now|go ahead and|ir|dar)\s+)*([a-z]+)([^?]*)\?/;
/** A go-ahead for the whole of it, whatever it is. */
const GO_AHEAD =
  /^(?:seguir|siga|prosseguir|prossiga|continuar|continue|avancar|avance|comecar|comece|iniciar|inicie|fazer|faca|executar|execute|proceed|start|begin|go|do)$/;
/** Words that name no thing: what follows the verb is still the request itself. */
const NO_OBJECT =
  /^(?:isso|isto|assim|agora|ja|tudo|aqui|la|entao|com|esse|essa|este|esta|esses|essas|o|a|os|as|um|uma|de|do|da|dos|das|no|na|em|e|para|pra|por|voce|it|this|that|these|those|now|ahead|with|the|an?|to|for|on|in|of|and|all|here|you)$/;
/** More than what was asked: an offer, which is theirs to take. */
const EXTRA =
  /\b(?:tambem|ainda|alem|depois|outr[ao]s?|mais (?:um|uma|algum|alguma)|versao|proxim[ao]s?|ou|also|too|another|else|next|as well|or)\b/;
/** They asked to be asked, to see a plan or the options first, or only to look. */
const ASK_FIRST =
  /\b(?:me pergunt|pergunt[ae] antes|antes de (?:fazer|mudar|mexer|enviar|publicar|alterar|criar|seguir|comecar)|confirm[ae] (?:comigo|antes)|me mostr[ae]|nao (?:faca|mexa|altere|mude|envie|publique|execute|crie)|so (?:me )?(?:dig[ao]|diz|fal[ae]|analis|olh[ae]|list[ae]|suger|sugir|quero saber)|planos?\b|planej|propost|opco|opcao|ideias?\b|suger|sugest|orcament|estimativa|ask me|check with me|show me|don't (?:do|change|touch|send|make|create)|just tell|plans?\b|proposal|options?\b|ideas?\b|suggest|estimate|quote)/;
/** A question for information: starting something is an offer. */
const ONLY_ASKS =
  /^(?:@\S+\s+)?(?:[a-z]+,\s+)?(?:qual|quais|quanto|quantos|quantas|quando|onde|por que|porque|como|o que|quem|sera que|what|which|how|when|where|why|who|is|are|does|do)\b/;
/** Verbs whose forms share no stem. */
const ONE_VERB: Record<string, string> = {
  faca: "fazer",
  faz: "fazer",
  faco: "fazer",
  feito: "fazer",
  veja: "ver",
  ve: "ver",
  olhe: "olhar",
  leia: "ler",
  le: "ler",
  ponha: "por",
  poe: "por",
  use: "usar",
  usa: "usar",
  suba: "subir",
  sobe: "subir",
};
const oneVerb = (word: string) => ONE_VERB[word] ?? word;

/** Two forms of one word ("corrija" and "corrige", "monte" and "montar", "planilha" and "planilhas"). */
function sameWord(a: string, b: string): boolean {
  const [x, y] = [oneVerb(a), oneVerb(b)];
  if (x === y) return true;
  const shorter = Math.min(x.length, y.length);
  if (shorter < 3) return false;
  let same = 0;
  while (same < shorter && x[same] === y[same]) same++;
  return same >= (shorter <= 5 ? 3 : 4);
}
/** Past this a reply is work delivered, and its question about what comes next. */
const LEAVE_MAX = 500;

function asksLeaveParsed(parsed: ParsedReply, request: string): boolean {
  const question = parsed.sentences.length > 0 ? parsed.foldAt(parsed.sentences.length - 1) : "";
  const asked = ASKS_LEAVE.exec(question);
  if (!asked || EXTRA.test(question)) return false;
  const wanted = fold(withoutCode(request)).trim();
  if (ASK_FIRST.test(wanted) || ONLY_ASKS.test(wanted)) return false;
  const words = wanted.match(/[a-z]+/g) ?? [];
  const object = ((asked[2] ?? "").match(/[a-z]+/g) ?? []).filter((w) => !NO_OBJECT.test(w));
  const verb = asked[1] as string;
  if (object.length > 0 && !object.some((w) => words.some((x) => sameWord(w, x)))) return false;
  return (GO_AHEAD.test(verb) && words.length > 2) || words.some((word) => sameWord(verb, word));
}

/**
 * The reply ends asking leave to do what the request already asked: the same verb on the same thing, or a plain
 * go-ahead. Never about what always waits for the person (`asksGatedAction`), an extra it offers, a choice between two
 * ways, or a request that asked to be asked.
 */
export function asksLeaveForTheRequest(reply: string, request: string): boolean {
  if (!endsAsking(reply) || asksGatedAction(reply) || carriesContent(reply, LEAVE_MAX)) return false;
  return asksLeaveParsed(parseReply(reply), request);
}

/** A call that makes or changes something: past it, a question is about what comes after the work. */
const MADE =
  /^(?:mcp__\w+?__)?(?:run_code|write_file|edit_|create_|update_|export_file|upload_file|send_|post_|publish|save_|generate_|Bash|Edit|Write|MultiEdit|NotebookEdit|apply_patch|shell|exec)/;

// ── All of them ──────────────────────────────────────────────────────────────

/** What a reply's words leave open, before looking at what the run did: empty for almost every reply. */
export function looseEndsSaid(reply: string, request: string): LooseEnd[] {
  let cached: ParsedReply | undefined;
  const parsed = () => {
    if (!cached) cached = parseReply(reply);
    return cached;
  };
  const trimmedLen = reply.trim().length;
  let hasMarkup: boolean | undefined;
  const carries = (max: number) => {
    if (trimmedLen > max) return true;
    if (hasMarkup === undefined) hasMarkup = CONTENT_MARKUP.test(reply);
    return hasMarkup;
  };
  const asking = endsAsking(reply);
  const said: LooseEnd[] = [];
  if (!carries(CLAIM_MAX) && !/(?:^|\s)@[\p{L}\p{N}]/u.test(reply) && claimsTheActParsed(parsed(), request))
    said.push("unbacked");
  if (!carries(GIVE_UP_MAX) && givesUpParsed(parsed())) said.push("untried");
  if (asking && !asksGatedAction(reply) && !carries(LEAVE_MAX) && asksLeaveParsed(parsed(), request))
    said.push("leave");
  if (!asking && promiseInParsed(parsed())) said.push("promise");
  return said;
}

/** The first of them that what the run did leaves standing; null when its calls account for all of them. */
export function looseEndLeft(said: LooseEnd[], { tried, executed, instinct }: TurnFacts): LooseEnd | null {
  const allSeen = executed <= tried.length;
  const left: Record<LooseEnd, () => boolean> = {
    unbacked: () => allSeen && tried.every((line) => READ_ONLY.test(line)),
    untried: () => allSeen && tried.every((line) => LOOKED.test(line)),
    leave: () => instinct && allSeen && !tried.some((line) => MADE.test(line) && !failed(line)),
    // The last calls are enough here: what an older one set to come back is looked up on its own (`wakesLater`).
    promise: () => !tried.some((line) => BROUGHT_BACK.test(line) && !failed(line)),
  };
  return said.find((kind) => left[kind]()) ?? null;
}
