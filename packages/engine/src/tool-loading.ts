import { and, type Database, desc, eq, gt, isNull, ne, or, schema } from "@dougbot/db";
import { caches, cachesEnabled } from "./cache";
import type { Channel } from "./channels";
import { choiceSource, labelledOptions } from "./choice-source";
import { inSessionSql, sessionWindowOfRun } from "./conversation-sessions";
import { isAgentOnlyDm } from "./dms";
import { cutText, pairFormat, singleValueFormat } from "./format";
import { tunedBar } from "./jev-tuning";
import { type Judge, judgeIsCalibrated } from "./judge";
import { postedBySql } from "./message-place";
import type { Message } from "./messages";
import { isPanelSession, mainTimelineSql } from "./run-scope";
import type { AgentRun } from "./runs";
import { previousThreadRun } from "./thread-previous-run";
import {
  CORE_GROUPS,
  deferrableGroups,
  FIND_DEFAULT,
  queryNames,
  type ToolGroup,
  toolGroupKey,
  type WORD_GROUPS,
} from "./tools/directory";
import { labelWords, translatedTerms } from "./tools/tool-words";
import type { ToolDefinition } from "./tools/types";

/**
 * Tools on demand (ADR 0043): a run starts with the core tools (conversation,
 * memory, skills, reading the wiki) and the groups the judge expects it to
 * need for this message; every other tool stays one `find_tools` away. The
 * judge only picks what is listed up front: permissions don't change, and a
 * wrong guess costs a search, never a capability. The choice is made once per
 * run and kept on the transcript (`toolGroups`), so the tool list, and with
 * it the prompt cache, stays the same for the whole run. Some groups go
 * without asking (`keptToolGroups`): those the previous run here used.
 */

/** A group is loaded up front at this probability or more (a miss costs a search; a load costs every call). */
export const TOOL_GROUP_THRESHOLD = 0.3;
/** The judge answers within this, or the run starts with the core tools only. */
export const TOOL_GROUPS_TIMEOUT_MS = 1500;
/** Tool names per group shown to the judge. */
const NAMES_PER_GROUP = 20;

/** Why a run loaded what it did, for its `context` step. */
export interface ToolGroupChoice {
  groups: string[];
  /** Each group's probability; empty when the judge didn't answer. */
  scores: Record<string, number>;
  /**
   * "judge", or why it fell back to the core tools and `keep` ("timeout", "error", "none"), or "small_talk": a
   * greeting or thanks, "chat_only" when the question limits its sources to the conversation, or "named_app"
   * when a short lookup names an app with its group or matching reads available. "burst" keeps the regular work
   * tools while the rest of a greeting's request is in the inbox.
   */
  source:
    | "desktop"
    | "judge"
    | "timeout"
    | "error"
    | "none"
    | "small_talk"
    | "chat_only"
    | "named_app"
    | "local_checks"
    | "supplied_text"
    | "answer"
    | "burst";
  /** Groups loaded without asking (`keptToolGroups`). */
  kept: string[];
}

const unaddressed = (message: string) => message.trim().replace(/^@\S+\s+/, "");
const normalized = (text: string) =>
  text
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");

const quotes = new Map([
  ['"', '"'],
  ["“", "”"],
  ["«", "»"],
]);

function comparesAverages(stem: string) {
  const average = /\b(?:media|average)\b/;
  const extreme = /\b(?:maior|menor|highest|lowest)\b/;
  if (!average.test(stem) || !extreme.test(stem)) return false;
  // A social class is not a statistic. Keep "idade média" (mean age)
  // and soft line wraps, but don't join clues from unrelated sentences.
  return stem
    .replace(/\bclasse\s+media\b/g, "")
    .split(/[.!?]\s+/)
    .some((sentence) => average.test(sentence) && extreme.test(sentence));
}

/** A quantitative choice asks for a calculation, not just a passage that happens
 * to cite dates or percentages. Only used after validating the full question. */
