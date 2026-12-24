/** Contracts shared by the main process, preloads and pages. */

export interface BootInfo {
  version: string;
  platform: "mac" | "windows" | "linux";
  renderer: "gpu" | "cpu";
  system: Record<string, string> | null;
}

export type Installed = "none" | "app" | "terminal";

export type ReachChoice = false | "managed" | "tailscale";
export type TunnelFailure = "unavailable" | "capacity" | "suspended" | "owner_required";
export type TunnelStatus = "starting" | "ready" | TunnelFailure;

export interface BackupFile {
  path: string;
  /** Milliseconds since 1970. */
  at: number;
}

/** `restarting`: it stopped by itself and starts again in a moment (nobody has to start it). */
export type LocalPhase = "off" | "starting" | "updating" | "running" | "stopped" | "restarting" | "failing";

export interface LocalServerStatus {
  /** This build carries the server (Mac and Linux builds do). */
  bundled: boolean;
  /** What `~/.dougbot` holds: the app's own server, or one installed from the terminal. */
  installed: Installed;
  /** The app runs it (it starts with the app). */
  run: boolean;
  /** Its owner's account exists. */
  owner: boolean;
  phase: LocalPhase;
  /** Its loopback address. */
  url: string | null;
  publicUrl: string | null;
  reach: boolean;
  publicTunnel: TunnelStatus | null;
  /** Usage statistics on (`TELEMETRY`). */
  usage: boolean;
  /** The installed bundle's version, even while the server is stopped or restarting. */
  installedVersion: string | null;
  /** The package version reported by the running local server. */
  serverVersion: string | null;
  dir: string;
  /** The person's name on this computer (the welcome window only). */
  systemName: string | null;
  /** A terminal install's server runs now (the welcome window only). */
  serving: boolean;
  /** A terminal install still waiting for its owner, and running: its claim (the welcome window only). */
  claim: string | null;
  /** An update didn't start and it went back to this version. */
  backTo: string | null;
  /** Stopped by the person to stay stopped: it doesn't start with the app until Start, or until `heldUntil`. */
  held: boolean;
  /** When a stop for a while ends and it starts again by itself (milliseconds since 1970); null: until Start. */
  heldUntil: number | null;
  /** Reach is on, but Tailscale isn't connected on this computer: nobody else reaches it now. */
  tailnetDown: boolean;
  backups: LocalBackups;
  /** This Mac doesn't sleep while it runs (`caffeinate`). */
  awake: boolean;
  /** Where "Erase and start over" moves its folder today (the app's own install only). */
  eraseTo: string | null;
  /** Where an erase moved its folder, until a new setup makes one again. */
  erased: string | null;
  /**
   * Another build (agentes.chat, a fork) migrated the folder's database, so DougBot can't open it: the welcome window
   * asks whether DougBot starts with a new database or the other app keeps this one.
   */
  otherBuild: boolean;
  /** Where "Start DougBot with a new database" kept the other build's database. */
  keptDb: string | null;
}

export interface LocalBackups {
  /** "Back up every night" (at 3:00, local time). */
  nightly: boolean;
  /** "Copy to": each new backup is copied to this folder too. */
  copyTo: string | null;
  /** Its backups, newest first; `at` in milliseconds since 1970. */
  files: BackupFile[];
  /** The last backup didn't finish, or didn't reach the "Copy to" folder. */
  problem: "backup" | "copy" | null;
}

/** What keeps the server here up after a restart or a power cut; null where the app can't tell (not a Mac, a laptop). */
export interface KeepRunning {
  autoLogin: boolean | null;
  autoRestart: boolean | null;
}

/** `app`: Tailscale's Mac app is there to open, not only its command-line tool (Homebrew's). */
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

/** A server's answer to `siteFetch`: its status and body as text. */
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

/** Where discovery found a server. */
export interface Candidate {
  server: string;
  where: "here" | "tailnet";
}

/** Where the `doug` command is; `foreign`: another program of that name, left alone. */
export interface DougCommand {
  path: string | null;
  foreign?: string;
}
