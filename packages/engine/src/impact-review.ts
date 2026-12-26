import { and, type Database, desc, eq, gte, ilike, isNull, or, schema } from "@dougbot/db";
import { IMPACT_LIMITS, parseBlockSpec } from "@dougbot/ui/blocks/spec";
import { type ArtifactActor, type ArtifactDeps, getArtifact, listArtifacts, listArtifactVersions } from "./artifacts";
import { runPerson } from "./authority";
import { requireChannelAccess } from "./channels";
import { ValidationError } from "./errors";
import { cutText } from "./format";
import { selectOneMessagePruned } from "./message-partition-query";
import { routineSeer } from "./routines";
import { TEAM_ACTION_WINDOW_MS } from "./team-actions";
import type { ToolContext, ToolDefinition, ToolSource } from "./tools/types";
import { personCardPlace } from "./works";

/**
 * The server side of the impact parts of a live block (ADR 0113, `packages/ui/src/blocks/impact-review.ts`):
 * - `groundImpactBlock` checks every file, schedule, sent action and message a part names before the block is shown,
 *   against what the person behind the run (or, with nobody, the conversation) may see, and writes what is true of
 *   each: a use's status (a draft, a file, a schedule with its next time, something already sent), whether an art is
 *   still a draft, a file's latest version. An agent can't show a use it can't reach, or call sent work unsent.
 * - `trace_change` is the agent's own search for where an old value (a price, a time) is still used: the files, the
 *   schedules and what was sent in the last 30 days, each with the words around the value, so another event that
 *   only shares it is told apart before anything is proposed.
 */

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const IMPACT_TYPES = new Set(["impact_review", "art_xray", "version_restore"]);

/** Every raw part of a spec, nested ones too, as the agent sent them (so the server can write into them). */
function rawParts(spec: unknown): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  const walk = (list: unknown) => {
    if (!Array.isArray(list)) return;
    for (const p of list) {
      if (!isObject(p)) continue;
      out.push(p);
      walk(p.parts);
    }
  };
  if (isObject(spec)) walk(spec.parts);
  return out;
}

/** Who reads what a block names: the person the run works for, else only the conversation itself. */
export interface ImpactReader {
  actor: ArtifactActor;
  orgId: string;
  channelId: string | null;
  personId: string | null;
}

async function seesChannel(deps: ArtifactDeps, reader: ImpactReader, channelId: string | null) {
  if (!channelId) return false;
  if (channelId === reader.channelId) return true;
  if (!reader.personId) return false;
  return requireChannelAccess(deps.db, reader.personId, reader.orgId, channelId).then(
    () => true,
    () => false,
  );
}

/** A file both the agent and its person may read, else null. */
async function readableFile(deps: ArtifactDeps, reader: ImpactReader, artifactId: string, version?: number) {
  const a = await getArtifact(deps, reader.actor, reader.orgId, artifactId, version).catch(() => null);
  if (!a) return null;
  if (reader.personId) {
    const person = await getArtifact(deps, { type: "person", userId: reader.personId }, reader.orgId, artifactId).catch(
      () => null,
    );
    if (!person) return null;
  }
  return a;
}

async function readableSchedule(deps: ArtifactDeps, reader: ImpactReader, routineId: string) {
  const [row] = await deps.db
    .select()
    .from(schema.routines)
    .where(
      and(
        eq(schema.routines.orgId, reader.orgId),
        eq(schema.routines.id, routineId),
        isNull(schema.routines.deletedAt),
      ),
    )
    .limit(1);
  if (!row) return null;
  if (reader.personId) return (await routineSeer(deps.db, reader.orgId, reader.personId))(row) ? row : null;
  return reader.actor.type === "agent" && row.agentId === reader.actor.agentId ? row : null;
}

async function readableSent(deps: ArtifactDeps, reader: ImpactReader, actionId: string) {
  const [row] = await deps.db
    .select()
    .from(schema.teamActions)
    .where(and(eq(schema.teamActions.orgId, reader.orgId), eq(schema.teamActions.id, actionId)))
    .limit(1);
  return row && (await seesChannel(deps, reader, row.channelId)) ? row : null;
}

