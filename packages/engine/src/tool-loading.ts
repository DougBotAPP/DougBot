import { outboundUrlProblem, urlsIn } from "@dougbot/adapters";
import { and, type Database, desc, eq, gt, isNull, ne, or, schema } from "@dougbot/db";
import type { Channel } from "./channels";
import { inSessionSql, sessionWindowOfRun } from "./conversation-sessions";
import { isAgentOnlyDm } from "./dms";
import { cutText } from "./format";
import { tunedBar } from "./jev-tuning";
import type { Judge } from "./judge";
import { extractMeetingUrls } from "./meetings";
import { postedBySql } from "./message-place";
import type { Message } from "./messages";
import { isPublicHostName } from "./net-guard";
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
} from "./tools/directory";
import { labelWords } from "./tools/tool-words";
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
   * when a short lookup names an app whose entire group is already loaded. A direct reading of supplied
   * pages with the built-in reader already in hand is "web_lookup".
   */
  source: "desktop" | "judge" | "timeout" | "error" | "none" | "small_talk" | "chat_only" | "named_app" | "web_lookup";
  /** Groups loaded without asking (`keptToolGroups`). */
  kept: string[];
}

const unaddressed = (message: string) => message.trim().replace(/^@\S+\s+/, "");
const normalized = (text: string) =>
  text
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");

/** A source limit for this turn. Skip optional retrieval and tool prediction, keeping tools available. */
export function asksFromChatOnly(message: string) {
  if (!message.includes("?")) return false;
  const text = normalized(unaddressed(message)).replace(/\s+/g, " ");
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

function asksForWork(words: string) {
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
    task.test(words) || action.test(words) || infinitive.test(words) || informal.test(words) || english.test(words)
  );
}

/** Reading supplied public pages can start with the reader already in hand. Leave mixed work,
 * connected sources and requests without the built-in reader to the normal selection. */
