/**
 * New installs use DougBot's names. An update replaces the bundle in place, so the file name keeps an older
 * installation's service, home and launcher together. The desktop app supplies its own home.
 */
import path from "node:path";

export const DOUGBOT_BUNDLE = "dougbot-runner.mjs";

/** Whether this runner runs under DougBot's names: its file is `DOUGBOT_BUNDLE`. */
export const dougbotNames = (argv1: string | undefined = process.argv[1]) =>
  path.basename(argv1 ?? "") === DOUGBOT_BUNDLE;

const DOUGBOT = dougbotNames();
export const RUNNER_PRODUCT = DOUGBOT ? "dougbot" : "agentes";

/** The command, the service's unit and the logs' name. */
export const RUNNER_COMMAND = DOUGBOT ? "dougbot-runner" : "agentes-runner";
/** The home's folder in a user's home directory, also where its per-user tools and locks live. */
export const RUNNER_DIR = DOUGBOT ? ".dougbot-runner" : ".agentes-runner";
/** The file the server serves it as, and that an update writes over. */
export const RUNNER_BUNDLE = DOUGBOT ? DOUGBOT_BUNDLE : "agentes-runner.mjs";

/** A new system runner and an earlier one on the same host never share credentials. */
export const AGENT_WORKER_HOMES = `/var/lib/${RUNNER_COMMAND}-agents`;
export const GROK_ACCOUNT_HOMES = `/var/lib/${RUNNER_COMMAND}-grok`;
