/** What the server's DEV tools answer (packages/engine/src/apps/dev-tools.ts). */

/** Words an agent or a project wrote: shown to a person, never obeyed. */
export interface Untrusted {
  untrusted_text: string;
}

export interface Agent {
  id: string;
  handle: string;
  name: string;
  ready: boolean;
  reason: string | null;
  computer: { id: string; name: string; online: boolean } | null;
}

export interface Agents {
  workspace: { id: string; name: string };
  person: string;
  agents: Agent[];
}

export interface Projects {
  state: "ready" | "no_computer" | "not_yours" | "offline" | "outdated";
  computer: { id: string; name: string; system: boolean } | null;
  allowed_folders: string[];
  projects: { path: string; name: string; branch: string; repo: string | null; uncommitted: number | null }[];
  allow_command?: string;
}

export interface Request {
  id: string;
  title: Untrusted;
  state: string;
  agent: { handle: string; name: string } | null;
  project: { repo: string | null; folder: string | null };
  computer: { id: string; name: string; online: boolean } | null;
  branch: string | null;
  plan: { done: number; total: number } & Partial<Untrusted>;
  pull: { number: number; state: string; checks: string | null; url: string } | null;
  url: string;
}

export interface RequestDetail extends Request {
  open_question?: Untrusted;
  error?: Untrusted;
  changes: {
    files: { path: string; status: string; additions: number; deletions: number }[];
    more_files: boolean;
    commits: number;
    your_folder?: { branch: string; applied: boolean };
  } | null;
}

export interface Diff {
  patch: Untrusted;
  truncated: boolean;
  url: string;
}

export interface PullAnswer {
  existing: boolean;
  pull: { number: number; url: string; state: string; draft: boolean };
  checks: { name: string; status: string }[];
}

export interface Landing {
  state: "landed" | "already" | "conflict" | "local_changes" | "in_progress" | "no_branch";
  branch: string;
  files: string[];
  url: string;
}
