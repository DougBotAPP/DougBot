import { isUuid } from "@dougbot/adapters";
import { and, asc, type Executor, eq, gt, inArray, isNull, or, schema } from "@dougbot/db";
import { cutMarked, cutText } from "./format";
import { shownTarget } from "./team-actions";
import { HARNESS_PREFIX } from "./tools/directory";

const { agentRunSteps, artifacts, teamActions } = schema;

/**
 * Proof on delivery (docs/adr/doug-0040-proof-on-delivery.md): what a run really delivered, read from what it did (its
 * steps and its team actions), never from its words. It rides on the reply as `meta.proof`, one quiet line of chips
 * under it, and the turn-end judge reads it as evidence for what the reply claims (`continuationVerdict`).
 *
 * - `file`: a Drive file it saved or changed (`ref` the artifact's id).
 * - `image`: a screenshot it shared (`*_screenshot` with `share`), the same.
 * - `task`: a task it created or changed (`ref` its number).
 * - `link`: a page out there it made or changed: a pull request, a page a connector answered with (`ref` the URL,
 *   never its query or fragment).
 * - `action`: an outside action with no page to open (an email sent, a branch pushed, a session opened in the
 *   person's browser): `label` alone.
 */
export type ProofKind = "file" | "image" | "task" | "link" | "action";

export interface ProofItem {
  kind: ProofKind;
  label: string;
  ref?: string;
}

/** The most items one message keeps; the apps show what fits in one line and "+N". */
export const PROOF_MAX = 6;

/** Where a message's proof read up to (`Transcript.proof`): the last step and the last team action read. */
export interface ProofMark {
  seq: number;
  action: string | null;
  /** The run's executed calls (`Transcript.executedCalls`) when it was read: none since, nothing to read. */
  calls?: number;
}

/** A tool's result step, as `proofOf` reads it. */
export interface ProofStep {
  name: string;
  isError?: boolean;
  external?: boolean;
  content?: unknown;
  data?: Record<string, unknown> | null;
}

/** A team action (ADR 0064), as `proofOf` reads it. */
export interface ProofAction {
  tool: string;
  targets: string[];
}

const LABEL_CHARS = 80;
const cut = (s: string) => cutMarked(s, LABEL_CHARS);

/** A connector call that makes or changes something: only its answer's page is proof of it. */
const WRITES =
  /(^|_)(create|update|send|post|add|comment|publish|upload|merge|edit|insert|append|reply|share)(?=_|[A-Z]|$|s_|s$)/;
/** The fields a service names its page with (GitHub, GitLab, Google Drive, Notion, Slack, Trello…): never `url`. */
const PAGE_FIELD =
  /"(html_url|htmlUrl|web_url|webUrl|webViewLink|permalink|shortUrl|shortLink)"\s*:\s*"(https:\/\/[^"\s]+)"/;

/** An https page without its query and fragment (a signed link or a token rides there), or null. */
export function proofUrl(raw: string): string | null {
  try {
    const u = new URL(raw);
    if (u.protocol !== "https:" || u.username || u.password) return null;
    return `${u.origin}${u.pathname.replace(/\/+$/, "")}`;
  } catch {
    return null;
  }
}

const urlLabel = (url: string) => cut(url.replace(/^https:\/\/(www\.)?/, ""));

