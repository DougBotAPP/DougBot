import { withoutRelayLine } from "@dougbot/ui/agent-talk";
import { addToGroup, groupBy } from "@dougbot/ui/groups";
import type { TFunction } from "i18next";
import type { MessageConsultation, RunConsultation } from "../api/types";
import type { agentGrammar } from "./grammar";
import { chronological, microsAt } from "./message-order";
import { noticeOf } from "./notices";
import { reachHandoffs } from "./reach";

/**
 * The questions an agent asked other agents in one turn, and the work it handed them, drawn as one slim row right
 * before the reply of that turn: the two faces with ⇄ between them and how long it took, several consulted agents
 * folded into the same row (ADR 0034, ADR 0095). What they said opens only on a click. The answers also arrive as
 * `consult_reply` notices; the ones a reply close by already stands for fold away (`consultNoticeFolds`), and the
 * working line leaves out what such a row already says (`consultsForLine`).
 */

/**
 * Where one question is. `waiting`: the consulted agent waits on a person; `offline`: for its computer or its AI
 * provider to come back (still out, paused, on no one); `handedOn`: its part done, it waits on agents it handed
 * some to; `queued`: its run waits for a worker.
 */
export type ConsultLineState =
  | "working"
  | "waiting"
  | "offline"
  | "handedOn"
  | "queued"
  | "answered"
  | "failed"
  | "expired";

/** Reloads the list this often while a question is out (a consulted agent that stops waiting sends no event). */
export const CONSULT_GROUP_POLL_MS = 10_000;

/** An opened question reloads this often while it's out: its agents' DM sends the page no events. */
export const CONSULT_CONVERSATION_POLL_MS = 4_000;

export function consultLineState(
  c: Pick<RunConsultation, "status" | "answer" | "expiresAt" | "waiting">,
  now: number,
): ConsultLineState {
  if (c.status === "answered") return c.answer?.trim() ? "answered" : "failed";
  if (c.status === "failed") return "failed";
  if (c.status === "expired") return "expired";
  // Past its deadline the worker closes it within a minute: show it as it will be.
  if (Date.parse(c.expiresAt) < now) return "expired";
  if (c.waiting === "computer" || c.waiting === "outage") return "offline";
  if (c.waiting === "agents") return "handedOn";
  if (c.waiting === "queued") return "queued";
  return c.waiting ? "waiting" : "working";
}

const isNote = (c: Pick<RunConsultation, "kind">) => c.kind === "note";

/** A question's words by its state, in the panel and on the phone's screen ("A Iris espera uma aprovação"). */
export function consultLineKey(state: ConsultLineState, c: Pick<RunConsultation, "waiting" | "kind">) {
  switch (state) {
    case "working":
      return "chat.consultGroup.working" as const;
    case "waiting":
      return c.waiting === "approval"
        ? ("chat.consultGroup.waitingApproval" as const)
        : ("chat.consultGroup.waitingInput" as const);
    case "offline":
      return c.waiting === "outage"
        ? ("chat.consultGroup.waitingProvider" as const)
        : ("chat.consultGroup.waitingComputer" as const);
    case "handedOn":
      return "chat.consultGroup.waitingAgents" as const;
    case "queued":
      return "chat.consultGroup.queued" as const;
    case "answered":
      return "chat.consultation.answered" as const;
    case "expired":
      return "chat.consultation.expired" as const;
    default:
      return isNote(c) ? ("chat.consultation.failedNote" as const) : ("chat.consultation.failed" as const);
  }
}

export const consultLineLabel = (
  t: TFunction,
  state: ConsultLineState,
  c: Pick<RunConsultation, "waiting" | "kind">,
  to: ReturnType<typeof agentGrammar>,
) => t(consultLineKey(state, c), { name: to.name, context: to.context });

/** Over the asking agent's words: what it asked, or what it handed off ("Theo escreveu"). */
export const consultAskedKey = (c: Pick<RunConsultation, "kind">) =>
  isNote(c) ? ("chat.consultation.wrote" as const) : ("chat.consultation.asked" as const);

/** Where the opened conversation came from, in a channel or a DM. */
export const consultOriginKey = (c: Pick<RunConsultation, "kind">, inChannel: boolean) =>
  isNote(c)
    ? inChannel
      ? ("chat.consultPanel.originNote" as const)
      : ("chat.consultPanel.originNoteDm" as const)
    : inChannel
      ? ("chat.consultPanel.origin" as const)
      : ("chat.consultPanel.originDm" as const);

/**
 * Questions and hand-offs between the same two agents, either way, this close are one exchange: one asked before the
 * last one ended, or within this after it. An exchange draws one row and opens one conversation.
 */