async function readableMessage(deps: ArtifactDeps, reader: ImpactReader, messageId: string) {
  const row = await selectOneMessagePruned(messageId, (bound) =>
    deps.db
      .select({ id: schema.messages.id, channelId: schema.messages.channelId })
      .from(schema.messages)
      .where(
        and(
          eq(schema.messages.orgId, reader.orgId),
          eq(schema.messages.id, messageId),
          isNull(schema.messages.deletedAt),
          bound,
        ),
      )
      .limit(1),
  );
  return row && (await seesChannel(deps, reader, row.channelId)) ? row : null;
}

const refused = (what: string) =>
  new ValidationError(
    `${what}: it doesn't exist or this conversation can't see it. Name only what you found.`,
    "block.spec",
  );

/** Checks a reference and returns what is true of it: its status, title and when it goes or went out. */
async function groundRef(deps: ArtifactDeps, reader: ImpactReader, ref: unknown, at: string) {
  if (!isObject(ref)) return null;
  if (typeof ref.file === "string") {
    const version = typeof ref.version === "number" ? ref.version : undefined;
    const a = await readableFile(deps, reader, ref.file, version);
    if (!a) throw refused(`${at}.ref.file`);
    return { status: a.expiresAt ? "draft" : "file", title: a.title, at: undefined };
  }
  if (typeof ref.schedule === "string") {
    const r = await readableSchedule(deps, reader, ref.schedule);
    if (!r) throw refused(`${at}.ref.schedule`);
    return { status: "scheduled", title: r.name, at: r.active && r.nextRunAt ? r.nextRunAt.toISOString() : undefined };
  }
  if (typeof ref.sent === "string") {
    const s = await readableSent(deps, reader, ref.sent);
    if (!s) throw refused(`${at}.ref.sent`);
    return { status: "sent", title: s.summary, at: s.createdAt.toISOString() };
  }
  if (typeof ref.message === "string") {
    if (!(await readableMessage(deps, reader, ref.message))) throw refused(`${at}.ref.message`);
    return null;
  }
  return null;
}

/**
 * Checks what the impact parts name and writes what is true of it. Returns the spec to store; one without those parts
 * comes back as it was. Throws a `block.spec` error the agent reads and fixes.
 */
export async function groundImpactBlock(deps: ArtifactDeps, reader: ImpactReader, spec: unknown): Promise<unknown> {
  if (!rawParts(spec).some((p) => IMPACT_TYPES.has(String(p.type)))) return spec;
  const copy = structuredClone(spec) as Record<string, unknown>;
  for (const [i, p] of rawParts(copy).entries()) {
    const at = `parts[${i}]`;
    if (p.type === "impact_review") {
      for (const [j, item] of (Array.isArray(p.items) ? p.items : []).entries()) {
        if (!isObject(item)) continue;
        const found = await groundRef(deps, reader, item.ref, `${at}.items[${j}]`);
        if (!found) continue;
        // The status is the server's: sent work is never offered as a plain edit.
        item.status = found.status;
        if (found.at) item.at = found.at;
        else delete item.at;
      }
      for (const [j, kept] of (Array.isArray(p.kept) ? p.kept : []).entries())
        if (isObject(kept) && kept.ref !== undefined) await groundRef(deps, reader, kept.ref, `${at}.kept[${j}]`);
    }
    if (p.type === "art_xray" && typeof p.artifactId === "string") {
      const version = typeof p.version === "number" ? p.version : undefined;
      const a = await readableFile(deps, reader, p.artifactId, version);
      if (!a) throw refused(`${at}.artifactId`);
      p.version = a.version;
      // A Drive draft is a draft whatever the agent said; anything else is one unless the agent knows it went out.
      p.draft = a.expiresAt !== null || p.draft !== false;
      for (const [j, fact] of (Array.isArray(p.facts) ? p.facts : []).entries()) {
        if (!isObject(fact) || !Array.isArray(fact.evidence)) continue;
        for (const [k, e] of fact.evidence.entries())
          if (isObject(e)) await groundRef(deps, reader, e.ref, `${at}.facts[${j}].evidence[${k}]`);
      }
    }
    if (p.type === "version_restore" && typeof p.artifactId === "string") {
      const a = await readableFile(deps, reader, p.artifactId);
      if (!a) throw refused(`${at}.artifactId`);
      const versions = new Set(
        (await listArtifactVersions(deps, reader.actor, reader.orgId, a.id)).map((v) => v.version),
      );
      // The latest keeps everything but what is put back.
      p.current = a.version;
      for (const [j, d] of (Array.isArray(p.details) ? p.details : []).entries()) {
        if (!isObject(d)) continue;
        if (typeof d.from !== "number" || !versions.has(d.from) || d.from >= a.version)
          throw new ValidationError(
            `${at}.details[${j}].from: version ${String(d.from)} isn't an earlier version of this file (it has ${[...versions].join(", ")})`,
            "block.spec",
          );
      }
    }
  }
  // The parts still read as the apps will read them.
  parseBlockSpec(copy);
  return copy;
}

