import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const SERVER_DIR = resolve(import.meta.dir, "..");
const MAIN_PATH = join(SERVER_DIR, "src", "main.ts");
const PREPARE_DB_PATH = join(SERVER_DIR, "src", "prepare-db.ts");

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

const TEST_SECRET = "0123456789abcdef0123456789abcdef0123456789abcdef";

function runMain(args: string[], extraEnv: Record<string, string | undefined> = {}) {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) env[k] = v;
  }
  env.BUN_RUNTIME_TRANSPILER_CACHE_PATH = "0";
  for (const [k, v] of Object.entries(extraEnv)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  return Bun.spawnSync(["bun", MAIN_PATH, ...args], {
    cwd: SERVER_DIR,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
}

describe("apps/server/src/main.ts dynamic CLI dispatch", () => {
  test("main.ts has zero static top-level imports so CLI subcommands never eagerly load server boot graph", () => {
    const source = readFileSync(MAIN_PATH, "utf8");
    const scanned = new Bun.Transpiler({ loader: "ts" }).scanImports(source);
    const staticImports = scanned.filter((imp) => imp.kind === "import-statement").map((imp) => imp.path);
    expect(staticImports).toEqual([]);
  });

  test("prepare-db.ts has no static imports of @dougbot/engine, @dougbot/adapters, or ./start", () => {
    const source = readFileSync(PREPARE_DB_PATH, "utf8");
    const scanned = new Bun.Transpiler({ loader: "ts" }).scanImports(source);
    const staticImports = scanned.filter((imp) => imp.kind === "import-statement").map((imp) => imp.path);
    for (const heavy of ["@dougbot/engine", "@dougbot/adapters", "./start"]) {
      expect(staticImports).not.toContain(heavy);
    }
  });

  test("setup --help exits 0 quickly without loading server dependencies", () => {
    const proc = runMain(["setup", "--help"]);
    expect(proc.exitCode, proc.stderr.toString()).toBe(0);
    expect(proc.stdout.toString()).toContain("DougBot");
  });

  test("password-link validates email argument and exits 1 with usage message", () => {
    const proc = runMain(["password-link", "not-an-email"]);
    expect(proc.exitCode).toBe(1);
    expect(proc.stderr.toString()).toContain("password-link <email>");
  });

  test("wallet-relay-reattach validates arguments and exits 1 with usage message", () => {
    const proc = runMain(["wallet-relay-reattach"]);
    expect(proc.exitCode).toBe(1);
    expect(proc.stderr.toString()).toContain("wallet-relay-reattach <id> <address>");
  });

  test("admin-key reports missing ADMIN_COMMAND_KEY and exits 1", () => {
    const proc = runMain(["admin-key", "00000000-0000-0000-0000-000000000000"], {
      DATABASE_URL: "postgres://postgres:postgres@127.0.0.1:5432/dougbot",
      DOUGBOT_SECRET: TEST_SECRET,
      ADMIN_COMMAND_KEY: undefined,
    });
    expect(proc.exitCode).toBe(1);
    expect(proc.stderr.toString()).toContain("Set ADMIN_COMMAND_KEY first.");
  });

  test("bug-invites reports missing desk config and exits 1", () => {
    const proc = runMain(["bug-invites", "1"], {
      DATABASE_URL: "postgres://postgres:postgres@127.0.0.1:5432/dougbot",
      DOUGBOT_SECRET: TEST_SECRET,
      BUG_REPORTS_ORG_ID: undefined,
      BUG_REPORTS_AGENT_ID: undefined,
    });
    expect(proc.exitCode).toBe(1);
    expect(proc.stderr.toString()).toContain("This server takes no bug reports");
  });

  test("wallet-relay-attach validates argument and relay toggle and exits 1", () => {
    const proc = runMain(["wallet-relay-attach", "invalid"], {
      DATABASE_URL: "postgres://postgres:postgres@127.0.0.1:5432/dougbot",
      DOUGBOT_SECRET: TEST_SECRET,
      WALLET_RELAY_URL: "off",
    });
    expect(proc.exitCode).toBe(1);
    expect(proc.stderr.toString()).toContain("Give <id>.<secret>");
  });

  test("migrate runs migrations and prepares partitions against a fresh PGlite database and exits 0", () => {
    const dir = mkdtempSync(join(tmpdir(), "dougbot-main-migrate-"));
    tempDirs.push(dir);
    const proc = runMain(["migrate"], {
      DATABASE_URL: `pglite://${dir}`,
      DOUGBOT_SECRET: TEST_SECRET,
      LOG_LEVEL: "info",
    });
    expect(proc.exitCode, proc.stderr.toString()).toBe(0);
    expect(proc.stdout.toString()).toContain("applying database migrations");
  }, 60_000);

  test("default invocation without subcommand dispatches to startServer", () => {
    const proc = runMain([], {
      DATABASE_URL: undefined,
      DOUGBOT_SECRET: undefined,
    });
    // Missing required config causes startServer's loadConfig() to fail cleanly with non-zero exit.
    expect(proc.exitCode).not.toBe(0);
    expect(`${proc.stdout.toString()}\n${proc.stderr.toString()}`).toMatch(/DATABASE_URL|DOUGBOT_SECRET|config/i);
  }, 30_000);
});