export const EXCHANGE_GAP_MS = 5 * 60_000;

type Exchangeable = Pick<
  RunConsultation,
  "id" | "runId" | "agentId" | "consultedAgentId" | "status" | "createdAt" | "answeredAt" | "parentConsultationId"
>;

/** Each question's exchange, by question id: the exchange's first question. */
function exchangeRoots(list: readonly Exchangeable[]): Map<string, Exchangeable> {
  const out = new Map<string, Exchangeable>();
  const current = new Map<string, { root: Exchangeable; end: number }>();
  for (const c of [...list].sort(chronological)) {
    const pair = JSON.stringify([c.agentId, c.consultedAgentId].sort());
    const at = microsAt(c.createdAt);
    const end = c.answeredAt ? microsAt(c.answeredAt) : c.status === "open" ? Number.POSITIVE_INFINITY : at;
    const open = current.get(pair);
    if (open && at <= open.end + EXCHANGE_GAP_MS * 1000) {
      open.end = Math.max(open.end, end);
      out.set(c.id, open.root);
    } else {
      current.set(pair, { root: c, end });
      out.set(c.id, c);
    }
  }
  return out;
}

/**
 * The conversation's questions as their rows draw them: each under the run of its exchange's first question, so the
 * reply of that run shows one row for the whole exchange (its time from the first ask to the last answer) and the
 * other runs' replies show none. Nested sub-delegations (`parentConsultationId`) keep their parent link and are not
 * promoted to top-level exchange roots.
 */
export function asExchanges<T extends Exchangeable>(list: readonly T[]): T[] {
  const top = list.filter((c) => !c.parentConsultationId);
  const roots = exchangeRoots(top);
  return top.map((c) => {
    const runId = roots.get(c.id)?.runId ?? c.runId;
    return runId === c.runId ? c : { ...c, runId };
  });
}

/** The questions of `id`'s exchange, oldest first: the conversation its row opens. */
export function exchangeIds(list: readonly Exchangeable[], id: string): string[] {
  const selected = list.find((c) => c.id === id);
  if (!selected) return [id];
  // A nested exchange belongs to its own branch, even for the same two agents.
  const roots = exchangeRoots(
    list.filter((c) => (c.parentConsultationId ?? null) === (selected.parentConsultationId ?? null)),
  );
  const root = roots.get(id);
  if (!root) return [id];
  return list
    .filter((c) => roots.get(c.id) === root)
    .sort(chronological)
    .map((c) => c.id);
}

/** The conversation's questions by the run that asked them, each run's oldest first. */
export function groupsByRun(list: readonly RunConsultation[]): Map<string, RunConsultation[]> {
  const out = groupBy(list, (c) => c.runId);
  for (const group of out.values()) group.sort(chronological);
  return out;
}

const emptyConsultations: readonly RunConsultation[] = [];

function groupConsultations(list: readonly RunConsultation[]) {
  const exchanges = asExchanges(list);
  const byId = new Map<string, RunConsultation>();
  const helping = new Map<string, RunConsultation>();
  for (const c of list) {
    byId.set(c.id, c);
    // Latest first: a run answering two questions says the latest.
    if (c.consultedRunId && !helping.has(c.consultedRunId)) helping.set(c.consultedRunId, c);
  }
  return { exchanges, byRun: groupsByRun(exchanges), byId, helping, topIds: new Set(exchanges.map((c) => c.id)) };
}

const grouped = new WeakMap<readonly RunConsultation[], ReturnType<typeof groupConsultations>>();

/** One set of lookups per immutable channel query result, shared by every row. */
export function consultationIndex(list: readonly RunConsultation[] = emptyConsultations) {
  let index = grouped.get(list);
  if (!index) {
    index = groupConsultations(list);
    grouped.set(list, index);
  }
  return index;
}

export interface ConsultGroupSummary {
  total: number;
  /** Answered, failed or expired. */
  closed: number;
  answered: number;
  /** Some question is still out: the row counts what came back. */
  open: boolean;
  /** Some consulted agent waits on a person (one waiting for its computer doesn't count). */
  waiting: boolean;
}

const closedState = (s: ConsultLineState) => s === "answered" || s === "failed" || s === "expired";

export function consultGroupSummary(
  group: readonly Pick<RunConsultation, "status" | "answer" | "expiresAt" | "waiting">[],
  now: number,
): ConsultGroupSummary {
  return summarize(group.map((c) => consultLineState(c, now)));
}

