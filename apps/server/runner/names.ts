/**
 * The runner's names. A Linux computer the installer sets up now gets DougBot's (`install-script.ts`, `NAMES`): its
 * file is `dougbot-runner.mjs`, its home `~/.dougbot-runner`, its command and service `dougbot-runner`. Every other
 * runner keeps the names it was installed under (system mode, a Mac, Windows, the desktop app and every computer
 * already connected), since its service, home and launcher have them and an update replaces only its file. The
 * runner knows which by the name of the file it runs from, which an update keeps.
 */
import path from "node:path";

export const DOUGBOT_BUNDLE = "dougbot-runner.mjs";

/** Whether this runner runs under DougBot's names: its file is `DOUGBOT_BUNDLE`. */
export const dougbotNames = (argv1: string | undefined = process.argv[1]) =>
  path.basename(argv1 ?? "") === DOUGBOT_BUNDLE;

const DOUGBOT = dougbotNames();

/** The command, the service's unit and the logs' name. */
export const RUNNER_COMMAND = DOUGBOT ? "dougbot-runner" : "agentes-runner";
/** The home's folder in a user's home directory, also where its per-user tools and locks live. */
export const RUNNER_DIR = DOUGBOT ? ".dougbot-runner" : ".agentes-runner";
/** The file the server serves it as, and that an update writes over. */
export const RUNNER_BUNDLE = DOUGBOT ? DOUGBOT_BUNDLE : "agentes-runner.mjs";
