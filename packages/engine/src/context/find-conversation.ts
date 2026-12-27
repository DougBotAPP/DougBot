import { and, eq, inArray, isNull, schema } from "@dougbot/db";
import { UUID } from "../authority";
import { agentDmKey, peopleDmKey, personAgentDmKey } from "../dms";
import { NotFoundError } from "../errors";
import { cutText, editDistance } from "../format";
import { getIssue, nameableIn } from "../issues";
import { type DescribedMessage, describeMessages, messageIdOf } from "../message-links";
import { listMembers } from "../organizations";
import { isRoutineRoomKey, routineRoomKey } from "../routine-brief";
import { normalOf } from "../search-normalization";
import { loadTeam } from "../team";
import type { ToolContext } from "../tools/types";

const { channels } = schema;

/**
 * Which conversation an agent means (docs/adr/0138-message-links.md, addendum of 2026-12-24). `read_conversation` took
 * a channel's exact name or a message's id and answered anything else with "Not found": a task by its id or number, the
 * name of its room, a person, a channel with an accent. What was meant is found here among what the call may read
 * already, never past it; a name that isn't there is answered with the ones that are, so nobody guesses twice.
 */

/** What a call may read (`recallScope`). */
export interface Readable {
  channels: readonly string[];
  /** The person it reads as: the right hand in their DM. */
  reader: string | null;
}

export type Meant =
  | { message: DescribedMessage }
  | { channelId: string; threadId: string | null; note?: string }
  | { told: string; isError: boolean };

export const NOTHING = "Not found, or not a conversation you can read";
/** The same for an id of a place it can't read and one of nothing at all: which of the two is never said. */
export const NOTHING_BY_ID = `${NOTHING}. If the id is a file's, read_artifact opens it; a memory's, expand.`;

/** How many channels an answer names. */
const NAMED = 12;

