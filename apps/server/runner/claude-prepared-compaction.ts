import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";

/**
 * Reads a Claude Code session's transcript to tell where a compacted copy of it may be cut and, later, whether the
 * session still continues from there (docs/adr/doug-0253-background-idle-compaction-and-portable-handoff.md). Modeled
 * on T3 Code's `claudePreparedCompaction.ts` (MIT, see NOTICE).
 *
 * - Read only: nothing here writes, forks, renames or deletes a transcript.
 * - The format is Claude Code's own and undocumented. Anything not recognized is a refusal, and the caller compacts
 *   the session as it always did: a change of format costs a wait, never a turn.
 * - The file is read as a stream. Tool output, mostly screenshots written twice, is nearly all of a long session's
 *   bytes and says nothing of its shape: only the entries after the cut, which a copy would take, keep their text.
 */

export type ClaudeCompactionRefusal =
  /** No such file, or not a plain one. */
  | "missing"
  | "unreadable"
  | "too_large"
  /** A line, an entry or a chain this doesn't understand. */
  | "unrecognized"
  /** A command, monitor or subagent started in the session hasn't told it that it ended: only its process owns it. */
  | "background_work"
  /** No finished step to cut at yet. */
  | "no_cut_point"
  /** Rewritten, rewound or compacted since it was prepared. */
  | "changed";

/** Past this a copy would take longer than the compaction it saves. */
export const CLAUDE_TRANSCRIPT_MAX_BYTES = 512 * 1024 * 1024;

const CHAIN_TYPES = new Set(["user", "assistant", "attachment", "system"]);
/** Written with an id between two entries of the chain, and not part of the conversation. */
const PASSED_TYPES = new Set(["progress"]);
const TASK_NOTIFICATION = "<task-notification>";
const TASK_OVER = new Set(["completed", "failed", "killed", "stopped"]);

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const text = (v: unknown) => (typeof v === "string" && v ? v : undefined);

/** What is kept of an entry with an id. */
interface Entry {
  uuid: string;
  parent: string | null;
  chain: boolean;
  type: string;
  /** The API message it is a block of: Claude Code writes one entry per block. */
  messageId?: string;
  calls: string[];
  results: string[];
  /** Ended the model's answer without calling a tool. */
  final: boolean;
  /** A compaction's boundary or summary. */
  compaction: boolean;
  queued: boolean;
  at: number;
  /** Its line, whole: only after `keepAfter`. */
  line?: string;
}

interface Transcript {
  entries: Entry[];
  sessionId: string;
  liveTasks: string[];
  /** Bytes of its whole lines, and their hash. */
  size: number;
  digest: string;
}

class Refused extends Error {
  constructor(readonly reason: ClaudeCompactionRefusal) {
    super(reason);
  }
}

const idOf = (block: Json, key: string) => {
  const id = text(block[key]);
  if (!id) throw new Refused("unrecognized");
  return id;
};

/** What a line says of the session's background tasks: one that started, one that is over. */
function trackTasks(e: Json, live: Set<string>) {
  const result = isObj(e.toolUseResult) ? e.toolUseResult : {};
  const attachment = isObj(e.attachment) ? e.attachment : {};
  // Each way one starts: a shell moved aside, an agent or workflow, an agent woken by a message, a monitor.
  if (result.backgroundTaskId !== undefined) live.add(text(result.backgroundTaskId) ?? "unknown");
  if (result.status === "async_launched") live.add(text(result.agentId) ?? text(result.taskId) ?? "unknown");
  if (result.resumedAgentId !== undefined) live.add(text(result.resumedAgentId) ?? "unknown");
  if (result.timeoutMs !== undefined && result.taskId !== undefined) live.add(text(result.taskId) ?? "unknown");
  // What a compaction carried over of the ones still running.
  if (attachment.type === "task_status") {
    const id = text(attachment.taskId) ?? "unknown";
    if (TASK_OVER.has(String(attachment.status))) live.delete(id);
    else live.add(id);
  }
  // Over only once the session was told: one that ended and still waits to be read belongs to this process too. The
  // same words typed by someone carry neither mark.
  const message = isObj(e.message) ? e.message : {};
  const said =
    e.type === "user" && isObj(e.origin) && e.origin.kind === "task-notification"
      ? text(message.content)
      : attachment.type === "queued_command" && attachment.commandMode === "task-notification"
        ? text(attachment.prompt)
        : undefined;
  if (!said?.startsWith(TASK_NOTIFICATION)) return;
  // Its own fields come first; the summary and the result after them are the task's words.
  const head = said.split(/<(?:summary|result|event)>/, 1)[0] ?? "";
  const id = /<task-id>([^<]+)<\/task-id>/.exec(head)?.[1];
  const status = /<status>([^<]+)<\/status>/.exec(head)?.[1];
  if (id && status && TASK_OVER.has(status)) live.delete(id);
}

