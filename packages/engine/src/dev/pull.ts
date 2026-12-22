import type { PubSub } from "@dougbot/adapters";
import { and, type Database, eq, isNull, or, schema, sql } from "@dougbot/db";
import { getAgent } from "../agents";
import { canTalkTo, speakerOf, talkError } from "../audience";
import { ConflictError, NotFoundError, ValidationError } from "../errors";
import { cutText, cutTextEnd, pgSafeText } from "../format";
import { branchPath } from "../git/branches";
import { parseRepo } from "../git/repos";
import { signatureLine, signedBody } from "../git/signature";
import {
  latestPlan,
  MISSION_LIMITS,
  type MissionRow,
  postMissionMessage,
  publishMissionEvent,
  recordMissionEvent,
  requireOpen,
  sendMissionMessage,
} from "../missions";
import { requirePermission } from "../organizations";
import { untrustedBlock } from "../untrusted";
import { type DevDeps, devActor, devBusy, devMission, readChanges, syncBranch } from "./folder";
import {
  auditDev,
  type DevAct,
  type DevGitHub,
  DevGitHubError,
  type DevGitHubMiss,
  devAbilities,
  devGitHub,
  githubConnection,
  githubRefusal,
} from "./github";

const { githubAppInstallations, githubItems, missions } = schema;

/**
 * A mission's branch on GitHub (docs/adr/doug-0217-dev-area.md): its pull request, checks, reviews, conflicts and
 * previews in one read, and what a person does about them from the DEV area. A merge is the person's own decision,
 * pressed on the exact commit they were shown: GitHub refuses it when the branch moved since.
 */

export type DevCheckStatus = "queued" | "running" | "passed" | "failed" | "skipped" | "canceled";

export interface DevCheck {
  /** A check run's id, or `status:<context>` for an older commit status. */
  id: string;
  name: string;
  status: DevCheckStatus;
  /** What its service said in a line. */
  summary: string | null;
  url: string | null;
  startedAt: string | null;
  completedAt: string | null;
  /** It ran on GitHub Actions: its log can be read and it can run again from here. */
  actions: boolean;
}

export interface DevReview {
  id: number;
  login: string;
  state: "approved" | "changes_requested" | "commented" | "dismissed";
  body: string;
  url: string;
  at: string;
}

/** A comment on a line of the pull request. */
export interface DevComment {
  id: number;
  login: string;
  path: string;
  line: number | null;
  body: string;
  url: string;
  at: string;
}

/** Where the branch is published to look at (Vercel, Netlify, Cloudflare, Render…: GitHub's deployments). */
export interface DevPreview {
  name: string;
  url: string | null;
  state: "ready" | "building" | "failed";
}

export type DevMergeMethod = "squash" | "merge" | "rebase";

export interface DevPullRequest {
  number: number;
  url: string;
  title: string;
  state: "open" | "closed" | "merged";
  draft: boolean;
  author: string;
  headSha: string;
  baseBranch: string;
  /** What stands between it and the merge, as GitHub says; `checking` while GitHub still works it out. */
  merge: "ready" | "conflict" | "behind" | "blocked" | "checking";
  additions: number;
  deletions: number;
  files: number;
  commits: number;
  methods: DevMergeMethod[];
  reviews: DevReview[];
  comments: DevComment[];
}

export interface DevPullView {
  /** `ready`: GitHub answered. Else why there is nothing to show (`miss`). */
  state: "ready" | "no_branch" | "no_repo" | "no_github";
  miss: DevGitHubMiss | null;
  repo: string | null;
  branch: string | null;
  baseBranch: string | null;
  /** The branch's tip on GitHub; null until it is pushed. */
  remoteSha: string | null;
  /** The commits the branch has on GitHub past its base; null when GitHub didn't list them all. */
  remoteCommits: string[] | null;
  compareUrl: string | null;
  pull: DevPullRequest | null;
  checks: DevCheck[];
  previews: DevPreview[];
  /** What the mission's agent holds on GitHub: what the buttons may do. */
  can: Record<DevAct, boolean>;
}

const NOTHING: Record<DevAct, boolean> = {
  read: false,
  push: false,
  open: false,
  update: false,
  merge: false,
  rerun: false,
  issues: false,
};