/** An address of this workspace as its path: the server answers at more addresses than the one it knows. */
const pathOf = (text: string) => text.replace(/^https?:\/\/[^/?#\s]+(?=\/org\/)/i, "");
const PLACE = /^\/org\/([0-9a-f-]{36})\/(?:c|threads|issues)\/([0-9a-f-]{36}|\d{1,9})(?=$|[/?#])/i;
/** `#12`, `tarefa 12`, `Task #12`, and a task's room as a run reads its name (`#task-12-1a2b3c`). */
const TASK = /^#?(?:(?:task|tarefa|tarea|issue)[\s#-]*)?(\d{1,9})(?:-[0-9a-f]{6})?$/i;
/** "DM com a Ana": the words around a name. */
const DM_WORDS =
  /^(?:(?:minha|my|the|a)\s+)?(?:dm|direct message|mensagem direta|conversa|chat)\s+(?:(?:com|with|de|do|da|of)\s+)?(?:(?:o|a|the)\s+)?/;

/** The run's own routine room (ADR 0053 §4): only its agent's runs are ever there. */
export async function inOwnRoutineRoom(ctx: ToolContext): Promise<boolean> {
  const [room] = await ctx.db
    .select({ dmKey: channels.dmKey })
    .from(channels)
    .where(and(eq(channels.orgId, ctx.orgId), eq(channels.id, ctx.channelId)));
  return Boolean(room?.dmKey?.startsWith(routineRoomKey(ctx.agentId, "")));
}

/**
 * The conversation or message `given` names, by id, address, number or name. A message comes back whether or not the
 * call may read it: who reads one is the caller's to say (`originReadable` lets one more through).
 */
export async function conversationMeant(ctx: ToolContext, given: string, can: Readable): Promise<Meant> {
  const text = pathOf(given.trim().replace(/^["'“”«»`]+|["'“”«»`]+$/g, ""));
  const place = PLACE.exec(text);
  const ours = place?.[1]?.toLowerCase() === ctx.orgId.toLowerCase();
  const id = messageIdOf(text, ctx.orgId) ?? (ours && UUID.test(place?.[2] ?? "") ? (place?.[2] as string) : null);
  if (id) return byId(ctx, id, can);
  // An address of another workspace, or of a page that is no conversation.
  if (/^(?:https?:\/)?\//i.test(text) && !ours) return { told: `${NOTHING}.`, isError: true };
  return byName(ctx, ours ? `#${place?.[2]}` : text, can);
}

async function byId(ctx: ToolContext, id: string, can: Readable): Promise<Meant> {
  const [message] = await describeMessages(ctx.db, ctx.orgId, [id]);
  if (message) return { message };
  if (can.channels.includes(id)) return { channelId: id, threadId: null };
  return (await taskTalk(ctx, { id }, can)) ?? { told: NOTHING_BY_ID, isError: true };
}

async function byName(ctx: ToolContext, given: string, can: Readable): Promise<Meant> {
  const name = given.replace(/^#/, "").trim();
  const open = await channelsOf(ctx, can.channels);
  const nameLower = name.toLowerCase();
  const givenWords = wordsOf(name);
  const givenJoined = givenWords.join("-");
  // "@ana" is someone, never a channel.
  if (!given.startsWith("@")) {
    const exact = open.find((c) => c.name === nameLower);
    if (exact) return { channelId: exact.id, threadId: null };
    const number = TASK.exec(given)?.[1];
    const task = number ? await taskTalk(ctx, { number: Number(number) }, can) : null;
    if (task) return task;
    const same = open.filter((c) => joined(c.name) === givenJoined);
    if (same.length === 1 && same[0]) return { channelId: same[0].id, threadId: null };
  }
  const dm = await dmWith(ctx, name, can);
  if (dm) return { channelId: dm, threadId: null };
  const near = given.startsWith("@") ? [] : open.filter((c) => oneSlipWords(c.name, givenWords));
  if (near.length === 1 && near[0]) {
    return {
      channelId: near[0].id,
      threadId: null,
      note: `No #${said(name)} that you can read: this is #${near[0].name}, the nearest name.`,
    };
  }
  const givenLetters = givenWords.join("").slice(0, 40);
  // A private channel is named only to the one person who reads it (the right hand in their DM); an isolated one never.
  const named = open
    .filter((c) => can.reader !== null || c.id === ctx.channelId || (c.visibility === "public" && !c.isolated))
    .map((c) => ({ name: c.name, near: nearnessWords(c.name, givenWords, givenLetters) }))
    .sort((a, b) => b.near - a.near || a.name.localeCompare(b.name));
  const list = named.slice(0, NAMED).map((c) => `#${c.name}`);
  const more = named.length > NAMED ? ` and ${named.length - NAMED} more` : "";
  const those = list.length ? ` Channels you can read, the nearest name first: ${list.join(", ")}${more}.` : "";
  return {
    told: `${NOTHING}: "${said(given)}".${those} search_context finds where something was said.`,
    isError: true,
  };
}

/** What the call gave, as its answer repeats it: one short line. */
const said = (given: string) => cutText(given.replace(/\s+/g, " "), 80);

/** The workspace's readable channels by name, without the rooms that aren't one. */
async function channelsOf(ctx: ToolContext, readableIds: readonly string[]) {
  if (readableIds.length === 0) return [];
  const rows = await ctx.db
    .select({
      id: channels.id,
      name: channels.name,
      visibility: channels.visibility,
      isolated: channels.isolated,
      dmKey: channels.dmKey,
    })
    .from(channels)
    .where(
      and(
        eq(channels.orgId, ctx.orgId),
        inArray(channels.id, [...readableIds]),
        eq(channels.kind, "channel"),
        isNull(channels.archivedAt),
      ),
    );
  return rows.filter((c) => !isRoutineRoomKey(c.dmKey));
}

/**
 * Where a task the agent sees is talked about: the thread it holds or its own room, which whoever sees the task reads
 * (ADR 0145). Its room opens only where everyone who reads this conversation sees the task (`nameableIn`), as what is
 * read here is said here. Null for a task the agent doesn't see.
 */
async function taskTalk(
  ctx: ToolContext,
  which: { id: string } | { number: number },
  can: Readable,
): Promise<Meant | null> {
  // As list_issues reads them: the right hand in a person's DM sees that person's.
  const actor = can.reader
    ? { type: "person" as const, userId: can.reader }
    : { type: "agent" as const, agentId: ctx.agentId, channelId: ctx.channelId, runId: ctx.runId };
  const task = await getIssue(ctx.db, actor, ctx.orgId, which).catch((error) => {
    if (error instanceof NotFoundError) return null;
    throw error;
  });
  if (!task) return null;
  const at = task.conversation;
  const shows = `list_issues with issue "${task.number}" shows the task.`;
  if (!at) return { told: `Task #${task.number} has no conversation yet: ${shows}`, isError: false };
  const open =
    can.channels.includes(at.channelId) ||
    ((await isTaskRoom(ctx, at.channelId)) && (await nameableIn(ctx.db, ctx.channelId, task)));
  if (!open) {
    return {
      told: `Task #${task.number}'s conversation isn't open to everyone who reads this one: ${shows}`,
      isError: true,
    };
  }
  return { channelId: at.channelId, threadId: at.rootId };
}

async function isTaskRoom(ctx: ToolContext, channelId: string) {
  const [room] = await ctx.db
    .select({ kind: channels.kind })
    .from(channels)
    .where(and(eq(channels.orgId, ctx.orgId), eq(channels.id, channelId)));
  return room?.kind === "task";
}

/**
 * The DM the call may read with the person or agent called `given` (name, handle or first name): this agent's own, or
 * the reader's. Two people it could be, both within reach, are nobody.
 */
async function dmWith(ctx: ToolContext, given: string, can: Readable): Promise<string | null> {
  if (can.channels.length === 0) return null;
  const want = normalOf(given).replace(DM_WORDS, "").replace(/^@/, "").trim();
  if (want.length < 2) return null;
  const [team, members] = await Promise.all([loadTeam(ctx.db, ctx.orgId), listMembers(ctx.db, ctx.orgId)]);
  const called = (...names: (string | null | undefined)[]) => names.some((n) => n && normalOf(n) === want);
  const reader = can.reader;
  const keys = new Map<string, string>();
  for (const m of members) {
    if (!called(m.name, m.handle, m.name?.split(" ")[0])) continue;
    keys.set(personAgentDmKey(m.userId, ctx.agentId), m.userId);
    if (reader && reader !== m.userId) keys.set(peopleDmKey(m.userId, reader), m.userId);
  }
  for (const a of team) {
    if (a.id === ctx.agentId || !called(a.name, a.handle)) continue;
    if (reader) keys.set(personAgentDmKey(reader, a.id), a.id);
    keys.set(agentDmKey(a.id, ctx.agentId), a.id);
  }
  if (keys.size === 0) return null;
  const dms = await ctx.db
    .select({ id: channels.id, dmKey: channels.dmKey })
    .from(channels)
    .where(and(eq(channels.orgId, ctx.orgId), inArray(channels.dmKey, [...keys.keys()]), isNull(channels.archivedAt)));
  const readableIds = new Set(can.channels);
  const readable = new Map(dms.filter((dm) => readableIds.has(dm.id)).map((dm) => [dm.dmKey, dm.id]));
  // The reader's own with an agent comes before the one the two agents keep.
  const found = new Map<string, string>();
  for (const [key, who] of keys) {
    const dm = readable.get(key);
    if (dm && !found.has(who)) found.set(who, dm);
  }
  return found.size === 1 ? ([...found.values()][0] ?? null) : null;
}

const wordsOf = (name: string) =>
  normalOf(name)
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
/** "Lançamento Acme", "lancamento_acme" and "lancamento-acme" are one name. */
const joined = (name: string) => wordsOf(name).join("-");

function oneSlipWords(name: string, b: readonly string[]): boolean {
  const a = wordsOf(name);
  if (a.length !== b.length) return false;
  const off = a.flatMap((word, i) => (word === b[i] ? [] : [[word, b[i] as string] as const]));
  const [pair] = off;
  if (!pair || off.length > 1) return false;
  const [x, y] = pair;
  const short = Math.min(x.length, y.length);
  if (short < 5 || /\d/.test(x + y)) return false;
  return editDistance(x.slice(0, 40), y.slice(0, 40)) <= (short >= 10 ? 2 : 1);
}

/** The same name but for one slip in one long word: a digit or a short word that differs is another place. */
export function oneSlip(name: string, given: string): boolean {
  return oneSlipWords(name, wordsOf(given));
}

/** How near a channel's name is to the one given: words in common first, then the letters. */
function nearnessWords(name: string, b: readonly string[], y: string): number {
  const a = wordsOf(name);
  const shared = b.filter((w) =>
    a.some((x) => x === w || (Math.min(x.length, w.length) >= 4 && (x.startsWith(w) || w.startsWith(x)))),
  ).length;
  const x = a.join("").slice(0, 40);
  return shared + 1 - editDistance(x, y) / Math.max(x.length, y.length, 1);
}
