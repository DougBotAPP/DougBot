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
    /** The project is a folder of the computer: the branch there now, and whether it has this work. */
    project?: { branch: string; landed: boolean };
  } | null;
  /** The mission's copy of the project, from the agent's folder; null until it is there. */
  dir: string | null;
  /** The agent is writing in the folder now: people only read. */
  busy: boolean;
}

/** A git project in a folder of the computer allowed for the agent (docs/adr/doug-0220-local-folder-and-cli.md). */
export interface DevLocalProject {
  path: string;
  name: string;
  /** The branch checked out there; "" on none. */
  branch: string;
  repo: string | null;
  /** Files no commit has, when one project was asked for. */
  loose?: number;
}

export interface DevLocalProjects {
  /** `ready`: they were read. `not_yours`: only who connected the computer, or an admin, sees its folders. */
  state: "ready" | "no_computer" | "not_yours" | "offline" | "outdated";
  /** `system`: its folders are allowed by the computer's administrator. */
  computer: { id: string; name: string; os: string; kind: string; system: boolean } | null;
  folders: string[];
  projects: DevLocalProject[];
}

export interface DevLand {
  state: "landed" | "already" | "conflict" | "local_changes" | "in_progress" | "no_branch";
  /** What the person has checked out in the folder. */
  branch: string;
  files: string[];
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

export type DevBridgeToolState =
  | "ready"
  | "not_installed"
  | "not_running"
  | "unreachable_boxed"
  | "system_mode"
  | "error";

export type DevBridgeSessionState = "working" | "waiting" | "idle" | "done" | "failed" | "unknown";
export type DevBridgeOrcaAgent = "claude" | "codex" | "opencode";

export interface DevBridgeToolStatus {
  state: DevBridgeToolState;
  version?: string;
  why?: string;
  running?: boolean;
  syncedCount?: number;
}

export interface DevBridgeSession {
  id: string;
  tool: "t3" | "orca";
  kind: "thread" | "agent" | "worker";
  title: string;
  state: DevBridgeSessionState;
  model?: string;
  agent?: string;
  updatedAt?: string;
  summary?: string;
  canSend: boolean;
  canStop: boolean;
  pendingQuestion?: string;
}

export interface DevComputerTools {
  state: "ready" | "no_computer" | "offline" | "outdated" | "unreadable";
  why: string | null;
  machineName: string | null;
  orca: DevBridgeToolStatus | null;
  t3: DevBridgeToolStatus | null;
  orcaAgents: DevBridgeOrcaAgent[];
  canDriveOrca: boolean;
}

export interface DevBridge {
  state: DevFolderState;
  why: string | null;
  orca: DevBridgeToolStatus | null;
  t3: DevBridgeToolStatus | null;
  worktree: {
    linked: boolean;
    branch?: string;
    canActivate: boolean;
  };
  project: {
    linked: boolean;
    id?: string;
    name?: string;
  };
  sessions: DevBridgeSession[];
  orcaAgents: DevBridgeOrcaAgent[];
  canAct: boolean;
  canDriveOrca: boolean;
  activeWriter: DevBridgeSession | null;
}

export interface DevBridgeRead {
  session: DevBridgeSession;
  text: string;
  truncated: boolean;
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
  projects(orgId: string, query: { agentId: string; at?: string }): Promise<DevLocalProjects>;
  land(orgId: string, missionId: string): Promise<DevChanges & { land: DevLand }>;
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
  computerTools(orgId: string, agentId: string): Promise<DevComputerTools>;
  bridge(orgId: string, missionId: string): Promise<DevBridge>;
  connectOrca(orgId: string, missionId: string): Promise<DevBridge>;
  activateOrca(orgId: string, missionId: string): Promise<{ ok: boolean }>;
  startT3(
    orgId: string,
    missionId: string,
    input: { prompt: string; title?: string; fromOrcaSessionId?: string; clientRequestId?: string },
  ): Promise<DevBridge & { session?: DevBridgeSession }>;
  startOrca(
    orgId: string,
    missionId: string,
    input: { agent: DevBridgeOrcaAgent; prompt: string; model?: string },
  ): Promise<DevBridge & { session?: DevBridgeSession }>;
  readSession(
    orgId: string,
    missionId: string,
    tool: "t3" | "orca",
    sessionId: string,
    limit?: number,
  ): Promise<DevBridgeRead>;
  sendSession(
    orgId: string,
    missionId: string,
    tool: "t3" | "orca",
    sessionId: string,
    input: { message: string; clientRequestId?: string },
  ): Promise<DevBridge>;
  stopSession(orgId: string, missionId: string, tool: "t3" | "orca", sessionId: string): Promise<DevBridge>;
  postSessionSummary(
    orgId: string,
    missionId: string,
    tool: "t3" | "orca",
    sessionId: string,
    note?: string,
  ): Promise<{ delivered: boolean }>;
}