function summarize(states: readonly ConsultLineState[]): ConsultGroupSummary {
  let closed = 0;
  let answered = 0;
  let waiting = false;
  for (const s of states) {
    if (s === "answered") answered++;
    if (closedState(s)) closed++;
    if (s === "waiting") waiting = true;
  }
  return { total: states.length, closed, answered, open: closed < states.length, waiting };
}

/**
 * One question as the pair row reads it: the run's list has it whole; a reply's `meta.consulted` entry or an
 * answer's notice is closed and carries no times (`pairItemOf`).
 */
export type ConsultPairItem = Pick<
  RunConsultation,
  "id" | "kind" | "consultedAgentId" | "status" | "waiting" | "question" | "answer" | "expiresAt" | "waitingSince"
> & {
  agentId?: string;
  /** The consulted agent's run, from the list: whose card here waits on the reader. */
  consultedRunId?: string | null;
  createdAt: string | null;
  answeredAt: string | null;
};

export const pairItemOf = (c: MessageConsultation): ConsultPairItem => ({
  id: c.consultationId,
  kind: c.kind,
  consultedAgentId: c.agentId,
  status: c.status,
  waiting: null,
  question: c.question,
  answer: c.answer,
  expiresAt: "",
  createdAt: null,
  answeredAt: null,
});

const NO_PAIRS: ConsultPairItem[] = [];

/** A direct hand-off is owned by its reach line, even after it leaves the latest page. */
export function replyConsultItems(
  run: RunConsultation[] | undefined,
  listed: { has(id: string): boolean },
  consulted: readonly MessageConsultation[],
  reached: ReadonlySet<string>,
  visible: ReadonlySet<string> = NO_RUNS,
) {
  const group = run ?? NO_PAIRS;
  const mine =
    (reached.size || visible.size) && group.length
      ? group.filter((c) => !reached.has(c.id) && !visible.has(c.id))
      : group;
  if (!consulted.length) return mine;
  const extra = consulted.filter(
    (c) => !listed.has(c.consultationId) && !reached.has(c.consultationId) && !visible.has(c.consultationId),
  );
  return extra.length ? [...mine, ...extra.map(pairItemOf)] : mine;
}

/** The short word after the names while one question is out ("perguntando 42 s"). */
function pairOpenKey(state: ConsultLineState, c: ConsultPairItem) {
  switch (state) {
    case "waiting":
      return c.waiting === "approval"
        ? ("chat.consultPair.waitingApproval" as const)
        : ("chat.consultPair.waitingInput" as const);
    case "offline":
      return c.waiting === "outage"
        ? ("chat.consultPair.waitingProvider" as const)
        : ("chat.consultPair.waitingComputer" as const);
    case "handedOn":
      return "chat.consultPair.handedOn" as const;
    case "queued":
      return "chat.consultPair.queued" as const;
    default:
      return isNote(c) ? ("chat.consultPair.working" as const) : ("chat.consultPair.asking" as const);
  }
}

/** What waits on the person reading: the consulted agent's card here is theirs to decide or answer. */
export type ConsultYours = "approval" | "answer";

export interface ConsultPair {
  /** The consulted agents, each once, in the order asked; `off`: it didn't answer (its face dims). */
  faces: { agentId: string; off: boolean }[];
  /** The question a click opens: the first still out, else the first. */
  opens: string;
  /** What the slot after the names says, if anything: "perguntando", "1 de 3", "não respondeu". */
  word: {
    key:
      | ReturnType<typeof pairOpenKey>
      | "chat.consultPair.waitingYourApproval"
      | "chat.consultPair.waitingYourAnswer"
      | "chat.consultGroup.progress"
      | "chat.consultPair.noAnswer"
      | "chat.consultPair.notFinished"
      | "chat.consultPair.someAnswered";
    values?: { done: number; total: number };
  } | null;
  /**
   * `live`: some question is still out and at work (accent, the clock ticks); `you`: it waits on the person reading
   * (amber); `wait`: it waits on someone or something else (quiet); `bad`: some went unanswered.
   */
  tone: "live" | "you" | "wait" | "bad" | null;
  /**
   * How long it took, or has been out while live (while one waits, how long it has waited); null without times (a
   * reply's `meta.consulted`).
   */
  seconds: number | null;
}

const otherAgent = (c: ConsultPairItem, askerId?: string) =>
  askerId && c.agentId && c.consultedAgentId === askerId ? c.agentId : c.consultedAgentId;

/**
 * The pair row of a run's questions: "Theo ⇄ Atlas · 2 min", "Theo ⇄ Atlas e mais 2 · 1 de 3 42 s". `askerId`: the
 * row's asker; in an exchange the other agent may have asked it too, and its face is still the other agent's.
 * `yours`: one question out whose consulted agent has a card here waiting on the person reading (it wins over the
 * list, which may not have heard the run park yet).
 */
