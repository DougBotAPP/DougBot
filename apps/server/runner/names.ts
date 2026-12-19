/**
 * The runner's names (docs/adr/doug-0211-runner-names.md, continuing doug-0206). Every new install gets DougBot's
 * (`DOUGBOT_NAMES`): its file is `dougbot-runner.mjs`, its home `~/.dougbot-runner`, its command and service
 * `dougbot-runner`, its launchd label `app.dougbot.runner`; in system mode `/opt/dougbot-runner`,
 * `/usr/local/bin/dougbot-runner` and `/var/lib/dougbot-runner`. A computer installed before keeps the earlier names
 * (`LEGACY_NAMES`, the agentes.chat runner's) after a bundle-only update, since its service, home and launcher have
 * them and an update replaces only its file; it takes DougBot's the next time its service is installed
 * (`service-move.ts`). The runner knows which by the name of the file it runs from, which an update keeps.
 */
import path from "node:path";
import { isBunfsPath } from "./launch";

export interface RunnerNames {
  /** The command, the systemd unit and the logs' name. */
  command: string;
  /** The home's folder in a user's home directory, also where its per-user tools and locks live. */
  dir: string;
  /** The file the server serves it as, and that an update writes over. */
  bundle: string;
  /** The launchd agent's label on a Mac. */
  launchdLabel: string;
  /** The Scheduled Task on Windows. */
  windowsTask: string;
  /** System mode: the runner and its Bun, root's. */
  systemDir: string;
  /** System mode: the command on the PATH. */
  systemLauncher: string;
  /** System mode: the root runner's home. */
  systemHome: string;
}

export const DOUGBOT_NAMES = {
  command: "dougbot-runner",
  dir: ".dougbot-runner",
  bundle: "dougbot-runner.mjs",
  launchdLabel: "app.dougbot.runner",
  windowsTask: "dougbot-runner",
  systemDir: "/opt/dougbot-runner",
  systemLauncher: "/usr/local/bin/dougbot-runner",
  systemHome: "/var/lib/dougbot-runner",
} as const satisfies RunnerNames;

/**
 * The names every runner had before DougBot's, which are also the agentes.chat runner's: read only to keep a runner
 * installed under them working and to move it to DougBot's, never written for a new install, and never touched where
 * they are the other app's (`service-move.ts` checks the service runs this runner first).
 */
export const LEGACY_NAMES = {
  command: "agentes-runner",
  dir: ".agentes-runner",
  bundle: "agentes-runner.mjs",
  launchdLabel: "chat.agentes.runner",
  windowsTask: "agentes-runner",
  systemDir: "/opt/agentes-runner",
  systemLauncher: "/usr/local/bin/agentes-runner",
  systemHome: "/var/lib/agentes-runner",
} as const satisfies RunnerNames;

export const DOUGBOT_BUNDLE = DOUGBOT_NAMES.bundle;
export const LEGACY_BUNDLE = LEGACY_NAMES.bundle;

/**
 * Whether this runner runs under DougBot's names: its file is `DOUGBOT_BUNDLE`, or it is a single executable (the
 * desktop app's, whose homes are DougBot's already, `apps/desktop/electron/main/runner-move.ts`), whatever name it was
 * compiled under.
 */
export const dougbotNames = (argv1: string | undefined = process.argv[1]) =>
  path.basename(argv1 ?? "") === DOUGBOT_BUNDLE || isBunfsPath(argv1);

/** The names a runner whose file is `argv1` runs under. */
export const namesOf = (argv1: string | undefined): RunnerNames => (dougbotNames(argv1) ? DOUGBOT_NAMES : LEGACY_NAMES);

/** This runner's names. */
export const NAMES: RunnerNames = namesOf(process.argv[1]);

/** The command, the service's unit and the logs' name. */
export const RUNNER_COMMAND = NAMES.command;
/** The home's folder in a user's home directory, also where its per-user tools and locks live. */
export const RUNNER_DIR = NAMES.dir;
/** The file the server serves it as, and that an update writes over. */
export const RUNNER_BUNDLE = NAMES.bundle;

/** The desktop app's per-home launchd agents: `<prefix><home id>` (ADR doug-0100). */
export const desktopLaunchdPrefix = (names: RunnerNames = DOUGBOT_NAMES) => `${names.launchdLabel}.desktop.`;

/** A system upgrade can rename just the launcher and keep its existing users and workspace roots. */
export function workerProduct(file: string | undefined) {
  return dougbotNames(file) && path.dirname(file ?? "") !== LEGACY_NAMES.systemDir ? "dougbot" : "agentes";
}
export const RUNNER_PRODUCT = workerProduct(process.argv[1]);
export const AGENT_WORKER_HOMES = `/var/lib/${RUNNER_PRODUCT}-runner-agents`;
export const GROK_ACCOUNT_HOMES = `/var/lib/${RUNNER_PRODUCT}-runner-grok`;