/** A team action's target as an item: a page to open where it has one. */
function targetItem(target: string): ProofItem | null {
  const github = /^github:([\w.-]+\/[\w.-]+)([#@])(.+)$/.exec(target);
  if (github) {
    const [, repo, sep, rest] = github as unknown as [string, string, string, string];
    const path = sep === "#" ? `issues/${rest}` : `tree/${rest}`;
    return {
      kind: "link",
      label: cut(`${repo.split("/")[1]}${sep}${rest}`),
      ref: `https://github.com/${repo}/${path}`,
    };
  }
  if (target.startsWith("url:")) {
    const url = proofUrl(`https://${target.slice(4)}`);
    return url ? { kind: "link", label: urlLabel(url), ref: url } : null;
  }
  const shown = shownTarget(target);
  return shown ? { kind: "action", label: cut(shown) } : null;
}

/**
 * The proof in a run's result steps and team actions, in order of what people most want to open (files, screenshots,
 * tasks, pages, the rest), one item per thing, at most `PROOF_MAX`. Pure: `runProof` reads the rows.
 */
export function proofOf(steps: ProofStep[], actions: ProofAction[] = [], max = PROOF_MAX): ProofItem[] {
  const found: ProofItem[] = [];
  for (const step of steps) {
    if (step.isError) continue;
    const name = step.name.replace(HARNESS_PREFIX, "");
    const data = step.data ?? {};
    const artifact = data.artifact as { id?: unknown; title?: unknown } | undefined;
    if (artifact && typeof artifact.id === "string") {
      const shot = /_screenshot$/.test(name);
      found.push({
        kind: shot ? "image" : "file",
        label: shot ? "" : cut(typeof artifact.title === "string" ? artifact.title : ""),
        ref: artifact.id,
      });
    }
    // Sessions opened in the person's browser (doug-0079, addendum 2026-12-11): each an action, its agent and its task.
    if (Array.isArray(data.sessionsOpened)) {
      for (const s of data.sessionsOpened as { agent?: unknown; task?: unknown }[]) {
        if (typeof s?.agent === "string" && typeof s.task === "string")
          found.push({ kind: "action", label: cut(`${s.agent}: ${s.task}`) });
      }
    }
    const issue = data.issue as { number?: unknown } | undefined;
    if (issue && typeof issue.number === "number")
      found.push({ kind: "task", label: `#${issue.number}`, ref: String(issue.number) });
    if (step.external && WRITES.test(name) && typeof step.content === "string") {
      const page = PAGE_FIELD.exec(step.content);
      const url = page?.[2] ? proofUrl(page[2]) : null;
      if (url) found.push({ kind: "link", label: urlLabel(url), ref: url });
    }
  }
  for (const action of actions) {
    for (const target of action.targets) {
      const item = targetItem(target);
      if (item) found.push(item);
    }
  }
  const order: ProofKind[] = ["file", "image", "task", "link", "action"];
  const seen = new Set<string>();
  return found
    .filter((item) => {
      const key = `${item.kind}:${item.ref ?? item.label}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind))
    .slice(0, max);
}

type RunKey = { orgId: string; id: string };
type Delivery = RunKey & { channelId: string };

function toolSteps(db: Executor, run: RunKey, kind: "both" | "results", since?: ProofMark | null) {
  return db
    .select({ seq: agentRunSteps.seq, kind: agentRunSteps.kind, data: agentRunSteps.data })
    .from(agentRunSteps)
    .where(
      and(
        eq(agentRunSteps.orgId, run.orgId),
        eq(agentRunSteps.runId, run.id),
        kind === "both"
          ? inArray(agentRunSteps.kind, ["tool_call", "tool_result"])
          : eq(agentRunSteps.kind, "tool_result"),
        since ? gt(agentRunSteps.seq, since.seq) : undefined,
      ),
    )
    .orderBy(asc(agentRunSteps.seq));
}

/** The judge considers exactly the tool results it saw when counting progress. Check file access and team
 * actions only if it asks for proof. Posting the actual reply always reads fresh rows in its own transaction. */
export async function readRunTools(db: Executor, { orgId, id }: RunKey) {
  const steps = await toolSteps(db, { orgId, id }, "both");
  return {
    steps,
    proof: (channelId: string) =>
      deliveryProof(
        db,
        { orgId, id, channelId },
        null,
        steps.filter((s) => s.kind === "tool_result"),
      ),
  };
}

/**
 * The proof of a run since `since` (none: from its start), with where it read up to. A file shows only when the
 * people of `channelId` see it (`filesOfRun`'s rule: its conversation's or the Drive's at large), and only while it
 * is in the Drive: a block or a poll is in the chat already, a file in the trash proves nothing.
 */
export function runProof(
  db: Executor,
  run: Delivery,
  since: ProofMark | null = null,
): Promise<{ items: ProofItem[]; mark: ProofMark }> {
  return deliveryProof(db, run, since);
}

async function deliveryProof(
  db: Executor,
  run: Delivery,
  since: ProofMark | null,
  results?: Awaited<ReturnType<typeof toolSteps>>,
) {
  const [steps, actions] = await Promise.all([
    results ?? toolSteps(db, run, "results", since),
    db
      .select({ id: teamActions.id, tool: teamActions.tool, targets: teamActions.targets })
      .from(teamActions)
      .where(
        and(
          eq(teamActions.orgId, run.orgId),
          eq(teamActions.runId, run.id),
          ...(since?.action ? [gt(teamActions.id, since.action)] : []),
        ),
      )
      .orderBy(asc(teamActions.id)),
  ]);
  const mark: ProofMark = {
    seq: steps.at(-1)?.seq ?? since?.seq ?? 0,
    action: actions.at(-1)?.id ?? since?.action ?? null,
  };
  const isFile = (i: ProofItem) => i.kind === "file" || i.kind === "image";
  const items = proofOf(
    steps.map(({ data: d }) => ({
      name: typeof d.name === "string" ? d.name : "",
      isError: d.isError === true,
      external: d.external === true,
      content: d.content,
      data: (d.data as Record<string, unknown> | undefined) ?? null,
    })),
    actions,
    // Cut after the files people here can't see are out (below), never before: a hidden one takes no visible one's place.
    Number.POSITIVE_INFINITY,
  );
  // A connector's artifact id may be empty or not a Drive UUID. Reject it before the query can abort the post.
  const ids = items
    .filter(isFile)
    .map((i) => i.ref)
    .filter(isUuid);
  if (!ids.length) return { items: items.filter((i) => !isFile(i)).slice(0, PROOF_MAX), mark };
  const seen = new Set(
    (
      await db
        .select({ id: artifacts.id })
        .from(artifacts)
        .where(
          and(
            eq(artifacts.orgId, run.orgId),
            inArray(artifacts.id, ids),
            isNull(artifacts.deletedAt),
            eq(artifacts.inDrive, true),
            or(isNull(artifacts.channelId), eq(artifacts.channelId, run.channelId)),
          ),
        )
    ).map((r) => r.id),
  );
  return {
    items: items.filter((i) => !isFile(i) || seen.has(i.ref ?? "")).slice(0, PROOF_MAX),
    mark,
  };
}

/**
 * Batched variant of `runProof(db, run, null)` across multiple runs (used by `syncLiveActivities` to avoid N+1
 * queries). Preserves exact per-run visibility rules (`artifacts` in Drive, same org, workspace-wide or same channel).
 */
export async function runProofsBatch(db: Executor, runs: readonly Delivery[]): Promise<Map<string, ProofItem[]>> {
  const out = new Map<string, ProofItem[]>();
  if (runs.length === 0) return out;
  const unique = new Map<string, Delivery>();
  for (const r of runs) unique.set(r.id, r);
  const list = [...unique.values()];
  const orgIds = [...new Set(list.map((r) => r.orgId))];
  const runIds = list.map((r) => r.id);

  const [steps, actions] = await Promise.all([
    db
      .select({
        orgId: agentRunSteps.orgId,
        runId: agentRunSteps.runId,
        seq: agentRunSteps.seq,
        data: agentRunSteps.data,
      })
      .from(agentRunSteps)
      .where(
        and(
          inArray(agentRunSteps.orgId, orgIds),
          inArray(agentRunSteps.runId, runIds),
          eq(agentRunSteps.kind, "tool_result"),
        ),
      )
      .orderBy(asc(agentRunSteps.runId), asc(agentRunSteps.seq)),
    db
      .select({
        orgId: teamActions.orgId,
        runId: teamActions.runId,
        id: teamActions.id,
        tool: teamActions.tool,
        targets: teamActions.targets,
      })
      .from(teamActions)
      .where(and(inArray(teamActions.orgId, orgIds), inArray(teamActions.runId, runIds)))
      .orderBy(asc(teamActions.runId), asc(teamActions.id)),
  ]);

  const stepsByRun = new Map<string, ProofStep[]>();
  for (const s of steps) {
    const key = `${s.orgId}:${s.runId}`;
    const d = s.data;
    const entry: ProofStep = {
      name: typeof d.name === "string" ? d.name : "",
      isError: d.isError === true,
      external: d.external === true,
      content: d.content,
      data: (d.data as Record<string, unknown> | undefined) ?? null,
    };
    const arr = stepsByRun.get(key);
    if (arr) arr.push(entry);
    else stepsByRun.set(key, [entry]);
  }
  const actionsByRun = new Map<string, ProofAction[]>();
  for (const a of actions) {
    const key = `${a.orgId}:${a.runId}`;
    const arr = actionsByRun.get(key);
    if (arr) arr.push(a);
    else actionsByRun.set(key, [a]);
  }

  const isFile = (i: ProofItem) => i.kind === "file" || i.kind === "image";
  const rawByRun = new Map<string, ProofItem[]>();
  const fileIds = new Set<string>();
  const fileOrgIds = new Set<string>();
  for (const r of list) {
    const key = `${r.orgId}:${r.id}`;
    const items = proofOf(stepsByRun.get(key) ?? [], actionsByRun.get(key) ?? [], Number.POSITIVE_INFINITY);
    rawByRun.set(r.id, items);
    for (const item of items) {
      if (isFile(item) && isUuid(item.ref)) {
        fileIds.add(item.ref);
        fileOrgIds.add(r.orgId);
      }
    }
  }

  const visibleArtifacts = new Map<string, string | null>();
  if (fileIds.size > 0) {
    const artRows = await db
      .select({ id: artifacts.id, orgId: artifacts.orgId, channelId: artifacts.channelId })
      .from(artifacts)
      .where(
        and(
          inArray(artifacts.orgId, [...fileOrgIds]),
          inArray(artifacts.id, [...fileIds]),
          isNull(artifacts.deletedAt),
          eq(artifacts.inDrive, true),
        ),
      );
    for (const a of artRows) visibleArtifacts.set(`${a.orgId}:${a.id}`, a.channelId);
  }

  for (const r of list) {
    const items = rawByRun.get(r.id) ?? [];
    out.set(
      r.id,
      items
        .filter((i) => {
          if (!isFile(i)) return true;
          const ref = i.ref ?? "";
          if (!visibleArtifacts.has(`${r.orgId}:${ref}`)) return false;
          const artChannelId = visibleArtifacts.get(`${r.orgId}:${ref}`);
          return artChannelId === null || artChannelId === r.channelId;
        })
        .slice(0, PROOF_MAX),
    );
  }
  return out;
}

/** The proof as the turn-end judge reads it: one short line per item. */
export const proofLines = (items: ProofItem[]): string[] =>
  items.map((i) => (i.kind === "image" ? "screenshot shared in the chat" : `${i.kind}: ${i.label}`));

/** The longest a step's result line may be (`stepResult`): a short line under the step's title. */
export const STEP_RESULT_CHARS = 40;

/** One line of plain text: control characters out, spaces collapsed, cut at `max` with "…". */
function oneLine(text: string, max = STEP_RESULT_CHARS): string | null {
  const line = text.replace(/[\p{Cc}\s]+/gu, " ").trim();
  if (!line) return null;
  return line.length > max ? `${cutText(line, max - 1).trimEnd()}…` : line;
}

/**
 * A step's result in a few words, the line under its title in the agent's pane (docs/adr/doug-0055-redesign-vidro.md:
 * "Li os posts da semana" over "18 posts em 3 clientes"). From what the engine already holds of the call, never its
 * raw output: what the step delivered by `proofOf`'s reading (a file's title, a task's number, a page), else null (the
 * pane keeps the app's name). The counts of a tool that did work come apart, as `stepOutcome`, for the apps to word. A
 * failed call has neither. Plain text, one line, at most `STEP_RESULT_CHARS`.
 */
export function stepResult(step: ProofStep): string | null {
  if (step.isError) return null;
  const [proved] = proofOf([step], [], 1);
  return proved?.label ? oneLine(proved.label) : null;
}
