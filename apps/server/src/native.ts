/**
 * `dougbot-server`: DougBot with nothing else to install (native mode, ADR 0060 §2). One program
 * whose database is built in (PGlite: `DATABASE_URL=pglite:///<folder>`), keeping everything in one
 * folder, `--data` (`~/.dougbot` by default):
 *
 *   .env             the settings, mode 600; variables already in the environment win over it
 *   db/              the database
 *   files/           uploaded files (FILES_DIR)
 *   logs/server.log  the log, 5 MB × 3
 *   server.lock      the pid of the one process using the folder
 *   server.json      written once it listens, removed when it stops
 *   backups/         what an upgrade's restore moved aside
 *   db.lock          the database's own lock, held by the process that has it open
 *
 * It listens on 127.0.0.1 only and answers only its own addresses (`ownHostsOnly`).
 */

import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join, posix, resolve, win32 } from "node:path";
import { format, parseArgs } from "node:util";
import { dougbotEnv } from "@dougbot/adapters/env-names";
import { docsUrl } from "@dougbot/i18n/docs";
import { nativeDataFolder } from "../../../scripts/native-package-data";
import type { LockResult } from "../runner/lock";
import type { ServiceDefinition } from "../runner/service";
import { version } from "./version";

/** Matches `EXIT_OTHER_BUILD` in `./start`, kept inline so lightweight commands (`version`, `help`, `service`) skip loading the full server graph. */
const EXIT_OTHER_BUILD = 6;
/** Matches `PG_MAJOR` and `PGLITE_VERSION` in `@dougbot/db` (verified by `native.test.ts`). */
const PG_MAJOR = 18;
const PGLITE_VERSION = "0.5.8";
const INSTALL_DOCS_URL = docsUrl("en", "install-on-a-server");

const pgliteUrl = (folder: string) => `pglite://${folder.startsWith("/") ? "" : "/"}${folder}`;

const expandHome = (p: string): string => {
  if (p === "~") return os.homedir();
  if (p.startsWith("~/") || p.startsWith("~\\")) return join(os.homedir(), p.slice(2));
  return resolve(p);
};

const exeName = (name: string, platform: NodeJS.Platform = process.platform) =>
  platform === "win32" && !name.toLowerCase().endsWith(".exe") ? `${name}.exe` : name;

function sidecarDirs(sources: { platform?: NodeJS.Platform; execPath?: string; argv1?: string | undefined } = {}) {
  const platform = sources.platform ?? process.platform;
  const p = platform === "win32" ? win32 : posix;
  const execPath = sources.execPath ?? process.execPath;
  const argv1 = "argv1" in sources ? sources.argv1 : process.argv[1];
  const dirs: string[] = [];
  for (const from of [execPath, argv1]) {
    if (!from) continue;
    const here = p.dirname(from);
    dirs.push(here, p.join(here, "bin"), p.join(here, "..", "bin"));
  }
  return [...new Set(dirs)];
}

const ENV_LINE = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/;

