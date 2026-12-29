/**
 * Which test files CI runs: every `bun test` of `.github/workflows/ci.yml`, with the variables its command names
 * (`$PATHS`) and the folders a step adds (`paths+=(…)`), against every test file in the repository. A test file no job
 * runs is a suite that can break unseen; `check-ci-tests.test.ts` fails on one.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
/** The variable that puts a test on a real PostgreSQL server (docs/adr/0003-testing-with-pglite.md). */
const SERVER_VAR = "TEST_DATABASE_URL";
/** What `bun test` takes for a test file. */
const TEST_FILE = /[._](?:test|spec)\.[cm]?[jt]sx?$/;
/**
 * A path in a `bun test` command: anything under a top folder of the repository, or the folder itself when written
 * as `./deploy` (a bare word like "apps" is prose, not a path).
 */
const PATH =
  /(?<![\w/.-])(?:\.\/(?:apps|packages|scripts|deploy|clients)(?:\/[\w.*/-]+)?|(?:apps|packages|scripts|deploy|clients)\/[\w.*/-]+)/g;

/** A step's commands: comments and preloaded files left out, lines ending in `\` joined. */
const commands = (run: string) =>
  run
    .replace(/\\\n\s*/g, " ")
    .replace(/--preload[= ]\S+/g, "")
    .split("\n")
    .filter((line) => !line.trim().startsWith("#"));

/** The test files git knows, new ones not committed yet included. */
export function testFiles(root = ROOT): string[] {
  const out = Bun.spawnSync(["git", "ls-files", "--cached", "--others", "--exclude-standard"], { cwd: root });
  if (out.exitCode !== 0) throw new Error(`git ls-files failed: ${out.stderr.toString()}`);
  return [...new Set(out.stdout.toString().split("\n"))].filter((f) => TEST_FILE.test(f)).sort();
}

type Step = { run?: string; env?: Record<string, unknown> };
export type Job = {
  env?: Record<string, unknown>;
  steps?: Step[];
  needs?: string | string[];
  services?: Record<string, { image?: string }>;
};

export const ciJobs = (yamlText: string) => (Bun.YAML.parse(yamlText) as { jobs?: Record<string, Job> }).jobs ?? {};

export interface TestRun {
  job: string;
  /** Files, folders (Bun looks inside them) and shell globs. */
  paths: string[];
  /** Whether it runs on a real PostgreSQL server. */
  onServer: boolean;
}

/** Each step that runs `bun test`, with the paths it hands over. */
export function ciTestRuns(yamlText: string): TestRun[] {
  const runs: TestRun[] = [];
  for (const [name, job] of Object.entries(ciJobs(yamlText))) {
    for (const step of job.steps ?? []) {
      const lines = commands(step.run ?? "");
      const tests = lines.filter((line) => /\bbun test\b/.test(line));
      if (tests.length === 0) continue;
      const env = { ...(job.env ?? {}), ...(step.env ?? {}) };
      const named = Object.entries(env)
        .filter(([key]) => tests.some((line) => new RegExp(`\\$\\{?${key}\\b`).test(line)))
        .map(([, value]) => String(value));
      // Where a step gathers its folders first.
      const added = lines.filter((line) => /\bpaths\+?=\(/.test(line));
      const paths = [...tests, ...added, ...named].flatMap((text) => text.match(PATH) ?? []);
      runs.push({
        job: name,
        paths: [...new Set(paths.map((p) => p.replace(/^\.\//, "").replace(/\/+$/, "")))].sort(),
        onServer: SERVER_VAR in env,
      });
    }
  }
  return runs;
}

const globCache = new Map<string, RegExp>();

const globRegex = (glob: string): RegExp => {
  let re = globCache.get(glob);
  if (!re) {
    re = new RegExp(`^${glob.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*")}$`);
    globCache.set(glob, re);
  }
  return re;
};

/** Whether `bun test <path>` runs `file`: the file itself, a glob that matches it, or a folder above it. */
export function covers(path: string, file: string): boolean {
  if (path.includes("*")) return globRegex(path).test(file);
  return file === path || (file.startsWith(path) && file.charCodeAt(path.length) === 47);
}

/** The test files none of these runs covers. */
export function notRun(files: readonly string[], runs: readonly TestRun[]): string[] {
  const exact = new Set<string>();
  const dirs = new Set<string>();
  const seenGlobs = new Set<string>();
  const globs: RegExp[] = [];
  for (const r of runs) {
    for (const p of r.paths) {
      if (p.includes("*")) {
        if (!seenGlobs.has(p)) {
          seenGlobs.add(p);
          globs.push(globRegex(p));
        }
      } else {
        exact.add(p);
        if (!TEST_FILE.test(p)) dirs.add(p);
      }
    }
  }
  const missing: string[] = [];
  outer: for (const f of files) {
    if (exact.has(f)) continue;
    if (dirs.size > 0) {
      for (let slash = f.indexOf("/"); slash !== -1; slash = f.indexOf("/", slash + 1)) {
        if (dirs.has(f.slice(0, slash))) continue outer;
      }
    }
    for (let i = 0; i < globs.length; i++) {
      if ((globs[i] as RegExp).test(f)) continue outer;
    }
    missing.push(f);
  }
  return missing;
}

/** Whether a test file leaves tests out when there is no real server. */
export const needsServer = (source: string) => source.includes(`process.env.${SERVER_VAR}`) && /skipIf\(!/.test(source);

export const readRepo = (path: string) => readFileSync(join(ROOT, path), "utf8");
export const readCi = () => readRepo(".github/workflows/ci.yml");
