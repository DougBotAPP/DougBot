/**
 * `bun run typecheck`: every workspace's own `typecheck` script, a few at a time, instead of all of them at once.
 * One `tsc` of the engine or the web app holds 3 to 4 GB, and twenty at once on a computer that other sessions
 * share is what got them killed for memory. CI checks one package at a time (`.github/workflows/ci.yml`).
 *
 * - `--changed [base]`: only the workspaces with a file changed since `base` (default `origin/main`, committed or
 *   not, new files included) and the workspaces that depend on them. A change outside every workspace (the root's
 *   `package.json`, `tsconfig.base.json`, `bun.lock`) checks them all.
 * - `TYPECHECK_JOBS`: how many at once. By default one per 4 GB of available memory, between 1 and 4.
 */
import { existsSync, readFileSync } from "node:fs";
import { availableParallelism, freemem } from "node:os";
import { dirname, join, relative, resolve } from "node:path";

const ROOT = join(import.meta.dir, "..");

export interface Workspace {
  dir: string;
  name: string;
  deps: string[];
  typecheck: boolean;
}

type Manifest = {
  name?: string;
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
};

export function readWorkspaces(root = ROOT): Workspace[] {
  const out = Bun.spawnSync(["git", "ls-files", "--cached", "--others", "--exclude-standard", "*/package.json"], {
    cwd: root,
  });
  if (out.exitCode !== 0) throw new Error(`git ls-files failed: ${out.stderr.toString()}`);
  const dirs = out.stdout
    .toString()
    .split("\n")
    .filter((f) => f && !f.includes("node_modules/"))
    .map((f) => f.slice(0, -"/package.json".length))
    .sort();
  const list = dirs.flatMap((dir) => {
    const file = join(root, dir, "package.json");
    if (!existsSync(file)) return [];
    const m = JSON.parse(readFileSync(file, "utf8")) as Manifest;
    if (!m.name) return [];
    const deps = Object.keys({ ...m.dependencies, ...m.devDependencies, ...m.peerDependencies });
    return [{ dir, name: m.name, deps, typecheck: Boolean(m.scripts?.typecheck) }];
  });
  // Some files reach another workspace by a relative path (`../../packages/…`) instead of its name: that is a
  // dependency too, though no package.json lists it.
  const files = Bun.spawnSync(
    [
      "git",
      "grep",
      "-lE",
      "--untracked",
      `(from|import\\(|require\\()\\s*["']\\.\\./`,
      "--",
      "*.ts",
      "*.tsx",
      "*.mts",
      "*.js",
    ],
    { cwd: root },
  );
  for (const file of files.stdout.toString().split("\n").filter(Boolean)) {
    const from = ownerOf(list, file);
    if (!from) continue;
    const text = readFileSync(join(root, file), "utf8");
    for (const m of text.matchAll(/(?:from|import\(|require\()\s*["'](\.\.\/[^"']+)["']/g)) {
      const target = ownerOf(list, relative(root, resolve(root, dirname(file), m[1] ?? "")));
      if (target && target !== from && !from.deps.includes(target.name)) from.deps.push(target.name);
    }
  }
  return list;
}

function ownerOf(workspaces: Workspace[], file: string): Workspace | undefined {
  return workspaces.filter((w) => file.startsWith(`${w.dir}/`)).sort((a, b) => b.dir.length - a.dir.length)[0];
}

/** The workspaces a change to these files can break: the ones holding them and every one that depends on those. */
export function affected(workspaces: Workspace[], files: string[]): Workspace[] {
  const hit = new Set<string>();
  for (const file of files) {
    const w = ownerOf(workspaces, file);
    // Docs and READMEs outside the workspaces change no types; anything else at the root may change them all.
    if (!w) {
      if (/\.md$/.test(file) || file.startsWith("docs/")) continue;
      return workspaces;
    }
    hit.add(w.name);
  }
  let grew = true;
  while (grew) {
    grew = false;
    for (const w of workspaces) {
      if (!hit.has(w.name) && w.deps.some((d) => hit.has(d))) {
        hit.add(w.name);
        grew = true;
      }
    }
  }
  return workspaces.filter((w) => hit.has(w.name));
}

export function changedFiles(base: string, root = ROOT): string[] {
  const run = (args: string[]) => {
    const out = Bun.spawnSync(["git", ...args], { cwd: root });
    if (out.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${out.stderr.toString()}`);
    return out.stdout.toString().split("\n").filter(Boolean);
  };
  const mergeBase = run(["merge-base", base, "HEAD"])[0] ?? base;
  return [
    ...new Set([...run(["diff", "--name-only", mergeBase]), ...run(["ls-files", "--others", "--exclude-standard"])]),
  ].sort();
}

/** Available memory in GB: MemAvailable on Linux (free memory alone leaves out the page cache it can take back). */
function availableGb(): number {
  try {
    const line = readFileSync("/proc/meminfo", "utf8").match(/^MemAvailable:\s+(\d+) kB/m);
    if (line?.[1]) return Number(line[1]) / 1048576;
  } catch {}
  return freemem() / 1073741824;
}

export function defaultJobs(memGb = availableGb(), cores = availableParallelism()): number {
  return Math.max(1, Math.min(4, Math.floor(memGb / 4), cores));
}

async function main(argv: string[]) {
  const at = argv.indexOf("--changed");
  const base = at === -1 ? null : argv[at + 1] && !argv[at + 1]?.startsWith("-") ? argv[at + 1] : "origin/main";
  const all = readWorkspaces();
  const chosen = (base ? affected(all, changedFiles(base)) : all).filter((w) => w.typecheck);
  const jobs = Number(process.env.TYPECHECK_JOBS) || defaultJobs();
  if (chosen.length === 0) {
    console.log(`typecheck: nothing to check${base ? ` (no workspace changed since ${base})` : ""}`);
    return 0;
  }
  console.log(
    `typecheck: ${chosen.length} of ${all.filter((w) => w.typecheck).length} workspaces, ${jobs} at a time` +
      (base ? ` (changed since ${base} and their dependents)` : ""),
  );
  const failed: string[] = [];
  const queue = [...chosen];
  const worker = async () => {
    for (let w = queue.shift(); w; w = queue.shift()) {
      const t0 = performance.now();
      const proc = Bun.spawn(["bun", "run", "typecheck"], { cwd: join(ROOT, w.dir), stdout: "pipe", stderr: "pipe" });
      const [out, err, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      const secs = ((performance.now() - t0) / 1000).toFixed(1);
      // A package's output is printed whole when it ends, so two packages' errors never interleave.
      if (code !== 0) {
        failed.push(w.dir);
        process.stdout.write(`${out}${err}`);
      }
      console.log(`${code === 0 ? "ok  " : "FAIL"} ${w.dir} (${secs}s)`);
    }
  };
  await Promise.all(Array.from({ length: Math.min(jobs, chosen.length) }, worker));
  if (failed.length) console.log(`typecheck failed in: ${failed.join(", ")}`);
  return failed.length ? 1 : 0;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