export function consultPair(
  group: readonly ConsultPairItem[],
  now: number,
  askerId?: string,
  yours?: ConsultYours | null,
): ConsultPair | null {
  const first = group[0];
  if (!first) return null;
  const states = group.map((c) => consultLineState(c, now));
  const off = new Map<string, boolean>();
  group.forEach((c, i) => {
    off.set(otherAgent(c, askerId), states[i] === "failed" || states[i] === "expired");
  });
  const faces = [...off].map(([agentId, o]) => ({ agentId, off: o }));
  const summary = summarize(states);
  const starts = group.map((c) => (c.createdAt ? Date.parse(c.createdAt) : Number.NaN));
  const start = Math.min(...starts);
  const out = group.findIndex((_, i) => !closedState(states[i] ?? "answered"));
  const opens = group[out]?.id ?? first.id;
  if (summary.open) {
    const state = states[0] ?? "working";
    const one = group.length === 1;
    const you = one ? (yours ?? null) : null;
    const waits = one && !you && (["waiting", "offline", "handedOn", "queued"] as const).some((s) => s === state);
    // While it waits, the clock counts the wait (the bar and the lists say the same).
    const waited = (you || waits) && first.waitingSince ? Date.parse(first.waitingSince) : Number.NaN;
    const from = Number.isNaN(waited) ? start : waited;
    return {
      faces,
      opens,
      word: you
        ? { key: you === "approval" ? "chat.consultPair.waitingYourApproval" : "chat.consultPair.waitingYourAnswer" }
        : one
          ? { key: pairOpenKey(state, first) }
          : { key: "chat.consultGroup.progress", values: { done: summary.closed, total: summary.total } },
      tone: you ? "you" : waits ? "wait" : "live",
      seconds: Number.isNaN(from) ? null : Math.max(1, Math.round((now - from) / 1000)),
    };
  }
  const ends = group.map((c) => (c.answeredAt ? Date.parse(c.answeredAt) : Number.NaN));
  const end = Math.max(...ends);
  const seconds = Number.isNaN(start) || Number.isNaN(end) ? null : Math.max(1, Math.round((end - start) / 1000));
  if (summary.answered === summary.total) return { faces, opens, word: null, tone: null, seconds };
  return {
    faces,
    opens,
    word:
      group.length === 1
        ? { key: isNote(first) ? "chat.consultPair.notFinished" : "chat.consultPair.noAnswer" }
        : { key: "chat.consultPair.someAnswered", values: { done: summary.answered, total: summary.total } },
    tone: "bad",
    seconds: null,
  };
}

/** One agent a group's row stands for, as its dialog offers it: the question that opens its exchange, and its state. */
export interface ConsultChoice {
  agentId: string;
  /** The first of its questions still out, else its first. */
  opens: string;
  /** Where its questions stand, the one still out first. */
  state: ConsultLineState;
  item: ConsultPairItem;
}

/**
 * The agents a row of several asked, each once, in the order asked (the row's faces), so its dialog reaches every
 * exchange. `askerId`: the row's asker; in an exchange the other agent may have asked too.
 */
export function consultChoices(group: readonly ConsultPairItem[], now: number, askerId?: string): ConsultChoice[] {
  const out = new Map<string, ConsultChoice>();
  // The asker's own questions come first, so the exchange opens on one it asked and its dialog keeps naming it.
  const rank = (c: ConsultPairItem, s: ConsultLineState) =>
    (askerId && c.agentId && c.agentId !== askerId ? 2 : 0) + (closedState(s) ? 1 : 0);
  for (const c of group) {
    const agentId = otherAgent(c, askerId);
    const state = consultLineState(c, now);
    const had = out.get(agentId);
    if (!had || rank(c, state) < rank(had.item, had.state)) out.set(agentId, { agentId, opens: c.id, state, item: c });
  }
  return [...out.values()];
}

/** The choice a question of the group belongs to: the agent it was asked of, or that asked it back. */
export function consultChoiceOf(choices: readonly ConsultChoice[], group: readonly ConsultPairItem[], id: string) {
  const c = group.find((x) => x.id === id);
  return choices.find(
    (ch) => ch.opens === id || (c !== undefined && (c.consultedAgentId === ch.agentId || c.agentId === ch.agentId)),
  );
}

/**
 * A choice's short word: "respondeu", "trabalhando", "esperando aprovação", "não respondeu". The word sits beside the
 * asked agent's own name, where "perguntando" would read as that agent asking.
 */
