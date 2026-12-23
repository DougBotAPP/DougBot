/** GitHub in the DEV area (docs/adr/doug-0217-dev-area.md). */
export type DevAct = "read" | "push" | "open" | "update" | "merge" | "rerun" | "issues";
export type DevGitHubMiss = "not_connected" | "repo_not_allowed" | "no_access" | "not_installed" | "unreachable";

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

export interface DevIssue {
  number: number;
  title: string;
  body: string;
  url: string;
  labels: string[];
  login: string;
  updatedAt: string | null;
}