/** The entry a line holds, or null for the CLI's bookkeeping (it has no id). */
function entryOf(e: Json, at: number): Entry | null {
  const type = text(e.type);
  if (!type) throw new Refused("unrecognized");
  if (e.uuid === undefined) {
    // A turn without its id has no place in the chain.
    if (type === "user" || type === "assistant") throw new Refused("unrecognized");
    return null;
  }
  // A subagent's own conversation, apart from the session's.
  if (e.isSidechain === true) return null;
  const uuid = idOf(e, "uuid");
  if (!CHAIN_TYPES.has(type) && !PASSED_TYPES.has(type)) throw new Refused("unrecognized");
  if (e.parentUuid !== null && !text(e.parentUuid)) throw new Refused("unrecognized");
  const calls: string[] = [];
  const results: string[] = [];
  const message = isObj(e.message) ? e.message : {};
  if (type === "user" || type === "assistant") {
    const { content } = message;
    if (typeof content !== "string" && !Array.isArray(content)) throw new Refused("unrecognized");
    for (const block of Array.isArray(content) ? content : []) {
      if (!isObj(block) || !text(block.type)) throw new Refused("unrecognized");
      if (block.type === "tool_use") calls.push(idOf(block, "id"));
      if (block.type === "tool_result") results.push(idOf(block, "tool_use_id"));
    }
  }
  const stop = type === "assistant" ? text(message.stop_reason) : undefined;
  const messageId = type === "assistant" ? text(message.id) : undefined;
  return {
    uuid,
    parent: e.parentUuid as string | null,
    chain: CHAIN_TYPES.has(type),
    type,
    ...(messageId ? { messageId } : {}),
    calls,
    results,
    final: stop !== undefined && stop !== "tool_use",
    compaction: (type === "system" && e.subtype === "compact_boundary") || e.isCompactSummary === true,
    queued: isObj(e.attachment) && e.attachment.type === "queued_command",
    at,
  };
}

interface ReadOptions {
  /** The CLI may be writing its last line: one without its end is left for later. */
  live?: boolean;
  /** Entries after this one keep their line. */
  keepAfter?: string;
  /** The start of the file must still be these bytes. */
  prefix?: { size: number; digest: string };
}