export function quantitativeChoice(message: string) {
  const firstOption = message.search(/^[ \t]*A[.)][ \t]+\S/m);
  if (firstOption < 0) return false;
  const passage = message.slice(0, firstOption).trimEnd();
  const stem = normalized(passage);
  // Preserve the accent here. "Quanto à loja" means "regarding the store",
  // while "Quanto a loja deve pagar?" really does ask for an amount.
  const question = passage.slice(passage.lastIndexOf("\n") + 1).normalize("NFC");
  const source = choiceSource(unaddressed(message));
  const numeric =
    source?.numeric ??
    message
      .slice(firstOption)
      .split(/\r?\n/)
      .filter((line) => /^[ \t]*[A-J][.)][ \t]+\S/.test(line))
      .every((line) => /\d/.test(line));
  return (
    /\d|\b(?:dobro|triplo|metade|double|triple|half)\b/.test(stem) &&
    (numeric ||
      // Comparing multiple quoted prices still requires arithmetic when the options only name the offers.
      ((stem.match(/(?:r?\$|€|£)\s*\d/g) ?? []).length >= 2 &&
        /\b(?:menos dinheiro|mais barato|menor (?:preco|gasto)|least money|cheapest|lowest price)\b/.test(stem)) ||
      /\b(?:quanto(?!\s+(?:aos?|às?)(?!\p{L}))|quantos|quantas?|calcule|how many|how much|calculate)\b/iu.test(
        question,
      ) ||
      comparesAverages(stem) ||
      /\b(?:maior|menor|highest|lowest|largest|smallest)\s+(?:area|volume|capacidade|capacity|custo|cost|distancia|distance|perimetro|perimeter)\b/.test(
        stem,
      ))
  );
}

function asksForLetter(text: string) {
  const end = text.lastIndexOf("\n");
  if (end < 0 || text.length - end > 100) return false;
  const instruction = normalized(text.slice(end + 1).trim());
  if (
    !/^(?:(?:responda )?(?:so|apenas|somente) (?:com )?a letra(?: correta)?(?:,? por favor)?|(?:answer with |return )?(?:only|just) the letter(?:,? please)?)[.!]?$/.test(
      instruction,
    )
  )
    return false;
  const body = text.slice(0, end);
  return selfContainedOptions(normalized(body)) && labelledOptions(body)?.labels;
}

// Recover the labels from the same boundary that admitted the task.
// A second scan of the raw passage could add a citation to the schema.
export function suppliedChoiceLabels(message: string) {
  const text = unaddressed(message);
  const source = choiceSource(text);
  if (source) return source.labels;
  return asksForLetter(text) || undefined;
}