const str = (v: unknown) => (typeof v === "string" ? v : "");
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const cut = (v: unknown, n: number) => cutText(pgSafeText(str(v)), n);
/** An address GitHub sent that the apps may open: https alone. */
const link = (v: unknown) => (/^https:\/\//i.test(str(v)) ? cut(v, 2000) : null);
const when = (v: unknown) => (v && !Number.isNaN(Date.parse(str(v))) ? str(v) : null);

const ACTIONS_JOB = /^https:\/\/github\.com\/[^/]+\/[^/]+\/actions\/runs\/\d+\/job\/(\d+)/;

interface CheckRun {
  id?: number;
  name?: string;
  status?: string;
  conclusion?: string | null;
  details_url?: string;
  html_url?: string;
  started_at?: string;
  completed_at?: string;
  output?: { title?: string | null; summary?: string | null };
  app?: { slug?: string };
}

const conclusionOf = (c: string | null | undefined): DevCheckStatus =>
  c === "success"
    ? "passed"
    : c === "skipped" || c === "neutral"
      ? "skipped"
      : c === "cancelled" || c === "stale"
        ? "canceled"
        : "failed";

export function checkOf(run: CheckRun): DevCheck {
  const done = run.status === "completed";
  const url = link(run.html_url) ?? link(run.details_url);
  return {
    id: String(run.id ?? ""),
    name: cut(run.name, 200),
    status: done ? conclusionOf(run.conclusion) : run.status === "in_progress" ? "running" : "queued",
    summary: cut(run.output?.title, 300) || null,
    url,
    startedAt: when(run.started_at),
    completedAt: done ? when(run.completed_at) : null,
    actions: run.app?.slug === "github-actions" && ACTIONS_JOB.test(str(run.details_url) || str(run.html_url)),
  };
}

/** The checks' one word, for a list: a failure is said before what still runs. */
export function checksWord(checks: readonly Pick<DevCheck, "status">[]): schema.MissionPull["checks"] {
  if (checks.some((c) => c.status === "failed")) return "failed";
  if (checks.some((c) => c.status === "running" || c.status === "queued")) return "running";
  return checks.some((c) => c.status === "passed") ? "passed" : "none";
}

async function readChecks(gh: DevGitHub, sha: string): Promise<DevCheck[]> {
  const [runs, status] = await Promise.all([
    gh.get<{ check_runs?: CheckRun[] }>(`/commits/${sha}/check-runs?per_page=100&filter=latest`),
    gh.get<{ statuses?: { context?: string; state?: string; description?: string; target_url?: string }[] }>(
      `/commits/${sha}/status?per_page=100`,
    ),
  ]);
  const old = (status?.statuses ?? []).map(
    (s): DevCheck => ({
      id: `status:${cut(s.context, 150)}`,
      name: cut(s.context, 200),
      status: s.state === "success" ? "passed" : s.state === "pending" ? "running" : "failed",
      summary: cut(s.description, 300) || null,
      url: link(s.target_url),
      startedAt: null,
      completedAt: null,
      actions: false,
    }),
  );
  return [...(runs?.check_runs ?? []).map(checkOf), ...old].filter((c) => c.name);
}

async function readPreviews(gh: DevGitHub, sha: string): Promise<DevPreview[]> {
  const list = await gh.get<{ id?: number; environment?: string }[]>(`/deployments?sha=${sha}&per_page=10`);
  if (!Array.isArray(list)) return [];
  const seen = new Set<string>();
  // Newest first: one environment deployed twice shows its last one.
  const latest = list.filter((d) => {
    const name = str(d.environment);
    if (!name || !d.id || seen.has(name)) return false;
    seen.add(name);
    return true;
  });
  return Promise.all(
    latest.slice(0, 4).map(async (d): Promise<DevPreview> => {
      const states = await gh.get<{ state?: string; environment_url?: string; target_url?: string }[]>(
        `/deployments/${d.id}/statuses?per_page=1`,
      );
      const last = Array.isArray(states) ? states[0] : undefined;
      const state = last?.state;
      return {
        name: cut(d.environment, 100),
        url: link(last?.environment_url),
        state: state === "success" ? "ready" : state === "failure" || state === "error" ? "failed" : "building",
      };
    }),
  );
}

interface RawPull {
  number?: number;
  html_url?: string;
  title?: string;
  state?: string;
  merged?: boolean;
  merged_at?: string | null;
  draft?: boolean;
  user?: { login?: string };
  head?: { sha?: string; ref?: string };
  base?: { ref?: string; repo?: RawRepo };
  mergeable?: boolean | null;
  mergeable_state?: string;
  additions?: number;
  deletions?: number;
  changed_files?: number;
  commits?: number;
}
interface RawRepo {
  allow_squash_merge?: boolean;
  allow_merge_commit?: boolean;
  allow_rebase_merge?: boolean;
}

const mergeWord = (p: RawPull): DevPullRequest["merge"] => {
  if (p.mergeable === false || p.mergeable_state === "dirty") return "conflict";
  if (p.mergeable == null || p.mergeable_state === "unknown") return "checking";
  if (p.mergeable_state === "behind") return "behind";
  return p.mergeable_state === "blocked" || p.mergeable_state === "draft" ? "blocked" : "ready";
};

const REVIEW_STATES: Record<string, DevReview["state"]> = {
  approved: "approved",
  changes_requested: "changes_requested",
  commented: "commented",
  dismissed: "dismissed",
};

async function readPull(gh: DevGitHub, number: number): Promise<DevPullRequest | null> {
  const [p, reviews, comments, repo] = await Promise.all([
    gh.get<RawPull>(`/pulls/${number}`),
    gh.get<
      {
        id?: number;
        user?: { login?: string };
        state?: string;
        body?: string;
        html_url?: string;
        submitted_at?: string;
      }[]
    >(`/pulls/${number}/reviews?per_page=100`),
    gh.get<
      {
        id?: number;
        user?: { login?: string };
        path?: string;
        line?: number | null;
        body?: string;
        html_url?: string;
        created_at?: string;
      }[]
    >(`/pulls/${number}/comments?per_page=100&sort=created&direction=desc`),
    gh.get<RawRepo>(""),
  ]);
  if (!p?.number || !p.head?.sha) return null;
  const allows = repo ?? p.base?.repo ?? {};
  // GitHub leaves the settings out for a token that can't write: then every way is offered and it says no itself.
  const methods = (
    [
      ["squash", allows.allow_squash_merge],
      ["merge", allows.allow_merge_commit],
      ["rebase", allows.allow_rebase_merge],
    ] as const
  ).flatMap(([m, on]) => (on === false ? [] : [m]));
  return {
    number: p.number,
    url: link(p.html_url) ?? `https://github.com/${gh.repo}/pull/${p.number}`,
    title: cut(p.title, 300),
    state: p.merged || p.merged_at ? "merged" : p.state === "closed" ? "closed" : "open",
    draft: p.draft === true,
    author: cut(p.user?.login, 100),
    headSha: p.head.sha,
    baseBranch: cut(p.base?.ref, 200),
    merge: mergeWord(p),
    additions: num(p.additions),
    deletions: num(p.deletions),
    files: num(p.changed_files),
    commits: num(p.commits),
    methods: methods.length ? methods : ["squash"],
    reviews: (Array.isArray(reviews) ? reviews : []).flatMap((r) => {
      const state = REVIEW_STATES[str(r.state).toLowerCase()];
      // Comments on lines come below by themselves; a review with no words adds nothing.
      if (!state || !r.id || (state === "commented" && !str(r.body).trim())) return [];
      return [
        {
          id: r.id,
          login: cut(r.user?.login, 100),
          state,
          body: cut(r.body, 4000),
          url: link(r.html_url) ?? "",
          at: when(r.submitted_at) ?? "",
        },
      ];
    }),
    comments: (Array.isArray(comments) ? comments : []).flatMap((c) =>
      c.id
        ? [
            {
              id: c.id,
              login: cut(c.user?.login, 100),
              path: cut(c.path, 1000),
              line: typeof c.line === "number" ? c.line : null,
              body: cut(c.body, 4000),
              url: link(c.html_url) ?? "",
              at: when(c.created_at) ?? "",
            },
          ]
        : [],
    ),
  };
}

/** The branch's pull request: the open one, else the last one it had. */
async function findPull(gh: DevGitHub, branch: string): Promise<number | null> {
  const owner = gh.repo.split("/")[0] ?? "";
  const list = await gh.get<{ number?: number; state?: string }[]>(
    `/pulls?head=${encodeURIComponent(`${owner}:${branch}`)}&state=all&sort=created&direction=desc&per_page=10`,
  );
  if (!Array.isArray(list)) return null;
  return (list.find((p) => p.state === "open") ?? list[0])?.number ?? null;
}

/** The repository of the mission's folder: as it was last read, else asked to the computer now. */
async function repoOf(deps: DevDeps, mission: MissionRow) {
  return mission.devRepo ?? (await readChanges(deps, mission)).changes?.repo ?? null;
}

/** Keeps what the lists show of the pull request, and tells the conversation when it changed. */
async function keepPull(deps: { db: Database; pubsub?: PubSub }, mission: MissionRow, pull: schema.MissionPull | null) {
  if (samePull(pull, mission.devPull)) return;
  mission.devPull = pull;
  await deps.db.update(missions).set({ devPull: pull }).where(eq(missions.id, mission.id));
  await publishMissionEvent(deps, mission, "pull");
}
/** jsonb gives keys back in an order of its own. */
const sorted = (p: schema.MissionPull | null) =>
  p && [p.number, p.title, p.url, p.state, p.draft, p.checks, p.merge ?? null];

const samePull = (a: schema.MissionPull | null, b: schema.MissionPull | null) =>
  JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));