async function readTranscript(file: string, options: ReadOptions): Promise<Transcript> {
  // Never through a link, and never waiting on a pipe.
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  const handle = await open(file, flags).catch((error: NodeJS.ErrnoException) => {
    throw new Refused(error.code === "ENOENT" || error.code === "ELOOP" ? "missing" : "unreadable");
  });
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Refused("missing");
    if (stat.size > CLAUDE_TRANSCRIPT_MAX_BYTES) throw new Refused("too_large");
    const { prefix, keepAfter } = options;
    const entries: Entry[] = [];
    const tasks = new Set<string>();
    const hash = createHash("sha256");
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let sessionId: string | undefined;
    let size = 0;
    let keep = false;
    let samePrefix = prefix === undefined;
    const take = (bytes: Buffer) => {
      hash.update(bytes);
      size += bytes.length;
      if (prefix && size === prefix.size) samePrefix = hash.copy().digest("hex") === prefix.digest;
      let line: string;
      let parsed: unknown;
      try {
        line = decoder.decode(bytes).trimEnd();
        if (!line) return;
        parsed = JSON.parse(line);
      } catch {
        throw new Refused("unrecognized");
      }
      if (!isObj(parsed)) throw new Refused("unrecognized");
      trackTasks(parsed, tasks);
      const entry = entryOf(parsed, entries.length);
      if (!entry) return;
      const session = text(parsed.sessionId);
      if (!session) throw new Refused("unrecognized");
      // Its last entries say whose it is: a fork's first ones may name the session they came from.
      sessionId = session;
      if (keep) entry.line = line;
      if (entry.uuid === keepAfter) keep = true;
      entries.push(entry);
    };
    let pending: Buffer[] = [];
    // Only what was there at the start: a session at work would never end.
    for await (const chunk of handle.createReadStream({
      autoClose: false,
      start: 0,
      end: Math.max(0, stat.size - 1),
    })) {
      const bytes = chunk as Buffer;
      let start = 0;
      for (let end = bytes.indexOf(0x0a); end >= 0; end = bytes.indexOf(0x0a, start)) {
        take(Buffer.concat([...pending, bytes.subarray(start, end + 1)]));
        pending = [];
        start = end + 1;
      }
      if (start < bytes.length) pending.push(bytes.subarray(start));
    }
    if (pending.length > 0 && !options.live) take(Buffer.concat(pending));
    if (!samePrefix) throw new Refused("changed");
    if (!sessionId) throw new Refused("no_cut_point");
    return { entries, sessionId, liveTasks: [...tasks], size, digest: hash.digest("hex") };
  } catch (error) {
    throw error instanceof Refused ? error : new Refused("unreadable");
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/** The session's branch, oldest first, from its newest entry back through `parentUuid`. */
function activeChain(entries: readonly Entry[]): Entry[] {
  const byId = new Map<string, Entry>();
  // An id written twice (a carried session) is the same entry: its first place is where its results follow it.
  for (const entry of entries) if (!byId.has(entry.uuid)) byId.set(entry.uuid, entry);
  const chain: Entry[] = [];
  const seen = new Set<string>();
  let entry = entries.filter((e) => e.chain).at(-1);
  while (entry) {
    if (seen.has(entry.uuid)) throw new Refused("unrecognized");
    seen.add(entry.uuid);
    if (entry.chain) chain.push(entry);
    if (entry.parent === null) return chain.reverse();
    const parent = byId.get(entry.parent);
    if (!parent) throw new Refused("unrecognized");
    entry = parent;
  }
  throw new Refused("no_cut_point");
}

const compactedAfter = (entries: readonly Entry[], cut: Entry) => entries.some((e) => e.compaction && e.at > cut.at);

/** The newest place on the branch where every call has its answer and the model's message is whole. */
function cutPointOf(entries: readonly Entry[]): Entry {
  const chain = activeChain(entries);
  // Parallel calls sit on sibling entries of a message on the branch. A rewound branch's calls don't count.
  const ours = new Set(chain.flatMap((e) => e.messageId ?? []));
  const callsOf = new Map<string, number>();
  const messageOfCall = new Map<string, string>();
  for (const e of entries) {
    if (!e.messageId) continue;
    callsOf.set(e.messageId, (callsOf.get(e.messageId) ?? 0) + e.calls.length);
    for (const id of e.calls) messageOfCall.set(id, e.messageId);
  }
  const isParallel = (id: string) => (callsOf.get(messageOfCall.get(id) ?? "") ?? 0) > 1;
  const open = new Set<string>();
  const answered = new Set<string>();
  let read = 0;
  let cut: Entry | undefined;
  chain.forEach((entry, i) => {
    for (; read <= entry.at; read++) {
      const e = entries[read] as Entry;
      for (const id of e.results) answered.add(id);
      if (e.messageId && ours.has(e.messageId)) for (const id of e.calls) open.add(id);
    }
    for (const id of open) if (answered.has(id)) open.delete(id);
    if (open.size > 0) return;
    // One message is several entries, and each says how the whole ended.
    const whole = entry.final && chain[i + 1]?.messageId !== entry.messageId;
    // The branch goes on from one of the parallel results, not always this one: the next answer is the cut.
    const result = entry.results.length > 0 && !entry.results.some(isParallel);
    if (whole || result) cut = entry;
  });
  if (!cut || compactedAfter(entries, cut)) throw new Refused("no_cut_point");
  return cut;
}

/**
 * The entries after the cut in the order Claude Code loads them: the branch, with each message's parallel calls and
 * their results after its last entry there. A branch that fits no message is a rewind, and refused.
 */
function tailOf(entries: readonly Entry[], cutPoint: string): Entry[] {
  const chain = activeChain(entries);
  const at = chain.findIndex((e) => e.uuid === cutPoint);
  const cut = chain[at];
  if (!cut || compactedAfter(entries, cut)) throw new Refused("changed");
  const tail = chain.slice(at + 1);
  const onChain = new Set(chain.map((e) => e.uuid));
  const answered = new Set(chain.flatMap((e) => e.results));
  const anchors = new Map(tail.flatMap((e) => (e.messageId ? [[e.messageId, e] as const] : [])));
  const beside = new Map<Entry, { calls: Entry[]; results: Entry[] }>();
  const owner = new Map(tail.flatMap((e) => (e.messageId ? e.calls.map((id) => [id, e.messageId] as const) : [])));
  const seen = new Set<string>();
  for (const entry of entries) {
    if (entry.at <= cut.at || !entry.chain || onChain.has(entry.uuid) || seen.has(entry.uuid)) continue;
    seen.add(entry.uuid);
    if (entry.queued) throw new Refused("changed");
    const isCall = entry.type === "assistant";
    // The CLI's notes on a sibling branch: it doesn't load them either.
    if (!isCall && entry.results.length === 0) continue;
    if (!isCall && entry.results.every((id) => answered.has(id))) continue;
    const message = isCall ? entry.messageId : owner.get(entry.results[0] ?? "");
    const anchor = message === undefined ? undefined : anchors.get(message);
    if (!anchor) throw new Refused("changed");
    const group = beside.get(anchor) ?? { calls: [], results: [] };
    beside.set(anchor, group);
    if (isCall) {
      group.calls.push(entry);
      for (const id of entry.calls) owner.set(id, message);
    } else {
      group.results.push(entry);
      for (const id of entry.results) answered.add(id);
    }
  }
  const ordered = tail.flatMap((e) => [e, ...(beside.get(e)?.calls ?? []), ...(beside.get(e)?.results ?? [])]);
  // Every call is answered once, after it: a copy with anything else would not load as this session does.
  const calls = new Set<string>();
  const results = new Set<string>();
  for (const entry of ordered) {
    for (const id of entry.calls) {
      if (calls.has(id)) throw new Refused("unrecognized");
      calls.add(id);
    }
    for (const id of entry.results) {
      if (!calls.has(id) || results.has(id)) throw new Refused("unrecognized");
      results.add(id);
    }
  }
  if (calls.size !== results.size) throw new Refused("changed");
  return ordered;
}

type Refusal = { ok: false; reason: ClaudeCompactionRefusal };

async function guarded<T extends { ok: true }>(read: () => Promise<T>): Promise<T | Refusal> {
  try {
    return await read();
  } catch (error) {
    if (error instanceof Refused) return { ok: false, reason: error.reason };
    throw error;
  }
}

/** Where a session was when its copy was started. */
export interface PreparedClaudeCompaction {
  ok: true;
  sessionId: string;
  /** The entry a copy is cut at (the CLI's id). */
  cutPoint: string;
  /** The transcript's whole lines then: they must still begin the file when the copy is used. */
  size: number;
  digest: string;
}

/**
 * Where a copy of the session in `file` may be cut now, or why not. The session may be at work: a line the CLI is
 * still writing is left out.
 */
export function prepareClaudeCompaction(file: string): Promise<PreparedClaudeCompaction | Refusal> {
  return guarded(async () => {
    const { entries, sessionId, liveTasks, size, digest } = await readTranscript(file, { live: true });
    if (liveTasks.length > 0) throw new Refused("background_work");
    return { ok: true as const, sessionId, cutPoint: cutPointOf(entries).uuid, size, digest };
  });
}

/**
 * Whether the session may move to its compacted copy now, with what it did since the cut: `tail`, each entry's own
 * line, in order. The session must be quiet. Refused when it was rewritten, compacted or rewound, left a call without
 * its answer, or has background work, which would be lost with its process.
 */
export function claudeCompactionTail(
  file: string,
  prepared: PreparedClaudeCompaction,
): Promise<{ ok: true; tail: string[]; size: number; digest: string } | Refusal> {
  return guarded(async () => {
    const { cutPoint, size: prefixSize, digest: prefixDigest } = prepared;
    const read = await readTranscript(file, {
      keepAfter: cutPoint,
      prefix: { size: prefixSize, digest: prefixDigest },
    });
    if (read.sessionId !== prepared.sessionId) throw new Refused("changed");
    if (read.liveTasks.length > 0) throw new Refused("background_work");
    const tail = tailOf(read.entries, cutPoint).map((entry) => {
      if (entry.line === undefined) throw new Refused("changed");
      return entry.line;
    });
    return { ok: true as const, tail, size: read.size, digest: read.digest };
  });
}