export function consultChoiceKey(state: ConsultLineState, c: ConsultPairItem) {
  if (state === "answered") return "chat.consultPair.answered" as const;
  if (state === "failed" || state === "expired")
    return isNote(c) ? ("chat.consultPair.notFinished" as const) : ("chat.consultPair.noAnswer" as const);
  const key = pairOpenKey(state, c);
  return key === "chat.consultPair.asking" ? ("chat.consultPair.working" as const) : key;
}

/**
 * How many rows away the reply that asked may sit and still stand in for the rest: an answer's notice that close
 * to it folds away, and with it among the last rows the working line doesn't repeat its questions. About what a
 * phone shows above the box: farther up, a person reading the newest messages doesn't see the row.
 */
export const CONSULT_NEAR_ROWS = 3;

/** A row of the conversation as drawn, in order: a message (a notice too). */
export interface ConsultRow {
  id: string;
  agentRunId?: string | null;
  meta?: Record<string, unknown>;
}

/**
 * How an answer's `consult_reply` notice draws: not at all (the reply that asked is close and shows the answer),
 * one line leading to that reply when it is farther up ("Atlas respondeu à pergunta da Ada · Ver": the answer
 * arriving still leaves a sign where the person reads), or its own row when that reply isn't here.
 */
export type ConsultNoticeFold =
  | { fold: "hide" }
  | { fold: "card" }
  | {
      fold: "line";
      consultation: RunConsultation;
      /** The asking run's message nearest the notice: "Ver" goes there and opens the row. */
      messageId: string;
    };

const NO_RUNS: ReadonlySet<string> = new Set();

/** The run's first message anchors the phone row and its last message anchors the web row. */
export type ConsultAnchor = "first" | "last";

// The query and its rows are immutable. Index only potential anchors and notices,
// retaining their original offsets. A live run can change which notices take a row.
function consultationRows(rows: readonly ConsultRow[], list: readonly RunConsultation[]) {
  const asked = new Set(list.map((c) => c.runId));
  const present = new Set<string>();
  let handoffs: Set<string> | undefined;
  const entries: { at: number; id: string; run: string | null; question?: string }[] = [];
  for (let at = 0; at < rows.length; at++) {
    const row = rows[at] as ConsultRow;
    const id = row.agentRunId;
    const run = id && asked.has(id) ? id : null;
    if (run) present.add(run);
    const meta = row.meta;
    if (meta?.reach)
      for (const id of reachHandoffs(meta)) {
        handoffs ??= new Set();
        handoffs.add(id);
      }
    const notice = noticeOf(meta);
    if (notice?.kind === "consult_reply")
      entries.push({ at, id: row.id, run, question: notice.refs.consultationId ?? "" });
    else if (run) entries.push({ at, id: row.id, run });
  }
  return { list, asked, present, entries, handoffs: handoffs ?? NO_RUNS };
}

const positions = new WeakMap<readonly ConsultRow[], ReturnType<typeof consultationRows>>();

function positionsOf(rows: readonly ConsultRow[], list: readonly RunConsultation[]) {
  let index = positions.get(rows);
  if (index?.list !== list) {
    index = consultationRows(rows, list);
    positions.set(rows, index);
  }
  return index;
}

/** An exchange can include a hand-off shown on a different reply in this view. */
export function visibleHandoffs(rows: readonly ConsultRow[], list: readonly RunConsultation[]) {
  return list.length ? positionsOf(rows, list).handoffs : NO_RUNS;
}

function consultLayout(
  rows: readonly ConsultRow[],
  list: readonly RunConsultation[],
  live: ReadonlySet<string>,
  anchor: ConsultAnchor,
) {
  const { asked, present, entries } = positionsOf(rows, list);
  const shown = new Map<string, RunConsultation>();
  for (const c of list) if (present.has(c.runId) || live.has(c.runId)) shown.set(c.id, c);
  const places = new Map<string, { at: number; id: string }>();
  const notices: { id: string; at: number; consultation: RunConsultation | null }[] = [];
  let hidden = 0;
  for (const entry of entries) {
    const { id, run, question } = entry;
    const at = entry.at - hidden;
    if (question !== undefined) {
      const consultation = (question && shown.get(question)) || null;
      notices.push({ id, at, consultation });
      if (consultation) {
        hidden++;
        continue;
      }
    }
    if (run && (anchor === "last" || !places.has(run))) places.set(run, { id, at });
  }
  return { count: rows.length - hidden, places, notices, asked };
}