const reads = new Map<string, Promise<DevPullView>>();

/** `GET …/dev/missions/{id}/pull`. People looking at the same mission share one read of GitHub. */
export async function getDevPull(deps: DevDeps, userId: string, orgId: string, missionId: string) {
  const { mission } = await devMission(deps, userId, orgId, missionId);
  const running = reads.get(mission.id);
  if (running) return running;
  const read = readView(deps, mission).finally(() => reads.delete(mission.id));
  reads.set(mission.id, read);
  return read;
}

async function readView(deps: DevDeps, mission: MissionRow): Promise<DevPullView> {
  const empty = {
    miss: null,
    repo: null,
    branch: mission.branch,
    baseBranch: mission.baseBranch,
    remoteSha: null,
    remoteCommits: null,
    compareUrl: null,
    pull: null,
    checks: [],
    previews: [],
    can: NOTHING,
  };
  if (!mission.branch) return { ...empty, state: "no_branch" };
  const repo = await repoOf(deps, mission);
  if (!repo) return { ...empty, state: "no_repo" };
  const db = deps.missions.db;
  const can = await devAbilities(db, mission.orgId, mission.agentId, await githubConnection(db, mission.orgId));
  let gh: DevGitHub;
  try {
    gh = await devGitHub(deps.github, mission, repo, "read");
  } catch (error) {
    if (!(error instanceof DevGitHubError)) throw error;
    return { ...empty, state: "no_github", miss: error.miss, repo, can };
  }
  const branch = mission.branch;
  const [ref, number] = await Promise.all([gh.call(`/branches/${branchPath(branch)}`), findPull(gh, branch)]);
  if (!ref || ref.status >= 500 || ref.status === 429) {
    return { ...empty, state: "no_github", miss: "unreachable", repo, can };
  }
  if (ref.status === 401 || ref.status === 403) return { ...empty, state: "no_github", miss: "no_access", repo, can };
  const tip = ref.ok ? ((await ref.json().catch(() => null)) as { commit?: { sha?: string } } | null) : null;
  const pull = number ? await readPull(gh, number) : null;
  const remoteSha = str(tip?.commit?.sha) || null;
  // A merged branch may be gone: its pull request still says which commit the checks ran on.
  const sha = pull?.headSha ?? remoteSha;
  const [checks, previews] = sha ? await Promise.all([readChecks(gh, sha), readPreviews(gh, sha)]) : [[], []];
  await keepPull(
    deps.missions,
    mission,
    pull && {
      number: pull.number,
      title: pull.title,
      url: pull.url,
      state: pull.state,
      draft: pull.draft,
      checks: checksWord(checks),
      merge: pull.merge,
    },
  );
  const against = pull?.baseBranch || mission.baseBranch;
  return {
    remoteCommits: remoteSha && against ? await commitsPast(gh, against, branch) : null,
    state: "ready",
    miss: null,
    repo: gh.repo,
    branch,
    baseBranch: against,
    remoteSha,
    compareUrl:
      remoteSha && against
        ? `https://github.com/${gh.repo}/compare/${branchPath(against)}...${branchPath(branch)}`
        : null,
    pull,
    checks,
    previews,
    can,
  };
}

