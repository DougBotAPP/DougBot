/** The DEV area (docs/adr/doug-0217-dev-area.md): a mission's folder on its computer and its branch on GitHub. */

export interface DevFile {
  path: string;
  /** Renamed from. */
  from?: string;
  status: "A" | "M" | "D" | "R";
  /** Null: a binary file. */
  additions: number | null;
  deletions: number | null;
  /** It has changes no commit has yet. */
  loose: boolean;
}

export interface DevCommit {
  sha: string;
  subject: string;
  author: string;
  at: string;
}

export type DevFolderState =
  | "ready"
  | "not_started"
  | "preparing"
  | "failed"
  | "removed"
  | "no_git"
  | "no_computer"
  | "offline"
  | "outdated"
  | "unreadable";

export interface DevChanges {
  state: DevFolderState;
  why: string | null;
  changes: {
    branch: string;
    head: string;
    repo: string | null;
    files: DevFile[];
    more: boolean;
    commits: DevCommit[];
  } | null;
  /** The mission's copy of the project, from the agent's folder; null until it is there. */
  dir: string | null;
  /** The agent is writing in the folder now: people only read. */
  busy: boolean;
}

export interface DevDiff {
  patch: string;
  truncated: boolean;
}

export type DevCheckStatus = "queued" | "running" | "passed" | "failed" | "skipped" | "canceled";

export interface DevCheck {
  id: string;
  name: string;
  status: DevCheckStatus;
  summary: string | null;
  url: string | null;
  startedAt: string | null;
  completedAt: string | null;
  /** It ran on GitHub Actions: its log is read and it runs again from here. */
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

export interface DevComment {
  id: number;
  login: string;
  path: string;
  line: number | null;
  body: string;
  url: string;
  at: string;
}

export interface DevPreview {
  name: string;
  url: string | null;
  state: "ready" | "building" | "failed";
}

export type DevMergeMethod = "squash" | "merge" | "rebase";
export type DevGitHubMiss = "not_connected" | "repo_not_allowed" | "no_access" | "not_installed" | "unreachable";

export interface DevPullRequest {
  number: number;
  url: string;
  title: string;
  state: "open" | "closed" | "merged";
  draft: boolean;
  author: string;
  headSha: string;
  baseBranch: string;
  merge: "ready" | "conflict" | "behind" | "blocked" | "checking";
  additions: number;
  deletions: number;
  files: number;
  commits: number;
  methods: DevMergeMethod[];
  reviews: DevReview[];
  comments: DevComment[];
}

export interface DevPull {
  state: "ready" | "no_branch" | "no_repo" | "no_github";
  miss: DevGitHubMiss | null;
  repo: string | null;
  branch: string | null;
  baseBranch: string | null;
  /** The branch's tip on GitHub; null until it is pushed. */
  remoteSha: string | null;
  /** The branch's commits on GitHub past its base; null when GitHub didn't list them all. */
  remoteCommits: string[] | null;
  compareUrl: string | null;
  pull: DevPullRequest | null;
  checks: DevCheck[];
  previews: DevPreview[];
  /** What the mission's agent holds on GitHub. */
  can: Record<"read" | "push" | "open" | "update" | "merge" | "rerun" | "issues", boolean>;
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

export interface DevValueEdit {
  file: string;
  line: number;
  /** Where the value starts on the line, from 0. */
  column: number;
  from: string;
  to: string;
}

export interface DevApi {
  changes(orgId: string, missionId: string): Promise<DevChanges>;
  diff(orgId: string, missionId: string, file?: string): Promise<DevDiff>;
  edit(orgId: string, missionId: string, edit: DevValueEdit): Promise<void>;
  discard(orgId: string, missionId: string, files: string[]): Promise<void>;
  commit(
    orgId: string,
    missionId: string,
    input: { message?: string; push?: boolean },
  ): Promise<DevChanges & { pushed: boolean }>;
  pull(orgId: string, missionId: string): Promise<DevPull>;
  openPull(
    orgId: string,
    missionId: string,
    input: { title?: string; body?: string; draft?: boolean },
  ): Promise<DevPull>;
  merge(
    orgId: string,
    missionId: string,
    input: { number: number; headSha: string; method: DevMergeMethod },
  ): Promise<DevPull>;
  update(orgId: string, missionId: string, input: { number: number; headSha: string }): Promise<DevPull>;
  checkLog(orgId: string, missionId: string, checkId: string): Promise<{ check: DevCheck; log: string }>;
  rerun(orgId: string, missionId: string, checkId: string): Promise<DevPull>;
  fix(orgId: string, missionId: string, checkId: string): Promise<{ delivered: boolean }>;
  issues(orgId: string, query: { agentId: string; repo: string; q?: string }): Promise<DevIssue[]>;
}