/**
 * How each answer's notice draws here (every `consult_reply` row, by message id). `rows`: the conversation's
 * messages in order; `live`: the runs drawn as live rows under them (at the end, where the newest answers land:
 * their notices fold); `anchor`: the run's message that draws its row. Close is `CONSULT_NEAR_ROWS` rows at most,
 * on either side.
 */
export function consultNoticeFolds(
  rows: readonly ConsultRow[],
  list: readonly RunConsultation[],
  live: ReadonlySet<string> = NO_RUNS,
  anchor: ConsultAnchor = "last",
): Map<string, ConsultNoticeFold> {
  const out = new Map<string, ConsultNoticeFold>();
  const { places, notices } = consultLayout(rows, list, live, anchor);
  for (const n of notices) {
    const c = n.consultation;
    if (!c) {
      out.set(n.id, { fold: "card" });
      continue;
    }
    if (live.has(c.runId)) {
      out.set(n.id, { fold: "hide" });
      continue;
    }
    const p = places.get(c.runId);
    if (!p) out.set(n.id, { fold: "card" });
    else if ((p.at < n.at ? n.at - p.at : p.at - n.at + 1) <= CONSULT_NEAR_ROWS) out.set(n.id, { fold: "hide" });
    else out.set(n.id, { fold: "line", consultation: c, messageId: p.id });
  }
  return out;
}

/**
 * The asking runs whose row shows their questions near the end of the conversation, right above the working
 * line: a reply among the last `CONSULT_NEAR_ROWS` rows, or a live row.
 */
export function consultBlocksNearEnd(
  rows: readonly ConsultRow[],
  list: readonly RunConsultation[],
  live: ReadonlySet<string> = NO_RUNS,
  anchor: ConsultAnchor = "last",
): Set<string> {
  if (!list.length) return new Set<string>();
  const { count, places, asked } = consultLayout(rows, list, live, anchor);
  const out = new Set([...live].filter((runId) => asked.has(runId)));
  for (const [runId, place] of places) if (count - place.at <= CONSULT_NEAR_ROWS) out.add(runId);
  return out;
}

/**
 * The live questions the working line still says ("Dev está perguntando ao Infra… 0:41"): not those of a run whose
 * row, near the end, shows every question with where it is and its clock. The asker's own work stays on the
 * line. With the reply farther up or not loaded, the line is the only sign that a question is out.
 */
export function consultsForLine<T extends { runId: string }>(live: T[], blocks: ReadonlySet<string>): T[] {
  return blocks.size === 0 ? live : live.filter((c) => !blocks.has(c.runId));
}

/** A stored card's id that opens the two agents' conversation: not the stand-in `consultationsOf` makes for none. */
export const openableConsultation = (id: string | null | undefined) => (id && !id.includes(":") ? id : null);

type RunMessage = { id: string; agentRunId?: string | null; createdAt: string };
const firstMessages = new WeakMap<readonly RunMessage[], Map<string, RunMessage>>();

function firstInList(messages: readonly RunMessage[] | undefined, runId: string) {
  if (!messages) return;
  let index = firstMessages.get(messages);
  if (!index) {
    index = new Map<string, RunMessage>();
    for (const m of messages) {
      if (!m.agentRunId) continue;
      const prev = index.get(m.agentRunId);
      if (!prev || chronological(m, prev) < 0) index.set(m.agentRunId, m);
    }
    firstMessages.set(messages, index);
  }
  return index.get(runId);
}

/** First reply across immutable channel and thread queries. Channel wins ties, as in the concatenated list. */
export function firstLoadedOfRun(runId: string, channel?: readonly RunMessage[], thread?: readonly RunMessage[]) {
  const a = firstInList(channel, runId);
  const b = firstInList(thread, runId);
  return (!a || (b && chronological(b, a) < 0) ? b : a)?.id ?? null;
}

/** A message as `relayedAnswers` reads it: who wrote it, its words, its run. */
export interface RelayRow extends ConsultRow {
  author: { type: string; id: string | null };
  body: string;
}

/** A consulted agent's words, passed on by the agent that asked it: drawn as the quote at the top of that message. */
export interface RelayedAnswer<T extends RelayRow = RelayRow> {
  /** The consulted agent's message, no longer drawn on its own. */
  message: T;
  consultation: RunConsultation;
}

/** What a consulted run posts for the person rather than for the agent that asked: a request, a file, a card. */
const FOR_PEOPLE = [
  "approvalId",
  "question",
  "secretRequest",
  "notice",
  "files",
  "artifacts",
  "media",
  "actionCard",
  "proactiveProposals",
  "routineReport",
  "skillSuggestion",
  "memoryReview",
  "browserHandoff",
  "deviceWait",
];