function unquoteEnvValue(raw: string): string {
  const quote = raw[0];
  if ((quote === "'" || quote === '"') && raw.length >= 2 && raw.endsWith(quote)) {
    const inner = raw.slice(1, -1);
    return quote === '"' ? inner.replace(/\\([\\"])/g, "$1") : inner;
  }
  return raw.replace(/\s+#.*$/, "");
}

function quoteEnvValue(value: string): string {
  const flat = value.replace(/[\r\n]/g, "");
  if (/^[\w@%+=:,./-]*$/.test(flat)) return flat;
  if (!flat.includes("'")) return `'${flat}'`;
  return `"${flat.replace(/[\\"]/g, "\\$&")}"`;
}

function envEntries(content: string): Map<string, string> {
  const entries = new Map<string, string>();
  for (const line of content.split("\n")) {
    const match = ENV_LINE.exec(line);
    if (match?.[1]) entries.set(match[1], unquoteEnvValue((match[2] ?? "").trim()));
  }
  return entries;
}

function upsertEnv(content: string, entries: Record<string, string>): string {
  const wanted = new Map(Object.entries(entries));
  const written = new Set<string>();
  const lines: string[] = [];
  for (const line of content.split("\n")) {
    const key = ENV_LINE.exec(line)?.[1];
    const value = key === undefined ? undefined : wanted.get(key);
    if (key === undefined || value === undefined) lines.push(line);
    else if (!written.has(key)) {
      written.add(key);
      lines.push(`${key}=${quoteEnvValue(value)}`);
    }
  }
  const missing = [...wanted].filter(([key]) => !written.has(key));
  if (missing.length > 0) {
    while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
    for (const [key, value] of missing) lines.push(`${key}=${quoteEnvValue(value)}`);
    lines.push("");
  }
  return lines.join("\n");
}

const errorName = (error: unknown) => (error instanceof Error ? error.name : "");
const escapeXml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const quoteSystemdArg = (s: string) =>
  /^[\w./:-]+$/.test(s)
    ? s
    : `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\$/g, "$$$$").replace(/%/g, "%%")}"`;

export const EXIT = { ok: 0, error: 1, locked: 3, upgrade: 4, port: 5, otherBuild: EXIT_OTHER_BUILD } as const;
/** The ports a new folder may take, first free one first; not 3000, which the Docker install and dev tools use. */
export const NATIVE_PORTS = { first: 4310, last: 4329 } as const;
const LOCK_FILE = "server.lock";

/**
 * The installed package around this file: `<package>/server/lib/native.js` once bundled, next to
 * `<package>/web` and `<package>/bin/dougbot-server` (`scripts/native-package.ts`).
 */
const PACKAGE = resolve(import.meta.dir, "..", "..");

const USAGE = `dougbot-server ${version}: DougBot on this computer, with its database built in.

Usage:
  dougbot-server [--data <folder>] [--until-stdin-ends]
      Runs DougBot until it's stopped (Ctrl-C, or the end of stdin with --until-stdin-ends).
      The folder (default ~/.dougbot) keeps everything. A new one gets its settings, in .env, the
      first time. Recognized DougBot installs in ~/.agentes continue there. Use --data to choose explicitly.
  dougbot-server migrate [--data <folder>]
      Updates the database to this version, then exits.
  dougbot-server db dump [--data <folder>] [--out <file>]
      The whole database as SQL (to the screen without --out). psql restores it into the
      Postgres of the Docker install.
  dougbot-server db restore [--data <folder>] --in <file>
      Puts a dump into a folder with no database yet, or with one this version can't open (an
      upgrade: that one moves to backups/).
  dougbot-server db check [--data <folder>]
      Opens the database and prints what wrote it.
  dougbot-server telemetry [--data <folder>]
      Prints the next anonymous usage report, exactly, and sends nothing. TELEMETRY=off in the
      folder's .env turns the report off.
  dougbot-server password-link <email> [--data <folder>]
      Prints a link that sets a new password for that account, once, within an hour, for
      whoever forgot theirs on a server that sends no email. Stop the server first.
  dougbot-server version
  dougbot-server service install|uninstall|status [--data <folder>]
      Starts it with this computer: at login on macOS, and from boot on Linux.

Exit codes: 0 stopped, 1 an error, 3 another dougbot-server uses the folder, 4 the database needs
an upgrade (db dump with the previous version, then db restore with this one), 5 the port is taken,
6 another build (such as agentes.chat) migrated the database, so this one never opens it.`;

/** What a data folder holds. */
export function nativeFiles(dir: string) {
  return {
    env: join(dir, ".env"),
    db: join(dir, "db"),
    files: join(dir, "files"),
    log: join(dir, "logs", "server.log"),
    ready: join(dir, "server.json"),
    backups: join(dir, "backups"),
  };
}

/** Where a restore builds the new database, and where it waits once complete, before taking `db`'s place. */
const restoreFolders = (db: string) => ({ building: `${db}.new`, complete: `${db}.restored` });

const ENV_HEADER = `# DougBot on this computer, with its database built in (dougbot-server). The guide:
# ${INSTALL_DOCS_URL}. DOUGBOT_SECRET encrypts the keys stored in the database: it
# travels with the folder in a backup, and changing it makes them unreadable.
`;

/** Whether something already answers on 127.0.0.1:<port>. */
async function portTaken(port: number): Promise<boolean> {
  try {
    const socket = await Bun.connect({ hostname: "127.0.0.1", port, socket: { data() {} } });
    socket.end();
    return true;
  } catch {
    return false;
  }
}

async function firstFreePort(): Promise<number> {
  for (let port = NATIVE_PORTS.first; port <= NATIVE_PORTS.last; port++) if (!(await portTaken(port))) return port;
  return NATIVE_PORTS.first;
}

/**
 * The settings of the folder: its `.env` (made the first time, with a new secret and a free port),
 * under whatever the environment already sets, then what native mode is: the database and the files
 * in the folder, and only this computer's loopback. `sidecars`: where the running program is, for tests
 * (`nativeSidecars`).
 */
export async function nativeEnv(
  dir: string,
  env: NodeJS.ProcessEnv = process.env,
  sidecars?: Parameters<typeof nativeSidecars>[1],
) {
  const files = nativeFiles(dir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  if (!existsSync(files.env)) {
    const entries = {
      DOUGBOT_SECRET: randomBytes(48).toString("base64"),
      PORT: env.PORT ?? String(await firstFreePort()),
    };
    writeFileSync(files.env, upsertEnv(ENV_HEADER, entries), { mode: 0o600, flag: "wx" });
  }
  for (const [key, value] of envEntries(readFileSync(files.env, "utf8"))) env[key] ??= value;
  env.PORT ??= String(NATIVE_PORTS.first);
  env.PUBLIC_URL ??= `http://127.0.0.1:${env.PORT}`;
  env.INSTALL_MODE ??= "native";
  env.WEB_DIR ??= join(PACKAGE, "web");
  env.DATABASE_URL = pgliteUrl(files.db);
  env.FILES_DIR = files.files;
  env.HOST = "127.0.0.1";
  env.NODE_ENV = "production";
  nativeSidecars(env, sidecars);
  return { port: Number(env.PORT), publicUrl: env.PUBLIC_URL };
}

/**
 * What native mode turns on by itself on every system: Firecrawl Local (off with a log line when its program isn't
 * here, docs/adr/doug-0113-firecrawl-local.md), the Doug's browser's folder in Windows' own temporary folder, and the
 * programs a package or the desktop app carries in a `bin/` beside the running program (`agent-browser`,
 * `firecrawl-local`, ffmpeg): that folder goes first on the PATH and each one found is named. What the folder's
 * `.env` or the environment already says wins.
 */
export function nativeSidecars(
  env: NodeJS.ProcessEnv,
  sources: {
    platform?: NodeJS.Platform;
    execPath?: string;
    argv1?: string | undefined;
    exists?: (file: string) => boolean;
    tmp?: string;
  } = {},
): void {
  const platform = sources.platform ?? process.platform;
  const exists = sources.exists ?? existsSync;
  const p = platform === "win32" ? win32 : { join };
  env.FIRECRAWL_LOCAL ??= "on";
  if (env.INSTALL_MODE === "desktop") env.PERSON_APPS_ENABLED ??= "true";
  if (platform === "win32") env.SERVER_BROWSER_DIR ??= p.join(sources.tmp ?? os.tmpdir(), "dougbot-browser");
  const dirs = sidecarDirs({
    platform,
    execPath: sources.execPath ?? process.execPath,
    argv1: "argv1" in sources ? sources.argv1 : process.argv[1],
  });
  let folder: string | null = null;
  const found = (name: string) => {
    for (const dir of dirs) {
      const file = p.join(dir, exeName(name, platform));
      if (!exists(file)) continue;
      folder ??= dir;
      return file;
    }
    return null;
  };
  const browser = found("agent-browser");
  const firecrawl = found("firecrawl-local");
  const ffmpeg = found("ffmpeg");
  if (browser) env.SERVER_BROWSER_BIN ??= browser;
  if (firecrawl) env.FIRECRAWL_LOCAL_BIN ??= firecrawl;
  if (ffmpeg) env.FFMPEG_PATH ??= ffmpeg;
  if (!folder) return;
  const sep = platform === "win32" ? ";" : ":";
  // Windows' environment is case-blind: its PATH is often `Path`.
  const key = platform === "win32" ? (Object.keys(env).find((k) => k.toUpperCase() === "PATH") ?? "PATH") : "PATH";
  const now = env[key] ?? "";
  if (!now.split(sep).includes(folder)) env[key] = now ? `${folder}${sep}${now}` : folder;
}

/** Everything the console prints also goes to `logs/server.log`. */
async function teeLogs(file: string) {
  const { RotatingFile } = await import("../runner/logfile");
  const log = new RotatingFile(file);
  for (const name of ["log", "info", "warn", "error", "debug"] as const) {
    const print = console[name].bind(console);
    console[name] = (...args: unknown[]) => {
      print(...args);
      try {
        log.append(`${format(...args)}\n`);
      } catch {
        // a full disk never stops the server
      }
    };
  }
}

function writeAtomic(file: string, text: string) {
  writeFileSync(`${file}.tmp`, text, { mode: 0o600 });
  renameSync(`${file}.tmp`, file);
}

const fail = (code: number, message: string) => {
  console.error(message);
  return code;
};

/**
 * One process per folder; released when this one exits. Then the folder as the last command left it: a
 * restore stopped between moving the old database aside and putting the new one in its place is finished.
 */
async function lockFolder(dir: string): Promise<LockResult> {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const { acquireLock } = await import("../runner/lock");
  const lock = acquireLock(dir, "server", { file: LOCK_FILE });
  if (!lock.ok) return lock;
  process.once("exit", lock.release);
  const { db } = nativeFiles(dir);
  const { complete } = restoreFolders(db);
  if (!existsSync(db) && existsSync(complete)) renameSync(complete, db);
  return lock;
}

const lockedMessage = (dir: string, pid: number) =>
  `Another dougbot-server is using ${dir} (pid ${pid}). Stop it first, or use another folder (--data).`;

const PARENT_CHECK_MS = 2000;

/** Whether a process still runs (one we may not signal still does). */
function parentAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * `--until-stdin-ends` (the desktop app on Windows, which has no SIGTERM): the end of stdin stops the server the
 * way SIGTERM does. The app closes it to stop the server, and it closes by itself when the app ends any other
 * way, so the server never outlives it. An end before the server is up stops it once it is.
 */
function stopWhenStdinEnds(): { up: () => void } {
  let ended = false;
  let up = false;
  const end = () => {
    if (ended) return;
    ended = true;
    if (up) process.emit("SIGTERM");
  };
  process.stdin.on("end", end).on("close", end).on("error", end);
  process.stdin.resume();
  // The app that started it gone without its pipe closing here (seen on Windows: the server outlived the app and
  // held the folder, so the next app's server couldn't start): its parent's end is the same request.
  const parent = process.ppid;
  if (parent > 1) {
    setInterval(() => {
      if (!parentAlive(parent)) end();
    }, PARENT_CHECK_MS).unref();
  }
  return {
    up: () => {
      up = true;
      if (ended) process.emit("SIGTERM");
    },
  };
}

/** `dougbot-server [--data <dir>]`: runs until SIGTERM or SIGINT (`startServer` drains and exits). */
async function run(dir: string, untilStdinEnds = false): Promise<number> {
  const stdin = untilStdinEnds ? stopWhenStdinEnds() : null;
  const files = nativeFiles(dir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // From the start: a service's own output may go nowhere (launchd), and this says why it stopped.
  await teeLogs(files.log);
  const lock = await lockFolder(dir);
  if (!lock.ok) return fail(EXIT.locked, lockedMessage(dir, lock.holder.pid));
  const { port } = await nativeEnv(dir);
  let publicUrl: string;
  if (Number.isInteger(port) && (await portTaken(port))) {
    return fail(EXIT.port, `Port ${port} is taken on this computer. Set another PORT in ${files.env}.`);
  }
  const { startServer } = await import("./start");
  try {
    publicUrl = (await startServer({ edition: "selfhost", ownHostsOnly: true })).config.PUBLIC_URL;
  } catch (error) {
    if (errorName(error) === "PgMajorMismatchError") return fail(EXIT.upgrade, (error as Error).message);
    if (errorName(error) === "DatabaseInUseError") return fail(EXIT.locked, (error as Error).message);
    if ((error as { code?: string }).code === "EADDRINUSE") return fail(EXIT.port, `Port ${port} is taken.`);
    return fail(EXIT.error, `DougBot didn't start: ${error instanceof Error ? error.message : String(error)}`);
  }
  process.once("exit", () => rmSync(files.ready, { force: true }));
  writeAtomic(
    files.ready,
    `${JSON.stringify({
      pid: process.pid,
      version,
      url: `http://127.0.0.1:${port}`,
      publicUrl,
      startedAt: new Date().toISOString(),
      pglite: PGLITE_VERSION,
      pgMajor: PG_MAJOR,
    })}\n`,
  );
  stdin?.up();
  // Until a signal: startServer stops the server and exits.
  return new Promise<number>(() => {});
}

async function migrate(dir: string): Promise<number> {
  const lock = await lockFolder(dir);
  if (!lock.ok) return fail(EXIT.locked, lockedMessage(dir, lock.holder.pid));
  await nativeEnv(dir);
  const [{ createDatabase }, { createLogger }, { prepareDatabase }] = await Promise.all([
    import("@dougbot/db"),
    import("./logger"),
    import("./start"),
  ]);
  const database = createDatabase({ url: process.env.DATABASE_URL ?? "", poolMax: 1 });
  try {
    await prepareDatabase(database, createLogger("warn"));
  } finally {
    await database.close();
  }
  return EXIT.ok;
}

async function dump(dir: string, out: string | undefined): Promise<number> {
  const lock = await lockFolder(dir);
  if (!lock.ok) return fail(EXIT.locked, lockedMessage(dir, lock.holder.pid));
  const { db } = nativeFiles(dir);
  const { dumpPglite, isEmptyFolder } = await import("@dougbot/db");
  if (isEmptyFolder(db)) return fail(EXIT.error, `There is no database in ${dir} yet.`);
  const text = await dumpPglite(db);
  if (out) writeFileSync(resolve(out), text, { mode: 0o600 });
  else await Bun.write(Bun.stdout, text);
  return EXIT.ok;
}

/**
 * Into a folder with no database yet; or, when its database is another Postgres major's (an upgrade),
 * in its place, the old one moved to `backups/`. A database this version can open is never written over.
 * The new database is built aside and takes `db`'s place only once complete, so a restore that fails or
 * stops halfway leaves the folder as it was.
 */
async function restore(dir: string, input: string): Promise<number> {
  const lock = await lockFolder(dir);
  if (!lock.ok) return fail(EXIT.locked, lockedMessage(dir, lock.holder.pid));
  const files = nativeFiles(dir);
  const {
    folderLockFile,
    folderVersion,
    isEmptyFolder,
    PG_MAJOR: dbPgMajor,
    restorePglite,
  } = await import("@dougbot/db");
  if (folderVersion(files.db)?.pgMajor === dbPgMajor) {
    return fail(EXIT.error, `${files.db} already holds a database. Restore into a new folder (--data) instead.`);
  }
  const text = readFileSync(resolve(input), "utf8");
  const { building, complete } = restoreFolders(files.db);
  // What a restore that stopped halfway left: its own copies only.
  for (const leftover of [building, complete]) rmSync(leftover, { recursive: true, force: true });
  try {
    await restorePglite(building, text);
    renameSync(building, complete);
  } finally {
    rmSync(building, { recursive: true, force: true });
    rmSync(folderLockFile(building), { force: true });
  }
  if (!isEmptyFolder(files.db)) {
    mkdirSync(files.backups, { recursive: true, mode: 0o700 });
    const old = folderVersion(files.db);
    const aside = join(
      files.backups,
      `db-${old ? `pg${old.pgMajor}` : "unknown"}-${new Date().toISOString().replace(/[:.]/g, "-")}`,
    );
    renameSync(files.db, aside);
    console.error(`Restored. The previous database is in ${aside}.`);
  }
  rmSync(files.db, { recursive: true, force: true });
  renameSync(complete, files.db);
  return EXIT.ok;
}

async function check(dir: string): Promise<number> {
  const lock = await lockFolder(dir);
  if (!lock.ok) return fail(EXIT.locked, lockedMessage(dir, lock.holder.pid));
  const { db } = nativeFiles(dir);
  const {
    folderVersion,
    isEmptyFolder,
    openPglite,
    PG_MAJOR: dbPgMajor,
    PGLITE_VERSION: dbPgliteVersion,
  } = await import("@dougbot/db");
  const found = folderVersion(db);
  if (isEmptyFolder(db) || !found) {
    console.log(JSON.stringify({ ok: false, error: `There is no database in ${dir} yet.` }));
    return EXIT.error;
  }
  if (found.pgMajor !== dbPgMajor) {
    console.log(JSON.stringify({ ok: false, pgMajor: found.pgMajor, pglite: found.pglite }));
    return EXIT.upgrade;
  }
  const { pg, ready } = openPglite(db);
  try {
    await ready;
    await pg.query("select 1");
  } finally {
    await pg.close();
  }
  console.log(JSON.stringify({ ok: true, pgMajor: dbPgMajor, pglite: dbPgliteVersion }));
  return EXIT.ok;
}

/** `dougbot-server telemetry`: the next usage report on stdout, as `main.ts telemetry` prints it; sends nothing. */
async function telemetry(dir: string): Promise<number> {
  const lock = await lockFolder(dir);
  if (!lock.ok) return fail(EXIT.locked, lockedMessage(dir, lock.holder.pid));
  const [{ loadConfig }, { createDatabase, folderVersion }, { printTelemetry }] = await Promise.all([
    import("@dougbot/config"),
    import("@dougbot/db"),
    import("./telemetry"),
  ]);
  if (!folderVersion(nativeFiles(dir).db)) return fail(EXIT.error, `There is no database in ${dir} yet.`);
  await nativeEnv(dir);
  const config = loadConfig();
  const database = createDatabase({ url: config.DATABASE_URL, poolMax: 1 });
  try {
    await printTelemetry(database.db, config);
  } finally {
    await database.close();
  }
  // Once stdout has drained: a piped report arrives whole.
  await new Promise((done) => process.stdout.write("", done));
  return EXIT.ok;
}

/**
 * `dougbot-server password-link <email>` (ADR 0158): a new-password link for that account, printed. With the server
 * stopped: its database is the folder's, and only one process opens it.
 */
async function passwordLink(dir: string, email: string): Promise<number> {
  const lock = await lockFolder(dir);
  if (!lock.ok) return fail(EXIT.locked, lockedMessage(dir, lock.holder.pid));
  const [
    { loadConfig },
    { createDatabase, folderVersion },
    { passwordLinkByEmail, passwordLinkNobody, passwordLinkNote },
    { commandOrigin },
  ] = await Promise.all([
    import("@dougbot/config"),
    import("@dougbot/db"),
    import("@dougbot/engine"),
    import("./public-tunnel"),
  ]);
  if (!folderVersion(nativeFiles(dir).db)) return fail(EXIT.error, `There is no database in ${dir} yet.`);
  await nativeEnv(dir);
  const config = loadConfig();
  const database = createDatabase({ url: config.DATABASE_URL, poolMax: 1 });
  try {
    const link = await passwordLinkByEmail(database.db, await commandOrigin(database.db, config), email);
    if (!link) return fail(EXIT.error, passwordLinkNobody(email));
    console.log(link.url);
    console.error(passwordLinkNote(link, link.locale));
  } finally {
    await database.close();
  }
  await new Promise((done) => process.stdout.write("", done));
  return EXIT.ok;
}

/** The folder `--data` names when it isn't given: DougBot's own (docs/adr/doug-0206-own-folders.md). */
export const DEFAULT_DATA = "~/.dougbot";

/** The service's names: DougBot's own, so agentes.chat's terminal install (`agentes-server`, `chat.agentes.server`) is never replaced. */
export const SERVICE_NAMES = { unit: "dougbot-server", label: "app.dougbot.server" } as const;
/** The names DougBot's service had before, which agentes.chat's still has: removed only when it runs this folder. */
export const LEGACY_SERVICE_NAMES = { unit: "agentes-server", label: "chat.agentes.server" } as const;

/** The server as a background service of the person's own account (never root). */
export function serviceDefinition(dir: string, manager: "systemd" | "launchd"): ServiceDefinition {
  return {
    ...SERVICE_NAMES,
    description: "DougBot",
    program: [join(PACKAGE, "bin", "dougbot-server")],
    args: ["--data", dir],
    env: [[SERVICE_ENV, manager]],
    // Stopped on purpose, a database that needs its upgrade or one another build migrated: starting again
    // can't help. A folder or a port in use can free up, so those start again.
    finalExits: [EXIT.ok, ...FINAL_EXITS],
  };
}

/**
 * Whether a service file (a launchd plist or a systemd unit) runs the server of `dir`: its `--data` is written as this
 * program writes it for `dir` (quoted or escaped alike), and nothing follows it.
 */
export function ownsFolder(text: string, dir: string): boolean {
  if (text.includes("<plist")) {
    return text.includes(`<string>--data</string>\n    <string>${escapeXml(dir)}</string>\n  </array>`);
  }
  const exec = text.split("\n").find((line) => line.startsWith("ExecStart=")) ?? "";
  return exec.endsWith(` --data ${quoteSystemdArg(dir)}`);
}

/** Exit codes after which a service isn't started again. */
const FINAL_EXITS: number[] = [EXIT.upgrade, EXIT.otherBuild];
/** Set in the service's environment: which system starts it. */
const SERVICE_ENV = "DOUGBOT_SERVER_SERVICE" as const;

/** launchd starts a service again after any exit but 0, so under it a final exit is 0 (its message is in the log). */
const serviceExit = (code: number) =>
  dougbotEnv(process.env, SERVICE_ENV) === "launchd" && FINAL_EXITS.includes(code) ? EXIT.ok : code;

async function service(action: string | undefined, dir: string): Promise<number> {
  const d = serviceDefinition(dir, process.platform === "darwin" ? "launchd" : "systemd");
  const print = (line: string) => console.log(line);
  if (process.platform !== "linux" && process.platform !== "darwin") {
    return fail(EXIT.error, "dougbot-server runs as a service on macOS and Linux.");
  }
  const {
    launchdPlistPath,
    removeUserService,
    startLaunchAgent,
    startUserUnit,
    systemdUnitPath,
    systemdUnitText,
    systemdUserAvailable,
    userServiceStatus,
  } = await import("../runner/service");
  const legacyFile =
    process.platform === "darwin"
      ? launchdPlistPath(os.homedir(), LEGACY_SERVICE_NAMES.label)
      : systemdUnitPath(os.homedir(), LEGACY_SERVICE_NAMES.unit);
  let legacy: typeof LEGACY_SERVICE_NAMES | null = null;
  try {
    if (ownsFolder(readFileSync(legacyFile, "utf8"), dir)) legacy = LEGACY_SERVICE_NAMES;
  } catch {
    // no legacy service file
  }
  if (action === "status") {
    print(userServiceStatus(d) ?? (legacy ? userServiceStatus(legacy) : null) ?? "Not installed.");
    return EXIT.ok;
  }
  if (action === "uninstall") {
    if (legacy) print(`Removed ${removeUserService(legacy)}.`);
    print(`Removed ${removeUserService(d)}.`);
    return EXIT.ok;
  }
  if (action !== "install") return fail(EXIT.error, USAGE);
  const [launcher = ""] = d.program;
  if (!existsSync(launcher)) return fail(EXIT.error, `Install DougBot first: ${launcher} isn't there.`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // The same folder under the older names: replaced, never run twice.
  if (legacy) print(`Removed ${removeUserService(legacy)}, this folder's service under its older name.`);
  if (process.platform === "darwin") {
    if (!startLaunchAgent(d, { print })) return EXIT.error;
    print(`DougBot starts at login now. Its log: ${nativeFiles(dir).log}`);
    return EXIT.ok;
  }
  if (!systemdUserAvailable()) {
    return fail(EXIT.error, `systemd's user manager isn't running here. Start it yourself: ${launcher} --data ${dir}`);
  }
  if (!startUserUnit(d.unit, systemdUnitText(d, "default.target"), { print })) return EXIT.error;
  // Without it, systemd stops the person's services when they log out, and starts them only at their login.
  const user = os.userInfo().username;
  const linger = Bun.spawnSync(["loginctl", "enable-linger", user], { stdout: "ignore", stderr: "ignore" });
  print(`DougBot starts with this computer now. Its log: ${nativeFiles(dir).log}`);
  if (linger.exitCode !== 0) print(`To keep it running after you log out, run as root: loginctl enable-linger ${user}`);
  return EXIT.ok;
}

/** What the launcher and the desktop app run (`server/native.js`): the command's exit code. */
export async function main(argv: string[]): Promise<number> {
  return serviceExit(await runCommand(argv));
}

async function runCommand(argv: string[]): Promise<number> {
  let parsed: ReturnType<typeof parseCommand>;
  try {
    parsed = parseCommand(argv);
  } catch (error) {
    return fail(EXIT.error, `${(error as Error).message}\n\n${USAGE}`);
  }
  const { command, values } = parsed;
  try {
    const action = command.join(" ");
    if (action === "version") {
      console.log(JSON.stringify({ version, pgMajor: PG_MAJOR, pglite: PGLITE_VERSION }));
      return EXIT.ok;
    }
    if (action === "help") {
      console.log(USAGE);
      return EXIT.ok;
    }
    const dir = values.data === undefined ? nativeDataFolder(os.homedir()) : expandHome(values.data);
    switch (action) {
      case "":
        return await run(dir, values["until-stdin-ends"] === true);
      case "migrate":
        return await migrate(dir);
      case "db dump":
        return await dump(dir, values.out);
      case "db restore":
        return values.in ? await restore(dir, values.in) : fail(EXIT.error, "db restore needs --in <file>.");
      case "db check":
        return await check(dir);
      case "telemetry":
        return await telemetry(dir);
      default:
        if (command[0] === "service" && command.length <= 2) return await service(command[1], dir);
        if (command[0] === "password-link" && command.length === 2) return await passwordLink(dir, command[1] ?? "");
        return fail(EXIT.error, USAGE);
    }
  } catch (error) {
    if (errorName(error) === "PgMajorMismatchError") return fail(EXIT.upgrade, (error as Error).message);
    if (errorName(error) === "DatabaseInUseError") return fail(EXIT.locked, (error as Error).message);
    return fail(EXIT.error, error instanceof Error ? error.message : String(error));
  }
}

function parseCommand(argv: string[]) {
  const { positionals, values } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      data: { type: "string" },
      out: { type: "string" },
      in: { type: "string" },
      help: { type: "boolean", short: "h" },
      "until-stdin-ends": { type: "boolean" },
    },
  });
  return { command: values.help ? ["help"] : positionals, values };
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