/** The words around `term` in `text`, so a use reads as this event's or another's. */
export function aroundTerm(text: string, term: string, width = 60): string | null {
  const at = text.toLocaleLowerCase().indexOf(term.toLocaleLowerCase());
  if (at < 0) return null;
  const start = Math.max(0, at - width);
  const end = Math.min(text.length, at + term.length + width);
  return `${start > 0 ? "…" : ""}${text.slice(start, end).replace(/\s+/g, " ").trim()}${end < text.length ? "…" : ""}`;
}

export const TRACE_CHANGE_TOOL = "trace_change";

/** What `trace_change` found, each with the id a block's `ref` takes. */
export interface TraceFound {
  files: { id: string; title: string; version: number; draft: boolean; snippet: string | null }[];
  schedules: { id: string; name: string; nextRunAt: string | null; active: boolean; snippet: string | null }[];
  sent: { id: string; summary: string; at: string; snippet: string | null }[];
}

/** Where `old` (or the event `about`) is still used, among what the reader may see. */
export async function traceChange(
  deps: ArtifactDeps,
  reader: ImpactReader,
  input: { old: string; about?: string; now?: Date },
): Promise<TraceFound> {
  const terms = [input.old, input.about].map((t) => t?.trim() ?? "").filter((t) => t.length >= 2);
  const like = (column: Parameters<typeof ilike>[0]) =>
    or(...terms.map((t) => ilike(column, `%${t.replace(/[%_\\]/g, "\\$&")}%`)));
  const filesById = new Map<string, TraceFound["files"][number]>();
  for (const q of terms) {
    const files = await listArtifacts(deps.db, reader.actor, reader.orgId, {
      q,
      requesterUserId: reader.personId,
      limit: 20,
    });
    for (const f of files)
      if (!filesById.has(f.id))
        filesById.set(f.id, {
          id: f.id,
          title: f.title,
          version: f.version,
          draft: f.expiresAt !== null,
          snippet: aroundTerm(f.title, input.old),
        });
  }
  const routineRows = await deps.db
    .select()
    .from(schema.routines)
    .where(
      and(eq(schema.routines.orgId, reader.orgId), isNull(schema.routines.deletedAt), like(schema.routines.prompt)),
    )
    .orderBy(desc(schema.routines.createdAt))
    .limit(40);
  const sees = reader.personId ? await routineSeer(deps.db, reader.orgId, reader.personId) : null;
  const schedules = routineRows
    .filter((r) => (sees ? sees(r) : reader.actor.type === "agent" && r.agentId === reader.actor.agentId))
    .slice(0, 12)
    .map((r) => ({
      id: r.id,
      name: r.name,
      nextRunAt: r.active && r.nextRunAt ? r.nextRunAt.toISOString() : null,
      active: r.active,
      snippet: aroundTerm(r.prompt, input.old) ?? aroundTerm(r.prompt, input.about ?? ""),
    }));
  const since = new Date((input.now ?? new Date()).getTime() - TEAM_ACTION_WINDOW_MS);
  const actionRows = await deps.db
    .select()
    .from(schema.teamActions)
    .where(
      and(
        eq(schema.teamActions.orgId, reader.orgId),
        gte(schema.teamActions.createdAt, since),
        like(schema.teamActions.summary),
      ),
    )
    .orderBy(desc(schema.teamActions.createdAt))
    .limit(40);
  const sent: TraceFound["sent"] = [];
  for (const a of actionRows) {
    if (sent.length >= 12) break;
    if (!(await seesChannel(deps, reader, a.channelId))) continue;
    sent.push({
      id: a.id,
      summary: cutText(a.summary, 120),
      at: a.createdAt.toISOString(),
      snippet: aroundTerm(a.summary, input.old),
    });
  }
  return { files: [...filesById.values()].slice(0, 12), schedules, sent };
}