/** Words only, nothing the person acts on or opens: they can go into the asker's quote. */
const relayable = (row: RelayRow) =>
  row.author.type === "agent" && row.body.trim() !== "" && !FOR_PEOPLE.some((key) => row.meta?.[key] !== undefined);

/**
 * A consulted agent's words posted here (its run answers a question another agent asked from here,
 * `consultedRunId`): agents' talk never takes a row of its own in a person's conversation. The agent that asked
 * passes them on in its next message close below (`CONSULT_NEAR_ROWS`): that message opens with them as a quote,
 * which opens the two agents' conversation (where the words stay whole). With no such message (not yet, or farther
 * away) the first of that question's words is its slim pair row (`standIns`), opening the same conversation, and the
 * rest draw nothing. Requests, files and cards the consulted run posts are for the person and always stay.
 * `rows`: the conversation's messages in order. `relays`: by the asker's message id; `relayed`: every folded id;
 * `standIns`: by message id, the question whose pair row takes that message's place.
 */
export function relayedAnswers<T extends RelayRow>(
  rows: readonly T[],
  list: readonly RunConsultation[],
): { relays: Map<string, RelayedAnswer<T>>; relayed: Set<string>; standIns: Map<string, RunConsultation> } {
  const relays = new Map<string, RelayedAnswer<T>>();
  const relayed = new Set<string>();
  const standIns = new Map<string, RunConsultation>();
  if (list.length === 0) return { relays, relayed, standIns };
  const { helping: byRun } = consultationIndex(list);
  if (!byRun.size) return { relays, relayed, standIns };
  const stood = new Set<string>();
  for (const [at, row] of rows.entries()) {
    const c = row.agentRunId ? byRun.get(row.agentRunId) : undefined;
    if (!c || !relayable(row)) continue;
    relayed.add(row.id);
    const asker = rows
      .slice(at + 1, at + 1 + CONSULT_NEAR_ROWS)
      .find((r) => r.author.type === "agent" && r.author.id === c.agentId && r.body.trim() !== "");
    if (asker) {
      // Two in a row before the same message: it quotes the later one, and the conversation holds both.
      relays.set(asker.id, { message: row, consultation: c });
    } else if (!stood.has(c.id)) {
      stood.add(c.id);
      standIns.set(row.id, c);
    }
  }
  return { relays, relayed, standIns };
}

/** One node in an agent-to-agent delegation execution tree (supports parallel siblings and nested sub-delegations). */
export interface ConsultationTreeNode {
  item: RunConsultation;
  children: ConsultationTreeNode[];
  /** Total nodes in this subtree (including self). */
  totalCount: number;
  /** Aggregated token consumption across this node and its descendants, when available. */
  totalTokens: number;
  /** True when this node or any descendant is still open. */
  anyOpen: boolean;
}

/**
 * Builds a forest of execution trees from a flat list of consultations (`parentConsultationId` / `consultedRunId`).
 * Preserves chronological order among siblings (parallel delegations) and attaches nested delegations (`A → B → C`)
 * under their parent node.
 */
export function buildConsultationTree(list: readonly RunConsultation[]): ConsultationTreeNode[] {
  if (list.length === 0) return [];
  const sorted = [...list].sort(chronological);
  const byId = new Map(sorted.map((c) => [c.id, c]));
  const byTargetRun = new Map<string, string>();
  for (const c of sorted) {
    if (c.consultedRunId && !byTargetRun.has(c.consultedRunId)) byTargetRun.set(c.consultedRunId, c.id);
  }
  const childrenByParent = new Map<string, RunConsultation[]>();
  const roots: RunConsultation[] = [];
  for (const c of sorted) {
    const parentId =
      (c.parentConsultationId && byId.has(c.parentConsultationId) ? c.parentConsultationId : null) ??
      (c.depth && c.depth > 0 ? (byTargetRun.get(c.runId) ?? null) : null);
    if (parentId && parentId !== c.id) addToGroup(childrenByParent, parentId, c);
    else roots.push(c);
  }
  const visited = new Set<string>();
  const build = (item: RunConsultation): ConsultationTreeNode => {
    visited.add(item.id);
    const kids = (childrenByParent.get(item.id) ?? []).filter((k) => !visited.has(k.id)).map(build);
    const ownTokens = item.usage?.tokens ?? 0;
    const totalTokens = ownTokens + kids.reduce((sum, k) => sum + k.totalTokens, 0);
    const totalCount = 1 + kids.reduce((sum, k) => sum + k.totalCount, 0);
    const anyOpen = item.status === "open" || kids.some((k) => k.anyOpen);
    return { item, children: kids, totalCount, totalTokens, anyOpen };
  };
  const forest = roots.map(build);
  // An inconsistent parent cycle has no root. Cut its back edge and still account for every listed node.
  for (const item of sorted) if (!visited.has(item.id)) forest.push(build(item));
  return forest;
}