/** What GitHub's branch holds past its base: a commit there needs no sending, even when GitHub went further. */
async function commitsPast(gh: DevGitHub, base: string, branch: string): Promise<string[] | null> {
  const got = await gh.get<{ total_commits?: number; commits?: { sha?: string }[] }>(
    `/compare/${branchPath(base)}...${branchPath(branch)}`,
  );
  const shas = (got?.commits ?? []).flatMap((c) => (typeof c.sha === "string" ? [c.sha] : []));
  return got && shas.length === got.total_commits ? shas : null;
}

/** The mission for a change on GitHub, its repository and GitHub as its agent holds it for `act`. */
async function forAct(deps: DevDeps, userId: string, orgId: string, missionId: string, act: DevAct) {
  const { mission } = await devActor(deps, userId, orgId, missionId);
  requireOpen(mission);
  if (!mission.branch) throw new ConflictError("This mission has no branch", "dev.no_branch");
  const repo = await repoOf(deps, mission);
  if (!repo) throw new ConflictError("This project isn't on GitHub", "dev.no_repo");
  return { mission, branch: mission.branch, repo, gh: await devGitHub(deps.github, mission, repo, act) };
}

/** A pull request's words when the person wrote none: what was asked, and the plan as it stands. */
async function pullBody(db: Database, mission: MissionRow) {
  const plan = await latestPlan(db, mission.id).catch(() => null);
  const items = (plan?.items ?? []).filter((i) => i.status !== "dropped");
  return [
    mission.goal,
    items.length ? items.map((i) => `- [${i.status === "done" ? "x" : " "}] ${i.title}`).join("\n") : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** `POST …/dev/missions/{id}/pull`: pushes what GitHub lacks and opens the pull request (the open one, when there is). */
export async function openDevPull(
  deps: DevDeps,
  userId: string,
  orgId: string,
  missionId: string,
  input: { title?: string | null; body?: string | null; draft?: boolean },
) {
  const { mission, branch, repo, gh } = await forAct(deps, userId, orgId, missionId, "open");
  const local = (await readChanges(deps, mission)).changes;
  if (local && local.commits.length === 0) {
    throw new ConflictError("There is no commit to propose yet", "dev.no_commits");
  }
  if (local && local.branch === branch) {
    const tip = await gh.get<{ commit?: { sha?: string } }>(`/branches/${branchPath(branch)}`);
    if (tip?.commit?.sha !== local.head) await syncBranch(deps, mission, "push", repo);
  }
  const db = deps.missions.db;
  const base = mission.baseBranch ?? (await gh.get<{ default_branch?: string }>(""))?.default_branch ?? "main";
  const title = cut((input.title ?? "").replace(/\s+/g, " ").trim(), 250) || mission.title;
  const words = cut(input.body?.trim(), 20_000) || (await pullBody(db, mission));
  const body = signedBody(words, await signatureLine(db, { orgId, agentId: mission.agentId }));
  const res = await gh.call("/pulls", {
    method: "POST",
    body: { title, head: branch, base, body, draft: input.draft === true },
  });
  let number: number | null = null;
  if (res?.ok) number = ((await res.json().catch(() => null)) as { number?: number } | null)?.number ?? null;
  else {
    // Opened meanwhile (the agent's own, or a second press): that one.
    number = res?.status === 422 ? await findPull(gh, branch) : null;
    if (!number) throw await githubRefusal(res);
  }
  if (number && res?.ok) {
    // What happens on it from here on (comments, reviews, the merge) reaches the agent in the mission's conversation.
    await db
      .insert(githubItems)
      .values({
        orgId,
        repo: repo.toLowerCase(),
        number,
        agentId: mission.agentId,
        authored: true,
        channelId: mission.channelId,
        threadId: mission.threadRootId,
        runId: null,
      })
      .onConflictDoNothing();
    await auditDev(db, mission, userId, "dev.pull_opened", { repo, number });
    await recordMissionEvent(db, mission, "dev_pull_opened", { by: userId, number });
  }
  await publishMissionEvent(deps.missions, mission, "pull");
  return getDevPull(deps, userId, orgId, missionId);
}

/** `POST …/dev/missions/{id}/pull/merge`: on the commit the person was shown, and no other. */
export async function mergeDevPull(
  deps: DevDeps,
  userId: string,
  orgId: string,
  missionId: string,
  input: { number: number; headSha: string; method: DevMergeMethod },
) {
  const { mission, branch, repo, gh } = await forAct(deps, userId, orgId, missionId, "merge");
  if ((await findPull(gh, branch)) !== input.number) {
    throw new ConflictError("This pull request isn't this mission's", "dev.stale");
  }
  const res = await gh.call(`/pulls/${input.number}/merge`, {
    method: "PUT",
    body: { sha: input.headSha, merge_method: input.method },
  });
  if (res?.status === 409) throw new ConflictError("The branch moved since it was shown", "dev.stale");
  if (!res?.ok) throw await githubRefusal(res);
  const db = deps.missions.db;
  await auditDev(db, mission, userId, "dev.pull_merged", {
    repo,
    number: input.number,
    method: input.method,
    sha: input.headSha,
  });
  await recordMissionEvent(db, mission, "dev_pull_merged", { by: userId, number: input.number });
  await publishMissionEvent(deps.missions, mission, "pull");
  return getDevPull(deps, userId, orgId, missionId);
}

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** `POST …/dev/missions/{id}/pull/update`: brings the base branch into the pull request, on GitHub and in the folder. */
export async function updateDevPull(
  deps: DevDeps,
  userId: string,
  orgId: string,
  missionId: string,
  input: { number: number; headSha: string },
  waitMs = 1000,
) {
  const { mission, branch, repo, gh } = await forAct(deps, userId, orgId, missionId, "update");
  if ((await findPull(gh, branch)) !== input.number) {
    throw new ConflictError("This pull request isn't this mission's", "dev.stale");
  }
  const res = await gh.call(`/pulls/${input.number}/update-branch`, {
    method: "PUT",
    body: { expected_head_sha: input.headSha },
  });
  if (!res?.ok) throw await githubRefusal(res);
  await auditDev(deps.missions.db, mission, userId, "dev.pull_updated", { repo, number: input.number });
  // GitHub does it in the background: the folder follows once the branch moved, unless the agent is writing there.
  for (let i = 0; i < 8; i++) {
    await pause(waitMs);
    const tip = await gh.get<{ commit?: { sha?: string } }>(`/branches/${branchPath(branch)}`);
    if (!tip?.commit?.sha || tip.commit.sha === input.headSha) continue;
    if (!(await devBusy(deps, mission))) await syncBranch(deps, mission, "pull", repo).catch(() => undefined);
    break;
  }
  await publishMissionEvent(deps.missions, mission, "pull");
  return getDevPull(deps, userId, orgId, missionId);
}

const LOG_LINES = 160;
const LOG_BYTES = 8_000_000;

const logLine = (line: string) =>
  line
    .replace(/^\uFEFF?\d{4}-\d\d-\d\dT[\d:.]+Z ?/, "")
    // biome-ignore lint/suspicious/noControlCharactersInRegex: terminal color codes
    .replace(/\u001b\[[0-9;]*[A-Za-z]/g, "");

/** Locate the annotation itself. Cleanup can repeat its text, or the message can contain color codes. */
function errorLine(raw: string) {
  for (let end = raw.length; end > 0; ) {
    const at = raw.lastIndexOf("##[error]", end - 1);
    if (at < 0) break;
    const start = at ? raw.lastIndexOf("\n", at - 1) + 1 : 0;
    if (logLine(raw.slice(start, at + "##[error]".length)).startsWith("##[error]")) return start;
    end = start;
  }
  return -1;
}

/** The last error and its context, or the end of the job. Only clean lines within reach of the excerpt. */
export function logExcerpt(raw: string, lines = LOG_LINES) {
  const error = errorLine(raw);
  let end = raw.length;
  if (error >= 0) {
    const stop = raw.indexOf("\n", error);
    if (stop >= 0) {
      end = stop;
      // Leave room for the error itself even in the smaller message sent to the agent.
      let context = 0;
      for (let i = stop + 1; i < raw.length && context < Math.min(3, lines - 1); ) {
        const next = raw.indexOf("\n", i);
        const until = next < 0 ? raw.length : next;
        if (until - stop > 2000) break;
        if (!/^##\[(?:endgroup|debug)\]/.test(logLine(raw.slice(i, until)))) context++;
        end = until;
        i = until + 1;
      }
    }
  }
  const out: string[] = [];
  let size = 0;
  while (end >= 0 && out.length < lines && size <= 24_000) {
    const start = end ? raw.lastIndexOf("\n", end - 1) + 1 : 0;
    const line = logLine(raw.slice(start, end).replace(/\r$/, ""));
    end = start - 1;
    if (/^##\[(?:endgroup|debug)\]/.test(line)) continue;
    const text = line.replace(/^##\[(?:group|error|warning|command)\]/, "");
    if (!out.length && !text.trim()) continue;
    out.push(text);
    size += text.length + 1;
  }
  return pgSafeText(cutTextEnd(out.reverse().join("\n"), 24_000));
}

async function readCheck(deps: DevDeps, gh: DevGitHub, id: string) {
  const run = /^\d{1,20}$/.test(id) ? await gh.get<CheckRun & { head_sha?: string }>(`/check-runs/${id}`) : null;
  if (!run) throw new NotFoundError("This check isn't on GitHub any more", "dev.check_gone");
  const check = checkOf(run);
  const job = ACTIONS_JOB.exec(str(run.details_url) || str(run.html_url))?.[1] ?? null;
  let log = "";
  if (check.actions && job) {
    const res = await gh.call(`/actions/jobs/${job}/logs`);
    // GitHub answers where the log is, signed by itself: our token never goes there.
    const at = res && res.status >= 300 && res.status < 400 ? link(res.headers.get("location")) : null;
    const file = at
      ? await deps.github.http.fetch(at, { signal: AbortSignal.timeout(20_000) }).catch(() => null)
      : res?.ok
        ? res
        : null;
    if (file?.ok) log = logExcerpt(cutTextEnd(await file.text(), LOG_BYTES));
  }
  if (!log) {
    const notes = await gh.get<{ path?: string; start_line?: number; message?: string }[]>(
      `/check-runs/${id}/annotations?per_page=30`,
    );
    log = cut(
      [
        str(run.output?.summary),
        ...(Array.isArray(notes) ? notes.map((n) => `${str(n.path)}:${num(n.start_line)} ${str(n.message)}`) : []),
      ]
        .filter((l) => l.trim())
        .join("\n"),
      24_000,
    );
  }
  return { check, job, log };
}

async function checkAt(deps: DevDeps, mission: MissionRow, id: string) {
  const repo = await repoOf(deps, mission);
  if (!repo) throw new ConflictError("This project isn't on GitHub", "dev.no_repo");
  return readCheck(deps, await devGitHub(deps.github, mission, repo, "read"), id);
}

/** `GET …/dev/missions/{id}/checks/{checkId}/log`. */
export async function getDevCheckLog(deps: DevDeps, userId: string, orgId: string, missionId: string, id: string) {
  const { mission } = await devMission(deps, userId, orgId, missionId);
  const { check, log } = await checkAt(deps, mission, id);
  return { check, log };
}

/** `POST …/dev/missions/{id}/checks/{checkId}/rerun`: that job again, on GitHub Actions. */
export async function rerunDevCheck(deps: DevDeps, userId: string, orgId: string, missionId: string, id: string) {
  const { mission, gh } = await forAct(deps, userId, orgId, missionId, "rerun");
  const run = /^\d{1,20}$/.test(id) ? await gh.get<CheckRun>(`/check-runs/${id}`) : null;
  // The token that runs a job again may not read checks: the job is then asked with the one that does.
  const job =
    ACTIONS_JOB.exec(str(run?.details_url) || str(run?.html_url))?.[1] ?? (await checkAt(deps, mission, id)).job;
  if (!job) throw new ConflictError("Only checks of GitHub Actions run again from here", "dev.check_no_rerun");
  const res = await gh.call(`/actions/jobs/${job}/rerun`, { method: "POST" });
  if (!res?.ok) throw await githubRefusal(res);
  await auditDev(deps.missions.db, mission, userId, "dev.check_rerun", { check: id });
  await publishMissionEvent(deps.missions, mission, "pull");
  return getDevPull(deps, userId, orgId, missionId);
}

/**
 * Before the agent is asked to fix a check, its folder takes the branch's commits GitHub has and it lacks (someone
 * pushed one, or GitHub updated the branch with the base): the server's own fast-forward, since the computer's
 * permissions may refuse the agent's `git pull`. Says what the agent must do itself when the folder can't follow.
 */
async function catchUp(deps: DevDeps, mission: MissionRow): Promise<string | null> {
  const repo = mission.branch ? await repoOf(deps, mission) : null;
  if (!repo || (await devBusy(deps, mission))) return null;
  try {
    await syncBranch(deps, mission, "pull", repo);
    return null;
  } catch (error) {
    if (error instanceof ConflictError && error.code === "dev.stale") {
      return "GitHub's branch has commits your folder lacks, and the folder has changes of its own: bring them in first.";
    }
    return null;
  }
}

/**
 * `POST …/dev/missions/{id}/checks/{checkId}/fix`: the failed check and its log go to the mission's agent, behind the
 * person who asked. The conversation shows one line; the log reaches the agent as outside text.
 */
export async function fixDevCheck(deps: DevDeps, userId: string, orgId: string, missionId: string, id: string) {
  const { mission } = await devActor(deps, userId, orgId, missionId);
  requireOpen(mission);
  const { check, log } = await checkAt(deps, mission, id);
  const behind = await catchUp(deps, mission);
  const head = `The check "${check.name.replace(/["\n]/g, " ")}" failed on this mission's branch (${mission.branch}). ${behind ? `${behind} ` : ""}Find out why, fix it in the mission's folder, run the same check there, then commit and push.`;
  const room = MISSION_LIMITS.sendText - head.length - 400;
  const out = await sendMissionMessage(
    deps.missions,
    userId,
    orgId,
    missionId,
    log ? `${head}\n\n${untrustedBlock("github check log", cutTextEnd(log, room), room)}` : head,
  );
  await postMissionMessage(deps.missions, mission, `Asked to fix the check ${check.name}`, {
    bodyCode: "dev_check_fix",
    bodyParams: { name: check.name },
  });
  return { delivered: out.delivered };
}

export interface DevIssue {
  number: number;
  title: string;
  body: string;
  url: string;
  labels: string[];
  login: string;
  updatedAt: string | null;
}

/**
 * `GET …/dev/issues`: a repository's open issues, to start a request from one. For who talks to the agent, which must
 * hold that repository and its issues: the person could ask it for the same list.
 */
export async function listDevIssues(
  deps: DevDeps,
  userId: string,
  orgId: string,
  input: { agentId: string; repo: string; q?: string },
): Promise<DevIssue[]> {
  const db = deps.missions.db;
  const membership = await requirePermission(db, userId, orgId, "assign_work");
  const agent = await getAgent(db, orgId, input.agentId);
  if (!agent || agent.archivedAt) throw new NotFoundError("Agent not found");
  if (!canTalkTo(agent, userId, speakerOf(membership))) throw talkError(agent);
  const named = parseRepo(input.repo);
  if (!named) throw new ValidationError("Say the repository as owner/name", "dev.no_repo");
  const gh = await devGitHub(deps.github, { orgId, agentId: agent.id }, `${named.owner}/${named.repo}`, "issues");
  const res = await gh.call("/issues?state=open&sort=updated&direction=desc&per_page=100");
  if (!res?.ok) throw await githubRefusal(res);
  const list = (await res.json().catch(() => null)) as Record<string, unknown>[] | null;
  const q = (input.q ?? "").trim().toLowerCase();
  return (Array.isArray(list) ? list : [])
    .filter((i) => !i.pull_request && typeof i.number === "number")
    .map((i) => ({
      number: i.number as number,
      title: cut(i.title, 300),
      body: cut(i.body, 4000),
      url: link(i.html_url) ?? "",
      labels: (Array.isArray(i.labels) ? i.labels : [])
        .map((l) => cut(typeof l === "string" ? l : (l as { name?: unknown } | null)?.name, 60))
        .filter(Boolean)
        .slice(0, 6),
      login: cut((i.user as { login?: unknown } | null)?.login, 100),
      updatedAt: when(i.updated_at),
    }))
    .filter((i) => !q || i.title.toLowerCase().includes(q) || `#${i.number}`.startsWith(q))
    .slice(0, 50);
}

/** GitHub's events that change what the DEV area shows of a branch. */
export const DEV_GITHUB_EVENTS = [
  "push",
  "check_run",
  "check_suite",
  "status",
  "deployment_status",
  "pull_request",
  "pull_request_review",
  "pull_request_review_comment",
] as const;

const obj = (v: unknown) => (v && typeof v === "object" ? (v as Record<string, unknown>) : {});

/** The branches an event is about. */
function branchesOf(event: string, payload: Record<string, unknown>): string[] {
  if (event === "push") return [str(payload.ref).replace(/^refs\/heads\//, "")];
  if (event === "check_run") return [str(obj(obj(payload.check_run).check_suite).head_branch)];
  if (event === "check_suite") return [str(obj(payload.check_suite).head_branch)];
  if (event === "deployment_status") return [str(obj(payload.deployment).ref)];
  if (event === "status") {
    return (Array.isArray(payload.branches) ? payload.branches : []).map((b) => str(obj(b).name));
  }
  return [str(obj(obj(payload.pull_request).head).ref)];
}

/**
 * GitHub said something about a mission's branch: whoever looks at it reads GitHub again, and the list learns of a
 * pull request opened, closed or merged. Only the workspace that installed the app there hears it.
 */
export async function noteDevGitHubEvent(
  deps: { db: Database; pubsub?: PubSub },
  event: string | null,
  payload: Record<string, unknown>,
): Promise<number> {
  if (!event || !(DEV_GITHUB_EVENTS as readonly string[]).includes(event)) return 0;
  const installationId = obj(payload.installation).id;
  const repo = str(obj(payload.repository).full_name);
  const branches = branchesOf(event, payload).filter((b) => b.startsWith("agentes/"));
  if (typeof installationId !== "number" || !repo || branches.length === 0) return 0;
  const p = obj(payload.pull_request);
  const source = str(obj(obj(p.head).repo).full_name);
  // A fork can name its branch exactly like ours. Only its base repository receives the webhook.
  if (source && source.toLowerCase() !== repo.toLowerCase()) return 0;
  const sameRepo = or(isNull(missions.devRepo), sql`lower(${missions.devRepo}) = ${repo.toLowerCase()}`);
  const rows = await deps.db
    .select({
      id: missions.id,
      channelId: missions.channelId,
      threadRootId: missions.threadRootId,
      status: missions.status,
      devRepo: missions.devRepo,
      devPull: missions.devPull,
      branch: missions.branch,
    })
    .from(missions)
    .innerJoin(githubAppInstallations, eq(githubAppInstallations.orgId, missions.orgId))
    .where(
      and(
        eq(githubAppInstallations.installationId, installationId),
        sameRepo,
        sql`${missions.branch} in (select jsonb_array_elements_text(${JSON.stringify(branches)}::jsonb))`,
      ),
    );
  let told = 0;
  for (const mission of rows) {
    const pull: schema.MissionPull | null =
      event === "pull_request" && typeof p.number === "number"
        ? {
            number: p.number,
            title: cut(p.title, 300),
            url: link(p.html_url) ?? "",
            state: p.merged === true ? "merged" : p.state === "closed" ? "closed" : "open",
            draft: p.draft === true,
            checks: mission.devPull?.number === p.number ? mission.devPull.checks : "none",
            merge: mergeWord(p as RawPull),
          }
        : null;
    const changed = pull && !samePull(pull, mission.devPull);
    if (!mission.devRepo || changed) {
      // A folder read or a different webhook may have identified the repository in the meantime.
      const [updated] = await deps.db
        .update(missions)
        .set({ devRepo: mission.devRepo ? undefined : repo, devPull: changed ? pull : undefined })
        .where(and(eq(missions.id, mission.id), eq(missions.branch, mission.branch ?? ""), sameRepo))
        .returning({ id: missions.id });
      if (!updated) continue;
    }
    await publishMissionEvent(deps, mission, "pull");
    told++;
  }
  return told;
}