/** The found uses as the agent reads them: ids it can put in a block's `ref`. */
export function traceText(found: TraceFound, old: string): string {
  const lines: string[] = [];
  const quote = (s: string | null) => (s ? ` — "${s}"` : "");
  if (found.files.length) {
    lines.push("Files (ref {file: id}):");
    for (const f of found.files)
      lines.push(`- ${f.title} [${f.id}] v${f.version}${f.draft ? " · draft" : ""}${quote(f.snippet)}`);
  }
  if (found.schedules.length) {
    lines.push("Schedules (ref {schedule: id}):");
    for (const s of found.schedules)
      lines.push(
        `- ${s.name} [${s.id}] ${s.nextRunAt ? `next ${s.nextRunAt}` : s.active ? "no next time" : "paused"}${quote(s.snippet)}`,
      );
  }
  if (found.sent.length) {
    lines.push("Already sent (ref {sent: id}; never edit these, only prepare a correction):");
    for (const s of found.sent) lines.push(`- ${s.summary} [${s.id}] at ${s.at}${quote(s.snippet)}`);
  }
  if (!lines.length)
    return `Nothing visible here still uses "${old}". Open the pictures yourself if a file's text can't be read (a poster), then say so.`;
  lines.push(
    "",
    `Read each one: a use that is another event at the same "${old}" goes in "kept" with why, never in "items". A picture's text isn't searched: open the files named after the event to check them.`,
    `Then show an impact_review block (show_block) with the uses as items, each with its ref. Change nothing until the person picks; for sent ones prepare a correction for approval, never send it.`,
  );
  return lines.join("\n");
}

const str = (v: unknown) => (typeof v === "string" ? v : "");

export function createImpactToolSource(deps: ArtifactDeps): ToolSource {
  const trace: ToolDefinition = {
    name: TRACE_CHANGE_TOOL,
    description:
      "After a price, time, date or address changes, find where the old value is still used before changing anything: files (and drafts), schedules (routines, one-off sends) and what was already sent in the last 30 days, with the words around it. Use it on your own whenever someone tells you a value changed. Then show an impact_review block so the person picks the adjustments.",
    scope: "drive:read",
    inputSchema: {
      type: "object",
      properties: {
        old: {
          type: "string",
          minLength: 1,
          maxLength: IMPACT_LIMITS.value,
          description: 'The old value ("14h", "R$ 39")',
        },
        new: { type: "string", maxLength: IMPACT_LIMITS.value, description: "The new value" },
        about: {
          type: "string",
          maxLength: IMPACT_LIMITS.title,
          description: 'The event or product it belongs to ("Oficina de coado"): finds files named after it too',
        },
      },
      required: ["old"],
      additionalProperties: false,
    },
    describe: (input) => ({ title: `Trace ${cutText(str(input.old), 30)} → ${cutText(str(input.new), 30)}` }),
    async execute(input, ctx) {
      const reader = await readerOf(deps.db, ctx);
      const old = str(input.old).trim();
      const found = await traceChange(deps, reader, { old, about: str(input.about).trim() || undefined });
      return { content: traceText(found, old), data: { traced: found } };
    },
  };
  return { name: "impact", tools: async () => [trace] };
}

/** The reader of a run: its agent in its conversation, and the person it works for. */
export async function readerOf(db: Database, ctx: ToolContext): Promise<ImpactReader> {
  const place = await personCardPlace(db, ctx);
  return {
    actor: {
      type: "agent",
      agentId: ctx.agentId,
      channelId: place.channelId,
      threadId: place.threadId,
      runId: ctx.runId,
    },
    orgId: ctx.orgId,
    channelId: place.channelId,
    personId: await runPerson(db, ctx.orgId, ctx.runId),
  };
}
