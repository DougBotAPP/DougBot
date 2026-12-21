/** The shapes the main process and the app's pages agree on (the pages' own copies are in `src/control` and `src/host/types.ts`). */

export type LocalPhase = "off" | "starting" | "updating" | "running" | "stopped" | "restarting" | "failing";

export type Installed = "none" | "app" | "terminal";

export type ReachChoice = false | "managed" | "tailscale";
export type TunnelFailure = "unavailable" | "capacity" | "suspended" | "owner_required";
export type TunnelStatus = "starting" | "ready" | TunnelFailure;

export interface BackupFile {
  path: string;
  /** Milliseconds since 1970. */
  at: number;
}

export interface LocalBackups {
  nightly: boolean;
  copyTo: string | null;
  files: BackupFile[];
  problem: "backup" | "copy" | null;
}

export interface LocalServerStatus {
  bundled: boolean;
  installed: Installed;
  run: boolean;
  owner: boolean;
  phase: LocalPhase;
  url: string | null;
  publicUrl: string | null;
  reach: boolean;
  publicTunnel: TunnelStatus | null;
  usage: boolean;
  installedVersion: string | null;
  serverVersion: string | null;
  dir: string;
  systemName: string | null;
  serving: boolean;
  claim: string | null;
  backTo: string | null;
  held: boolean;
  heldUntil: number | null;
  tailnetDown: boolean;
  backups: LocalBackups;
  awake: boolean;
  eraseTo: string | null;
  erased: string | null;
  otherBuild: boolean;
  keptDb: string | null;
}

export interface KeepRunning {
  autoLogin: boolean | null;
  autoRestart: boolean | null;
}

export type Tailnet = { state: "missing" } | { state: "off"; app: boolean } | { state: "on"; device: string };

export type ServeError =
  | { reason: TunnelFailure }
  | { reason: "https"; url: string | null }
  | { reason: "operator" }
  | { reason: "serve" }
  | { reason: "notConnected"; app: boolean }
  | { reason: "stopped" }
  | { reason: "start" }
  | { reason: "back" };

export type ReachStage =
  | { stage: "tunnel" | "sharing" | "restarting" | "signingIn" }
  | { stage: "approve"; url: string };

export type ReachResult = { ok: true; url: string } | { ok: false; problem: ServeError };

export interface LocalChoice {
  language?: string;
  google?: boolean;
  name?: string | null;
  email?: string | null;
  reach: ReachChoice;
  usage: boolean;
}

export type SetupStep = "database" | "start" | "account" | "computer" | "reach";
export type StepState = "active" | "done" | "failed" | "warn";

export interface StepChange {
  step: SetupStep;
  state: StepState;
  reason?: ServeError;
}

/** One organization home and its runner child. */
export interface RunnerInfo {
  homeId: string;
  dir: string;
  running: boolean;
  hello: unknown | null;
}

export interface Org {
  id: string;
  name: string;
  logo: string | null;
  unread: number;
  waiting: number;
  pair: boolean;
}

export interface Account {
  userId: string;
  name: string;
  email: string;
  current: boolean;
  orgs: Org[];
}

export interface ServerWorkspaces {
  server: string;
  signedIn: boolean;
  orgs: Org[];
  accounts?: Account[];
  offlineSince?: number;
  here: boolean;
  agentsHere: boolean;
}

export interface ServerFile {
  current: string | null;
  servers: string[];
  /**
   * The servers a window showed when the app last ran, opened again at the next start, and (from `servers_get`) the
   * ones a window shows now (docs/adr/doug-0156-desktop-multi-server-windows.md). Absent from older files and apps.
   */
  open?: string[];
}

export interface SiteAnswer {
  status: number;
  body: string;
}

export interface LinkInfo {
  org: string;
  by: string;
  kind: string;
  expiresAt: string;
  computer: string | null;
}

export interface Candidate {
  server: string;
  where: "here" | "tailnet";
}

/** Where the `doug` command is; `foreign`: another program of that name, left alone. */
export interface DougCommand {
  path: string | null;
  foreign?: string;
}