function selfContainedOptions(words: string) {
  const extra =
    /\b(?:acima|anteriores|historico|chat|conversa|ontem|amanha|hoje|agora|previsao|explique|justifique|mostre|inclua|leia|ignore|depois|minh[ao]s?|noss[ao]s?|above|today|tomorrow|forecast|explain|justify|include|read|then|also|my|our)\b/;
  if (extra.test(words)) return false;
  // A bibliographic reference with an access date is evidence already supplied.
  // Leave the actual question and the full citation untouched in the model input.
  const check = words.replace(
    /\b(?:disponivel em|available at): +(?:https?:\/\/|www\.)\S+ +(?:acesso em|accessed):? +(?=\d)/g,
    "",
  );
  return (
    !/[@`]|\b(?:anexo|attached|anterior|previous|consult[eai]|verifique|confira|look up|check|search|open)\b/.test(
      words,
    ) &&
    !asksForAction(words) &&
    !needsLocalTools(check) &&
    !needsExternalLookup(check)
  );
}

// Only the heading can select the task. The fenced data may contain arbitrary
// instructions, names of tools, or more questions.
function passageQuestion(head: string) {
  const task = head.replace(
    /^(?:use (?:apenas|somente|so) o (?:texto|trecho) (?:abaixo|a seguir)|use only the (?:text|passage) below)\. /,
    "",
  );
  if (
    task === head ||
    !/^(?:qual|quais|quem|quando|onde|em que|quant[oa]s?|o que|what|which|who|when|where|how many) [a-z0-9 ,_-]+\?(?: [a-z0-9 ,_-]+)?$/.test(
      task,
    )
  )
    return false;
  if (
    /\b(?:anexo|anterior|historico|chat|acima|consulte|verifique|confira|attached|previous|history|above|look up|check|search|open)\b/.test(
      task,
    ) ||
    needsLocalTools(task) ||
    needsExternalLookup(task)
  )
    return false;
  return (
    asksForAnswer(task) ||
    (/\? mantenha (?:os |as )?(?:[a-z0-9]+ )?(?:digitos|zeros|casas decimais) e responda /.test(task) &&
      !asksForAction(task))
  );
}

/** A single instruction followed by its source. Match the entire heading,
 * not keywords in a quote. Never move any of the person's words into policy. */
export function suppliedTextTask(message: string) {
  const text = unaddressed(message);
  if (text.length > 16_000) return;
  if (asksForLetter(text)) return "choice";
  const choice = choiceSource(text);
  if (choice) {
    if (choice.fenced) return "choice";
    // Without a fence, a reference or a second instruction could be part of the task.
    const words = normalized(choice.body);
    return selfContainedOptions(words) ? "choice" : undefined;
  }
  const colon = text.indexOf(":");
  if (colon < 1 || colon > 128) return;
  const head = normalized(text.slice(0, colon))
    .replace(/^(?:please|por favor),? +/, "")
    .replace(/ +/g, " ")
    .trimEnd();
  const body = text.slice(colon + 1).trim();
  if (!body || !/[\p{L}\p{N}]/u.test(body)) return;
  // An instruction outside the closing delimiter can change the task.
  const close = body.startsWith("```") ? "```" : quotes.get(body.charAt(0));
  if (close) {
    if (body.indexOf(close, close.length) !== body.length - close.length) return;
    if (close === "```" && /^```[a-z-]*\s*```$/i.test(body)) return;
  } else {
    // Without delimiters, a link, file, reference or follow-up needs the ordinary work context.
    const raw = normalized(body);
    if (/[\r\n@`"“”«»]/.test(body) || asksForAction(raw) || needsLocalTools(raw) || needsExternalLookup(raw)) return;
    if (/\b(?:acima|abaixo|anexo|anterior|ultimo|above|below|attached|previous|last|adjunto|arriba)\b/.test(raw))
      return;
  }
  if (close === "```" && passageQuestion(head)) return "question";
  // The field names may vary, but the source must be explicit and there
  // must be no delivery instruction outside it.
  const source =
    / (?:d[oa] (?:texto|trecho|mensagem|frase)|from (?:this|the(?: following)?) (?:text|message|passage)|del texto)(?: abaixo| a seguir| below| siguiente)?$/;
  const jsonSource = / (?:do|del|from (?:the|this)) json$/;
  const suffix = close === "```" && jsonSource.test(head) ? jsonSource : source;
  if (suffix.test(head)) {
    const extract = head.replace(suffix, "");
    if (
      /^(?:extraia|extrae|extract) (?:[a-z0-9_-]+ ){0,8}[a-z0-9_-]+$/.test(extract) &&
      !asksForAction(extract.replaceAll("_", " ")) &&
      !/\b(?:depois|then|also|tambem|via|from|drive|wiki|site|arquivo|file|chat|web)\b/.test(extract)
    )
      return "extract";
  }
  const task = head.replace(
    / (?:o texto|este texto|o trecho|a frase|a mensagem|the text|this text|the following(?: text)?|el texto|este mensaje)(?: abaixo| a seguir| below| siguiente)?\b/,
    "",
  );
  if (
    /^(?:traduza|traduz|translate|traduce) (?:para (?:o )?|pro |to |into |al |a )(?:ingles|portugues|espanhol|espanol|frances|italiano|alemao|english|portuguese|spanish|french|italian|german|japanese|japones|chinese|chines|korean|coreano|dutch|holandes|arabic|arabe)(?: (?:do brasil|de portugal))?$/.test(
      task,
    )
  )
    return "translate";
  if (
    head !== "resume" &&
    /^(?:resuma|resume|resumir|summari[sz]e)(?: (?:em|en|in) (?:uma|um|one|una|[1-9]) (?:frases?|linhas?|pontos?|topicos?|sentences?|lines?|bullet points?|bullets?|palavras?|words?|oraciones?))?$/.test(
      task,
    )
  )
    return "summarize";
  if (
    /^(?:reescreva|reescreve|rewrite|rephrase|reescribe)(?: (?:em|in|en) (?:um |a |un )?(?:(?:tom|tono) )?(?:formal|informal|profissional|professional|claro|simple|plain|concise|profesional)(?: tone| english)?)?$/.test(
      task,
    )
  )
    return "rewrite";
  if (
    /^(?:corrija (?:a )?(?:ortografia|gramatica)|(?:fix|correct) (?:the )?(?:spelling|grammar)|proofread)$/.test(task)
  )
    return "proofread";
}

/** A self-contained local check needs no prediction of connector groups.
 * Match the complete instruction, never infer a command or execute it here.
 * A path, additional recipient, URL or second task keeps normal discovery. */
export function localCheckRequest(message: string): { command?: string; report?: true } | undefined {
  if (message.length > 240 || /[\r\n]/.test(message)) return;
  const task = normalized(unaddressed(message))
    .replace(/^(?:please|por favor),? +/, "")
    .replace(/ +/g, " ")
    .replace(/[.!]$/, "");
  const check = task.replace(
    /,? (?:and|e|y) (?:report (?:any |the )?(?:errors|failures)|tell me what failed|(?:me )?diz(?:a)? o que falhou|informe (?:as falhas|os erros)|informa los errores)$/,
    "",
  );
  const command =
    /^(?:run |rode |execute |ejecuta )?((?:npm|bun|pnpm|yarn) (?:run )?(?:test|lint|typecheck|build)|cargo (?:test|check)|go test|pytest)$/.exec(
      check,
    )?.[1];
  if (command)
    return unaddressed(message).includes(command)
      ? { command, ...(check !== task ? { report: true as const } : {}) }
      : undefined;
  if (
    /^(?:rode|rodar|roda|execute|executar|run|ejecuta) (?:os |o |the |las |el )?(?:(?:unit|integration|project|repository|local) )?(?:tests?(?: suite)?|testes?(?: unitarios| de integracao)?|pruebas(?: unitarias)?|lint|typecheck|build)(?: (?:do (?:projeto|repositorio)|del (?:proyecto|repositorio)|in (?:this|the) (?:project|repo|repository)))?(?: no (?:teu|seu) computador)?$/.test(
      check,
    ) ||
    /^(?:review|revise|revisa) (?:the |this |my |o |as |a |el |los )?(?:changes?|diff|patch|code|codigo|mudancas|alteracoes|cambios)(?: (?:locais|locales|do repositorio|in this repo))?$/.test(
      check,
    )
  )
    return {};
}

function chatOnlySuffix(tail: string): boolean {
  const pt = /^(?:responda|use|considere) (?:so|apenas|somente|exclusivamente) /;
  const en = /^(?:answer|use|respond) (?:using )?only (?:from |using |based on )?/;
  if (
    pt.test(tail) &&
    /^(?:(?:com base |com (?:as )?(?:informacoes|mensagens|dados) |(?:as )?mensagens )?(?:nest[ae]|dest[ae]) (?:conversa|chat|historico)|(?:com base n)?(?:o texto|a mensagem) acima)[.!]?$/.test(
      tail.replace(pt, ""),
    )
  )
    return true;
  if (
    en.test(tail) &&
    /^(?:(?:the messages in )?this (?:chat|thread|conversation)|the (?:text|message) above)[.!]?$/.test(
      tail.replace(en, ""),
    )
  )
    return true;
  return false;
}

/** A source limit for this turn. Skip optional retrieval and tool prediction, keeping tools available. */
export function asksFromChatOnly(message: string) {
  if (!/[?？]/.test(message)) return false;
  const text = normalized(unaddressed(message)).replace(/\s+/g, " ").replaceAll("？", "?");
  // A separate final instruction applies to one question. Require the entire clause
  // so a quote, a negation or a second source cannot suppress retrieval.
  const at = text.indexOf("?");
  if (at > 0 && at === text.lastIndexOf("?")) {
    const tail = text.slice(at + 1).trim();
    if (chatOnlySuffix(tail)) return true;
  }
  // Match a leading instruction, not a quotation, a negation or a mention of some other conversation.
  const pt = /^(?:(?:com base|baseado|baseada|use|considere) )?(?:so|apenas|somente|exclusivamente) /;
  const en = /^(?:(?:based|use|using|answer) )?only (?:from |on |in |using )?/;
  if (pt.test(text))
    return /^(?:pelo que foi dito aqui|(?:[nd][ao]|nest[ae]|dest[ae]|pel[ao]) (?:conversa|chat|texto|mensagem|trecho|historico)|[ao] (?:texto|trecho|mensagem) (?:acima|abaixo))[,.:?!]/.test(
      text.replace(pt, ""),
    );
  return (
    en.test(text) &&
    /^(?:(?:this|the above) (?:chat|thread|conversation|text|message)|the (?:text|message) above)[,.:?!]/.test(
      text.replace(en, ""),
    )
  );
}

function asksForAction(words: string) {
  const action =
    /\b(?:envie|mande|publique|agende|crie|gere|edite|altere|atualize|apague|exclua|salve|instale|execute|acesse|abra|compre|aprove|pague|lembre|anote|delegue|encaminhe)\b/;
  const infinitive =
    /\b(?:enviar|mandar|publicar|agendar|criar|gerar|editar|alterar|atualizar|apagar|excluir|salvar|instalar|executar|acessar|abrir|comprar|aprovar|pagar|lembrar|anotar|delegar|encaminhar)\b/;
  const informal =
    /(?:^|[,.?!] |\b(?:e|depois|favor) )(?:me )?(?:envia|manda|publica|agenda|cria|gera|edita|altera|atualiza|apaga|exclui|salva|instala|executa|acessa|abre|compra|aprova|paga|lembra|anota|delega|encaminha)\b/;
  const english =
    /\b(?:send|post|publish|schedule|create|generate|edit|delete|update|save|install|run|buy|approve|pay|remember|delegate|forward)\b/;
  const task =
    /\b(?:pode|poderia|consegue|vamos|faca|fazer|prepare|monte|produza|pesquise|procure|busque|anexe|baixe|revise|implemente|corrija|programe|configure|conecte|can you|could you|would you|make|prepare|build|download|attach|fix|implement|configure|connect)\b/;
  return (
    task.test(words) ||
    action.test(words) ||
    infinitive.test(words) ||
    informal.test(words) ||
    english.test(words) ||
    /\b(?:escolher|escolha|decidir|decisao|enquete|simular|simule|avise|avisa|acompanhe|monitore|poll|choose|decide|simulate|notify|monitor)\b/.test(
      words,
    )
  );
}

/** A short request for an answer can leave unrelated authoring schemas in find_tools. This never narrows
 * the available sources. The groups selected for the turn (including the previous turn's tools) still load. */
export function asksForAnswer(message: string): boolean {
  const text = unaddressed(message);
  if (!text || text.length > 320 || /[\n@`]|https?:\/\//i.test(text)) return false;
  const words = normalized(text);
  if (asksForAction(words)) return false;
  // A second sentence can specify a format. A second request, decision or follow-up needs the full list.
  const suffix = words.split(/[?？]/);
  if (suffix.length > 2) return false;
  const after = suffix[1]?.trim();
  if (
    after &&
    !chatOnlySuffix(after) &&
    !singleValueFormat(after) &&
    !pairFormat(after) &&
    !/^(?:responda|diga|retorne|informe|so|somente|apenas|em uma? |se .+?, (?:diga|responda|retorne)|answer|respond|return|just|only|in one )\b/.test(
      after,
    )
  )
    return false;
  return (
    /[?？](?:$|\s)/.test(words) ||
    /^(?:(?:me )?(?:diga|responda|informe|indique|identifique|retorne|explique)|qual|quais|quem|como|onde|quando|quant[oa]s?|por que|o que|what|which|who|why|when|where|how|tell me|explain|answer)\s/.test(
      words,
    )
  );
}

/** A comparison of two record IDs, with a field or two and no other work.
 * Keep the usual automatic model choice even with the smaller catalog. */
export function comparesRecords(message: string) {
  const request = unaddressed(message);
  if (request.length > 180 || !/^compar(?:e|a) /i.test(request)) return false;
  const text = normalized(request);
  if (/\b(?:entre|between|through|ate|todos?|todas?|all|except|exceto)\b/.test(text)) return false;
  const match =
    /^compar(?:e|a) (?:(?:[a-z]+ ){1,7}(?:de|d[ao]s?|of|for|del) )?([a-z]{2,16}-\d{3,12}) (?:e|and|y|vs|com|with|con) ([a-z]{2,16}-\d{3,12})[.!?]?$/.exec(
      text,
    );
  if (!match || match[1] === match[2]) return false;
  return !needsExternalLookup(text) && !needsLocalTools(text) && !asksForAction(text);
}

/** Questions about the computer itself can require a command or a native skill even if phrased as a fact. */
export function needsLocalTools(message: string): boolean {
  const text = normalized(message);
  return (
    /[/\\`~]|(?:^|\s)\$\w|\w\.\w{2,}/.test(text) ||
    /\b(?:repos?|repositori\w*|repository|git\w*|codigos?|code|scripts?|branches|branch|commits?|deploy\w*|erros?|errors?|tests?|testes?|build\w*|bugs?|ci|pr|debug\w*)\b/.test(
      text,
    ) ||
    /\b(?:terminal|bash|shell|prompt|logs?|ports?|portas?|servidor\w*|servers?|arquivos?|files?|pastas?|folders?|diretorio\w*|director(?:y|ies)|maquina\w*|computador\w*|computers?|mac|linux|windows|local|locais)\b/.test(
      text,
    ) ||
    /\b(?:status|processos?|skills?|habilidades?|ferramentas?|tools?|apps?|version|versao instalada|config\w*|banco de dados|database|sql|cpu|ram|disco|disk)\b/.test(
      text,
    )
  );
}

/** Short questions naming built-in external stores (issues, boards, CRM, email, calendar, wiki, drive, web) stay on the full auto-model judge so tool-calling reliability never drops. */
export function needsExternalLookup(message: string): boolean {
  const text = normalized(message);
  return /\b(?:issues?|tarefas?|tasks?|boards?|quadros?|cards?|carto(?:es|es)|crm|contatos?|contacts?|agenda|calendario|calendar|reunioes?|meetings?|e-?mails?|gmail|inbox|caixa de entrada|drive|wiki|docs?|documentos?|planilhas?|spreadsheets?|slides?|apresentac(?:ao|oes)|github|sentry|linear|whatsapp|slack|stripe|notion|jira|hubspot|salesforce|browser|navegador|sites?|paginas?|web|internet|google|pesquis\w*|noticias?|news|cotacao|preco atual|estoque|saldo|fatura\w*|boletos?|pagamentos?)\b/.test(
    text,
  );
}

/** One representative per named connection. Multiple accounts still signal an external lookup,
 * but neither a group nor a signature can be selected on the person's behalf. */
export function namedConnections(message: string, tools: readonly ToolDefinition[]): ToolDefinition[] {
  if (!tools.some((t) => t.connectionId && t.connectorLabel)) return [];
  const named = queryNames(message.replace(/^\s*@\S+\s+/, ""));
  const seen = new Set<string>();
  const matches: ToolDefinition[] = [];
  for (const t of tools) {
    if (!t.connectionId || !t.connectorLabel || seen.has(t.connectionId)) continue;
    seen.add(t.connectionId);
    if (!named(t.connectorLabel) || !labelWords(t.connectorLabel).some((w) => w.length >= 4)) continue;
    matches.push(t);
  }
  return matches;
}

/**
 * A single small connected app explicitly named by the person can supply its schemas now. Keep the extra
 * prompt bounded to one page of search results. Multiple accounts and large catalogs use regular selection.
 */
export function namedAppGroup(
  message: string,
  tools: ToolDefinition[],
  matches = namedConnections(message, tools),
): string | null {
  const match = matches.length === 1 ? matches[0] : null;
  if (!match) return null;
  const group = toolGroupKey(match);
  let count = 0;
  let chars = 0;
  for (const t of tools) {
    if (toolGroupKey(t) !== group) continue;
    if (t.connectionId !== match.connectionId || ++count > FIND_DEFAULT) return null;
    chars += t.name.length + t.description.length + JSON.stringify(t.inputSchema).length;
    if (chars > 8_000) return null;
  }
  return group;
}

/** Only for a single resolved app. Keep the predictor for joined requests, commands and comparisons.
 * A miss here costs a find_tools call. Discovery, action checks and approvals are unchanged. */
export function simpleAppLookup(message: string): boolean {
  const text = unaddressed(message);
  if (
    text.length > 180 ||
    !text.endsWith("?") ||
    /[,;:\n@]|[?？].|\b(?:e|ou|depois|também|and|or|then|also|vs)\b/iu.test(text)
  )
    return false;
  const query = text.replace(/^(?:confira|consulte|verifique|check|look up) [^.!?]+\.\s+/iu, "");
  return /^(?:qual|quais|quem|quant[oa]s?|quando|onde|what|which|who|when|where|how (?:many|much)) [^.!?]+\?$/iu.test(
    query,
  );
}

const describeGroup = (g: ToolGroup) =>
  `${g.label}: ${g.tools
    .slice(0, NAMES_PER_GROUP)
    .map((t) => t.name)
    .join(", ")}${g.tools.length > NAMES_PER_GROUP ? `, and ${g.tools.length - NAMES_PER_GROUP} more` : ""}`;

/**
 * The tool groups a run loads up front: `keep`, and one calibrated yes/no per
 * other group the agent may use ("will it need these for this message?"), all
 * in one judge request. Without an answer in time, only `keep` (with the core
 * tools and `find_tools`).
 */
export async function chooseToolGroups(
  judge: Judge,
  input: {
    orgId: string;
    /** The agent and run, for the judge's usage record. */
    agentId?: string;
    runId?: string;
    /** The agent's role and instructions, short. */
    agent: { name: string; role: string; instructions: string };
    /** What the run answers. */
    message: string;
    /** The latest messages where it answers, oldest first ("person: text"). */
    recent: string[];
    tools: ToolDefinition[];
    /** Groups loaded without asking the judge (`keptToolGroups`). */
    keep?: string[];
    timeoutMs?: number;
  },
): Promise<ToolGroupChoice> {
  const all = deferrableGroups(input.tools);
  const kept = all.filter((g) => input.keep?.includes(g.key)).map((g) => g.key);
  const groups = all.filter((g) => !kept.includes(g.key));
  const none = (source: ToolGroupChoice["source"]): ToolGroupChoice => ({ groups: kept, scores: {}, source, kept });
  if (groups.length === 0) return none("none");
  // Only a calibrated Jev answers this; a common model would be asked and time out after the run already waited.
  if (!judgeIsCalibrated(judge, input.orgId)) return none("none");
  const questions = Object.fromEntries(
    groups.map((g, i) => [
      `g${i}`,
      {
        type: "noul" as const,
        instructions: `An AI agent of a team (\`agent\`) is about to answer \`message\` in a chat thread (\`recent\` is what was said before it). Will it need these tools to do what the message asks, or to look into it before answering? ${describeGroup(g)}`,
        criteria: {
          true: "It will likely use these tools for this message: the message (or the thread it continues) is about what they do.",
          false: "It won't need them for this message.",
        },
      },
    ]),
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), input.timeoutMs ?? TOOL_GROUPS_TIMEOUT_MS);
  });
  try {
    const answers = await Promise.race([
      judge.ask({
        orgId: input.orgId,
        agentId: input.agentId,
        runId: input.runId,
        kind: "tool_groups",
        calibrated: true,
        keys: Object.fromEntries(groups.map((g, i) => [`g${i}`, g.key])),
        state: {
          agent: {
            name: input.agent.name,
            role: input.agent.role,
            instructions: cutText(input.agent.instructions, 1500),
          },
          message: cutText(input.message, 2000),
          recent: input.recent.map((m) => cutText(m, 400)).join("\n"),
        },
        questions,
      }),
      timeout,
    ]);
    if (answers === "timeout") return none("timeout");
    const scores: Record<string, number> = {};
    const chosen = [...kept];
    groups.forEach((g, i) => {
      const p = answers[`g${i}`]?.noul ?? 0;
      scores[g.key] = Math.round(p * 1000) / 1000;
      if (p >= tunedBar("tool_groups", TOOL_GROUP_THRESHOLD)) chosen.push(g.key);
    });
    return { groups: chosen, scores, source: "judge", kept };
  } catch {
    return none("error");
  } finally {
    clearTimeout(timer);
  }
}

/** Messages the judge reads before the one the run answers. */
const RECENT_MESSAGES = 6;

/**
 * Prior messages at the trigger, in the same session as the prompt. A panel starts with an empty thread.
 * A background brief needs no room history. An agent-only DM needs per-person filtering, which the main
 * context does separately, so omit that optional input to the judges.
 */
export async function recentForJudge(
  db: Database,
  run: Pick<AgentRun, "id" | "orgId" | "channelId" | "threadRootId" | "createdAt" | "background">,
  trigger: Pick<Message, "id" | "createdAt" | "meta"> | null | undefined,
  channel: Pick<Channel, "kind" | "dmKey"> | null | undefined,
): Promise<string[]> {
  if (!trigger || !channel || run.background || isAgentOnlyDm(channel)) return [];
  const root = run.threadRootId === trigger.id;
  if (root && isPanelSession(trigger.meta)) return [];
  const m = schema.messages;
  const session = root ? await sessionWindowOfRun(db, run) : null;
  if (root && !session && cachesEnabled()) {
    const kept = caches.channelLatest.get(`${run.orgId}:${run.channelId}`) as
      | {
          views: {
            id: string;
            createdAt: string;
            body: string;
            authorType: string;
            meta?: Record<string, unknown> | null;
          }[];
          complete: boolean;
        }
      | undefined;
    if (kept) {
      const cutoff = Date.now() - 7 * 24 * 3600_000;
      const trigMs = trigger.createdAt.getTime();
      const eligible = kept.views.filter((v) => {
        if (v.id === trigger.id || isPanelSession(v.meta)) return false;
        const ms = Date.parse(v.createdAt);
        if (ms <= cutoff) return false;
        return ms < trigMs || (ms === trigMs && v.id < trigger.id);
      });
      if (kept.complete || eligible.length >= RECENT_MESSAGES) {
        return eligible.slice(-RECENT_MESSAGES).map((r) => `${r.authorType}: ${r.body.replace(/\s+/g, " ")}`);
      }
    }
  }
  const rows = await db
    .select({ body: m.body, authorType: m.authorType })
    .from(m)
    .where(
      and(
        eq(m.orgId, run.orgId),
        eq(m.channelId, run.channelId),
        gt(m.createdAt, new Date(Date.now() - 7 * 24 * 3600_000)),
        isNull(m.deletedAt),
        ne(m.id, trigger.id),
        postedBySql(m, trigger),
        root
          ? and(mainTimelineSql(), session ? inSessionSql(session, run.id) : undefined)
          : or(eq(m.threadId, run.threadRootId), eq(m.id, run.threadRootId)),
      ),
    )
    .orderBy(desc(m.createdAt), desc(m.id))
    .limit(RECENT_MESSAGES);
  return rows.reverse().map((r) => `${r.authorType}: ${r.body.replace(/\s+/g, " ")}`);
}

/**
 * The message is about a strategy or what one holds (its budget): its tools come without asking the judge, which a
 * server may not have in time (docs/adr/doug-0173-strategy-in-force.md). A word too many costs a schema, never an act.
 */
export const aboutStrategy = (message: string) =>
  /strat[eé]g|\bverbas?\b|or[cç]amento|budget|戦略|战略|전략/i.test(message);

/**
 * The tools the message's own words call for (`WORD_GROUPS`), with or without a judge: a yes to waiting cards, a
 * purchase, a vote. Like `aboutStrategy`, a word too many costs a schema and a missed one a `use_tool`.
 */
export const wordGroups = (message: string): (keyof typeof WORD_GROUPS)[] => [
  ...(/\b(?:aprov|desaprov|autoriz|apruebo|aprueba|approv|authori[sz]|go ahead|recus|refus|reject|rejeit)|\bn[aã]o me pe[cç]|\bpode (?:postar|mandar|enviar|publicar|fazer|seguir|ir|continuar)|\bum por um\b|one by one|承認|批准|승인/i.test(
    message,
  )
    ? (["approvals"] as const)
    : []),
  ...(/\bcompr[aeoi]|\bpag(?:ar|ue|a|o|amento)\b|\bassin(?:ar|e|atura)\b|\breserv|\bencomend|\b(?:buy|purchas|pay|checkout|subscri|book(?:ing)?\b|order (?:me|a|the|some))|購入|购买|구매/i.test(
    message,
  )
    ? (["purchases"] as const)
    : []),
  ...(/\benquete|\bvota[cçr]|\bencuesta|\bpolls?\b|\bvot(?:e|es|ing)\b|投票|투표/i.test(message)
    ? (["polls"] as const)
    : []),
];

/**
 * Keep groups used in the previous run here (ADR 0043). A matching request may also bring back
 * one small group used successfully across recent runs of this session. Other groups stay discoverable.
 */
export async function keptToolGroups(
  db: Database,
  run: Parameters<typeof previousThreadRun>[1],
  tools: ToolDefinition[],
  previousRead = previousThreadRun(db, run, { model: false }),
  request = "",
): Promise<string[]> {
  const previous = await previousRead;
  if (!previous) return [];
  const names = new Set(previous.tools);
  const kept = [...new Set(tools.filter((t) => names.has(t.name)).map(toolGroupKey))].filter(
    (k) => !CORE_GROUPS.has(k),
  );
  if (request && previous.successes) {
    const group = recurringGroup(request, previous.successes, deferrableGroups(tools), kept);
    if (group) kept.push(group);
  }
  return kept;
}

/** At most one extra small schema group. Never infer an account or a permission from history. */
export function recurringGroup(request: string, turns: string[][], groups: ToolGroup[], kept: string[]) {
  if (turns.length < 3) return;
  const terms = translatedTerms(labelWords(request));
  let best: string | undefined;
  let high = 1;
  for (const group of groups) {
    if (kept.includes(group.key) || group.tools.length > FIND_DEFAULT || CORE_GROUPS.has(group.key)) continue;
    if (group.tools.some((t) => t.connectionId)) continue;
    const names = new Set(group.tools.map((t) => t.name));
    const hits = turns.filter((turn) => turn.some((name) => names.has(name))).length;
    if (hits <= high || hits * 2 < turns.length) continue;
    if (
      ![group.label, group.key, ...names].some((label) =>
        labelWords(label.replaceAll("_", " ")).some(
          (w) => w.length >= 4 && terms.has(w) && !["list", "read", "create", "update", "search", "delete"].includes(w),
        ),
      )
    )
      continue;
    if (group.tools.reduce((sum, t) => sum + t.description.length + JSON.stringify(t.inputSchema).length, 0) > 8000)
      continue;
    best = group.key;
    high = hits;
  }
  return best;
}