export function consultTreeSummary(items: readonly RunConsultation[]) {
  const nodes = buildConsultationTree(items);
  return {
    nodes,
    anyOpen: nodes.some((n) => n.anyOpen),
    totalCount: nodes.reduce((sum, n) => sum + n.totalCount, 0),
    totalTokens: nodes.reduce((sum, n) => sum + n.totalTokens, 0),
  };
}

const waiting = ["chat.consultTree.statusWaiting", "wait"] as const;
const treeStatus = {
  answered: ["chat.consultTree.statusDone", "done"],
  failed: ["chat.consultTree.statusFailed", "bad"],
  expired: ["chat.consultTree.statusExpired", "bad"],
  working: ["chat.consultTree.statusRunning", "live"],
  waiting,
  offline: waiting,
  handedOn: waiting,
  queued: waiting,
} as const;

export function consultTreeDetails(item: RunConsultation, now: number) {
  const [label, tone] = treeStatus[consultLineState(item, now)];
  const end = item.status === "open" ? now : item.answeredAt ? Date.parse(item.answeredAt) : null;
  return {
    label,
    tone,
    durationMs: item.durationMs ?? (end === null ? null : Math.max(0, end - Date.parse(item.createdAt))),
    purpose: withoutRelayLine(item.question).trim(),
    result: item.answer?.trim() || null,
    progress: item.status === "open" ? item.progress : null,
  };
}

// A conversation query supplies one immutable list to every pair row on web and mobile.
// Keep positions, since a nested child can precede its parent in the server response.
function indexConsultations(all: readonly RunConsultation[]) {
  const positions = new Map<string, number>();
  const children = new Map<string, string[]>();
  all.forEach((c, i) => {
    positions.set(c.id, i);
    if (!c.parentConsultationId) return;
    addToGroup(children, c.parentConsultationId, c.id);
  });
  return (roots: readonly Pick<RunConsultation, "id">[]) => {
    const included = new Set(roots.map((r) => r.id));
    const indices: number[] = [];
    for (const id of included) {
      const at = positions.get(id);
      if (at !== undefined) indices.push(at);
      for (const child of children.get(id) ?? []) included.add(child);
    }
    return indices.sort((a, b) => a - b).map((i) => all[i] as RunConsultation);
  };
}

const pairIndexes = new WeakMap<readonly RunConsultation[], ReturnType<typeof indexConsultations>>();

/** Collects a flat list containing the given root items plus all descendants, in source order. */
export function subtreeConsultations(roots: readonly Pick<RunConsultation, "id">[], all: readonly RunConsultation[]) {
  let select = pairIndexes.get(all);
  if (!select) {
    select = indexConsultations(all);
    pairIndexes.set(all, select);
  }
  return select(roots);
}

/** Closed pair rows only need counts and activity. Build the actual tree when expanded. */
export function consultPairSummary(items: readonly ConsultPairItem[], all: readonly RunConsultation[] = []) {
  const roots = items.filter((c) => openableConsultation(c.id));
  let subtree: RunConsultation[];
  if (roots.length && all.length) {
    subtree = subtreeConsultations(roots, all);
  } else {
    subtree = roots.filter((c): c is RunConsultation => "runId" in c && c.createdAt !== null);
  }
  const rootIds = new Set(roots.map((c) => c.id));
  const nestedCount = subtree.reduce((n, c) => n + Number(!rootIds.has(c.id)), 0);
  const totalTokens = subtree.reduce((sum, c) => sum + (c.usage?.tokens ?? 0), 0);
  const live = items.some((c) => c.status === "open") || subtree.some((c) => c.status === "open");
  return { subtree, nestedCount, totalTokens, live };
}

/** Compact token count formatter (`850`, `4.2k`, `1.1M`). */
export function formatTokenCount(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1).replace(/\.0$/, "")}k`;
  return String(Math.max(0, Math.round(tokens)));
}

/** Compact execution duration formatter (`420 ms`, `12 s`, `2 min 15 s`). */
export function formatDurationMs(ms: number): string {
  if (ms < 1000) return `${Math.max(0, Math.round(ms))} ms`;
  const totalSeconds = Math.round(ms / 1000);
  if (totalSeconds < 60) return `${totalSeconds} s`;
  const mins = Math.floor(totalSeconds / 60);
  const secs = totalSeconds % 60;
  return secs > 0 ? `${mins} min ${secs} s` : `${mins} min`;
}
