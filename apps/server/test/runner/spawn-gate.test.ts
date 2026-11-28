import { expect, test } from "bun:test";
import { type EventEmitter, once } from "node:events";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { execFile, execFileSync, runnerSpawnOptions, spawn, spawnSync } from "../../runner/spawn";

/**
 * Every process the runner starts goes through `runner/spawn.ts` (no console window on Windows, no `detached`
 * there unless it must outlive the runner). A file that imports `node:child_process` or calls `Bun.spawn` itself
 * would bring the popping windows back, so this reads every runner file.
 */
const RUNNER = path.join(import.meta.dir, "../../runner");
const GATE = "spawn.ts";

function runnerFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return runnerFiles(full);
    return /\.(?:ts|tsx|mts|js|mjs)$/.test(entry.name) && !entry.name.endsWith(".d.ts") ? [full] : [];
  });
}

const transpiler = new Bun.Transpiler({ loader: "ts" });

test("no runner file starts a process except through runner/spawn.ts", () => {
  const files = runnerFiles(RUNNER).filter((file) => path.relative(RUNNER, file) !== GATE);
  expect(files.length).toBeGreaterThan(50);
  const offenders: string[] = [];
  for (const file of files) {
    const source = readFileSync(file, "utf8");
    const name = path.relative(RUNNER, file);
    // Imports and requires as the module really has them: type-only imports are gone, and a program's text in a
    // string (the task wrapper's) isn't one.
    for (const imported of transpiler.scanImports(source)) {
      if (/^(?:node:)?child_process$/.test(imported.path)) offenders.push(`${name}: imports ${imported.path}`);
    }
    const code = transpiler.transformSync(source);
    if (/\bBun\s*\.\s*spawn(?:Sync)?\b/.test(code)) offenders.push(`${name}: calls Bun.spawn`);
    if (/\bwindowsHide\s*:\s*false\b/.test(code)) offenders.push(`${name}: windowsHide: false`);
  }
  expect(offenders).toEqual([]);
});

test("the options always hide the window, and drop detached on Windows unless the child outlives the runner", () => {
  expect(runnerSpawnOptions(undefined, false, "linux")).toEqual({ windowsHide: true });
  expect(runnerSpawnOptions({ detached: true, windowsHide: false }, false, "linux")).toEqual({
    detached: true,
    windowsHide: true,
  });
  expect(runnerSpawnOptions({ detached: true, cwd: "C:\\x" }, false, "win32")).toEqual({
    cwd: "C:\\x",
    windowsHide: true,
  });
  expect(runnerSpawnOptions({ detached: true }, true, "win32")).toEqual({ detached: true, windowsHide: true });
});

const node = process.execPath;
const PRINT = "process.stdout.write(process.argv.slice(1).join(','))";

test("spawn and spawnSync keep their arguments in every shape", async () => {
  expect(spawnSync(node, ["-e", PRINT, "a", "b"], { encoding: "utf8" }).stdout).toBe("a,b");
  expect(spawnSync(node, ["-e", PRINT, "c"]).stdout.toString()).toBe("c");
  const child = spawn(node, ["-e", PRINT, "d"], { stdio: ["ignore", "pipe", "ignore"] });
  let out = "";
  child.stdout?.on("data", (b: Buffer) => {
    out += b.toString();
  });
  await once(child as unknown as EventEmitter, "close");
  expect(out).toBe("d");
});

test("execFile with and without options, with a callback and through promisify", async () => {
  const viaCallback = await new Promise<string>((resolve, reject) =>
    execFile(node, ["-e", PRINT, "e"], (err, stdout) => (err ? reject(err) : resolve(String(stdout)))),
  );
  expect(viaCallback).toBe("e");
  const withOpts = await new Promise<string>((resolve, reject) =>
    execFile(node, ["-e", PRINT, "f"], { encoding: "utf8" }, (err, stdout) => (err ? reject(err) : resolve(stdout))),
  );
  expect(withOpts).toBe("f");
  const promised = await promisify(execFile)(node, ["-e", PRINT, "g"], { encoding: "utf8" });
  expect(promised.stdout).toBe("g");
  expect(execFileSync(node, ["-e", PRINT, "h"], { encoding: "utf8" })).toBe("h");
});