export function directPageLookup(message: string, tools: readonly ToolDefinition[]) {
  if (message.length > 1600 || !/https?:\/\//i.test(message)) return false;
  const text = unaddressed(message);
  // Only ignore a greeting and a courtesy phrase at the start. Check the entire request below.
  const instruction = text
    .replace(/^(?:oi|ol[áa]|bom dia|boa (?:tarde|noite)|hi|hello|good (?:morning|afternoon|evening))[,!.]?\s+/i, "")
    .replace(/^(?:(?:por favor|please),?|preciso do seguinte[.:])\s+/i, "");
  if (!/^(?:(?:leia|consulte|read|check)\s+|use\s+(?:o\s+)?web_fetch\b)/i.test(instruction)) return false;
  if (!urlsIn(text).length || !tools.some((t) => t.name === "web_fetch" && !t.connectionId && !t.scope)) return false;
  // An invitation, possibly with a passcode, isn't a public document to fetch.
  if (extractMeetingUrls(text).length) return false;
  const words = normalized(text.replace(/https?:\/\/[^\s<>"'`]+/gi, " "))
    .replace(/\s+/g, " ")
    .replaceAll("’", "'");
  if (
    /\b(?:nao|sem|do not|don't|without|never) (?:use|usar|ler|leia|consultar|consulte|abrir|abra|acessar|acesse|fetch|read|reading|using|access|open|web_fetch)\b/.test(
      words,
    )
  )
    return false;
  // A capacity question ("quantos bytes pode ter") is not an instruction. Keep the noun
  // and every other verb for the checks below. RFC 5321's local-part is an address field.
  const request = words
    .replace(/\b(quant[oa]s \p{L}+ (?:no m(?:ax|in)imo )?)pode (?=ter\b)/gu, "$1")
    .replace(/\b(?:nao |do not |don't )(\w+)\b/g, (whole, verb) => (asksForWork(verb) ? "" : whole));
  // A file named in a document's example can be the subject of the question.
  // Keep the name, paths, local qualifiers and any other work in the checks.
  const sources = words
    .replace(/\b(?:configuravel|configuraveis|configurable|local-part)\b/g, " ")
    .replace(
      /\b(no exemplo(?: de [\p{L} -]{1,60})? para o |in the example(?: of [\p{L} -]{1,60})? for the )(?:arquivo|file) (?=[\p{L}\d_-]+, (?:quais|qual|quant[oa]s|what|how|which)\b)/gu,
      "$1",
    );
  return (
    /[?？](?:$|\s)/.test(words) &&
    !mentionsLocalTools(sources) &&
    !/[@`$]|\b(?:chat|conversa|wiki|issues?|tarefas?|portal|gestao|cards?|quadros? (?:de projetos|do cliente|de tarefas)|boards?|cronograma|email|mail|calendario|calendar|agenda|drive|monitor|monitore|avise|notify|login|sign in|reuniao|reunioes|meetings?|calls?|chamadas?|transcri(?:cao|coes)|transcripts?|marcas?|brands?|planilhas?|spreadsheets?|slides?|artefatos?|artifacts?)\b/.test(
      words,
    ) &&
    !asksForWork(request)
  );
}

/** Only after directPageLookup. A standalone command followed by a question. Never infer a
 * target from the question or use urlsIn's normalized spelling as the actual address. */
export function requestedPages(message: string): string[] | null {
  if (message.length > 1600) return null;
  const [command, rest, more] = message.split(/\r?\n/, 3);
  if (!command || !rest || more !== undefined) return null;
  const pt = "Use web_fetch para ler ";
  const en = "Use web_fetch to read ";
  const prefix = command.startsWith(pt) ? pt : command.startsWith(en) ? en : null;
  if (!prefix) return null;
  const words = normalized(rest);
  if (
    !/^(?:qual|quais|quant[oa]s?|como|what|which|how)\b[^?]+\?/.test(words) ||
    /[/\\<>$@`]|[\p{Cf}\p{Cc}]|\b(?:se|quando|caso|desde|antes|depois|exceto|salvo|mas|nao|nunca|nem|espere|pare|aguarde|cancele|ignore|exemplo|corrigindo|esqueca|melhor|apenas se|condicao|futuro|aguardando|if|unless|when|before|after|except|but|not|never|don|stop|wait|cancel|example|instead|provided|actually|later|web_fetch)\b/u.test(
      words,
    )
  )
    return null;
  const urls = command.slice(prefix.length).split(prefix === pt ? " e " : " and ");
  if (urls.length > 2 || new Set(urlsIn(command)).size !== urls.length) return null;
  for (const raw of urls) {
    if (!/^https:\/\/[a-z0-9.-]+\/[a-zA-Z0-9._/-]*[a-zA-Z0-9]$/.test(raw)) return null;
    const url = URL.parse(raw);
    if (!url || url.href !== raw || !isPublicHostName(url.hostname) || outboundUrlProblem(raw, { privateText: [] }))
      return null;
    if (/\b(?:login|join|invite|reuniao|meet|reset|approve|unsubscribe|confirm|delete|token|password)\b/i.test(raw))
      return null;
  }
  return urls;
}

/** A short request for an answer can leave unrelated authoring schemas in find_tools. This never narrows
 * the available sources. The groups selected for the turn (including the previous turn's tools) still load. */
export function asksForAnswer(message: string): boolean {
  const text = unaddressed(message);
  if (!text || text.length > 320 || /[\n@`]|https?:\/\//i.test(text)) return false;
  const words = normalized(text);
  if (asksForWork(words)) return false;
  // A second sentence can specify a format. A second request, decision or follow-up needs the full list.
  const suffix = words.split(/[?？]/);
  if (suffix.length > 2) return false;
  const after = suffix[1]?.trim();
  if (
    after &&
    !/^(?:responda|diga|retorne|informe|so|somente|apenas|em uma? |se .+?, (?:diga|responda|retorne)|answer|respond|return|just|only|in one )\b/.test(
      after,
    )
  )
    return false;
  if (
    /\b(?:escolher|escolha|decidir|decisao|enquete|simular|simule|avise|avisa|acompanhe|monitore|poll|choose|decide|simulate|notify|monitor)\b/.test(
      words,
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

/** Questions about the computer itself can require a command or a native skill even if phrased as a fact. */
export const needsLocalTools = (message: string) => mentionsLocalTools(normalized(message));

function mentionsLocalTools(text: string) {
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

/**
 * A single small connected app explicitly named by the person can supply its schemas now. Keep the extra
 * prompt bounded to one page of search results. Multiple accounts and large catalogs use regular selection.
 */
export function namedAppGroup(message: string, tools: ToolDefinition[]): string | null {
  if (!tools.some((t) => t.connectionId && t.connectorLabel)) return null;
  const named = queryNames(message.replace(/^\s*@\S+\s+/, ""));
  const seen = new Set<string>();
  let match: ToolDefinition | undefined;
  for (const t of tools) {
    if (!t.connectionId || !t.connectorLabel || seen.has(t.connectionId)) continue;
    seen.add(t.connectionId);
    if (!named(t.connectorLabel) || !labelWords(t.connectorLabel).some((w) => w.length >= 4)) continue;
    if (match) return null;
    match = t;
  }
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
 * The groups a run keeps without asking the judge (ADR 0043, token-trim B1): those of the tools the agent's previous
 * run in this conversation called (the thread; in a channel's or DM's main timeline, its previous run there). Only
 * what that one run used, so a group comes along for the next message and drops once a run goes without it: a
 * greeting after computer work no longer carries the computer's tools. A miss costs one `find_tools` search.
 */
export async function keptToolGroups(
  db: Database,
  run: Parameters<typeof previousThreadRun>[1],
  tools: ToolDefinition[],
  previousRead = previousThreadRun(db, run, { model: false }),
): Promise<string[]> {
  const previous = await previousRead;
  if (!previous) return [];
  const names = new Set(previous.tools);
  return [...new Set(tools.filter((t) => names.has(t.name)).map(toolGroupKey))].filter((k) => !CORE_GROUPS.has(k));
}
