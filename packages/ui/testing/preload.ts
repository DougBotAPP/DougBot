/**
 * First `bun test` preload (root `bunfig.toml`): attaches the DOM and loads
 * the DOM-sensitive libraries of the design system while it is attached.
 * `apps/web/test/preload.ts` does the same for the web app; then
 * `preload-done.ts` detaches the DOM so backend tests never see a browser.
 *
 * Non-DOM runs whose explicit targets all resolve strictly inside backend/script
 * roots (and carry no `.tsx`/`.jsx` extension) skip the eager happy-dom +
 * React/Radix imports to save startup time and memory. Set `DOUGBOT_TEST_DOM=1`
 * to force eager DOM preload unconditionally.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { plugin } from "bun";

// Pages may import their own stylesheet (the landing page does); tests have no CSS, so `.css` loads as an empty module.
plugin({
  name: "css-stub",
  setup(build) {
    build.onLoad({ filter: /\.css$/ }, () => ({ contents: "export default {};", loader: "js" }));
  },
});
// A Vite `?url` import (a file the build serves as is, like mermaid's bundle) is only its address: tests never run it.
plugin({
  name: "url-import",
  setup(build) {
    build.onResolve({ filter: /[?&]url\b/ }, (args) => ({ path: args.path, namespace: "url-import" }));
    build.onLoad({ filter: /.*/, namespace: "url-import" }, (args) => ({
      contents: `export default ${JSON.stringify(`/assets/${args.path.replace(/\?.*$/, "").split("/").pop()}`)};`,
      loader: "js",
    }));
  },
});

const NON_DOM_ROOT = /(?:^|\/)(?:apps\/server|packages\/(?:engine|db|shared)|scripts)(?:\/|$)/;

const VALUE_FLAGS = new Set([
  "-c",
  "--config",
  "-r",
  "--preload",
  "-t",
  "--test-name-pattern",
  "--timeout",
  "--rerun-each",
  "--concurrency",
  "--max-concurrency",
  "--shard",
  "--reporter",
  "--reporter-outfile",
  "--coverage-dir",
  "--coverage-reporter",
  "--coverage-threshold",
  "--env-file",
]);

function readLinuxCmdline(): string[] | null {
  if (process.platform !== "linux") return null;
  try {
    return readFileSync("/proc/self/cmdline", "utf8").split("\0").filter(Boolean);
  } catch {
    return null;
  }
}

/**
 * Strictly conservative check: returns `false` (skipping eager DOM preload) ONLY when
 * neither `DOUGBOT_TEST_DOM=1` nor `GEOMETRY_OUT` is set AND every explicit test target
 * (or `cwd` when no targets are passed) resolves strictly inside the allowlisted non-DOM
 * roots without a `.tsx`/`.jsx` extension.
 */
export function shouldPreloadDom(
  cmdline: readonly string[] | null,
  cwd: string,
  env: Record<string, string | undefined>,
): boolean {
  if (env.DOUGBOT_TEST_DOM === "1" || env.GEOMETRY_OUT) return true;
  const normCwd = cwd.replaceAll("\\", "/");
  if (!cmdline) return !NON_DOM_ROOT.test(normCwd);

  const testIdx = cmdline.indexOf("test", 1);
  const args = testIdx >= 0 ? cmdline.slice(testIdx + 1) : cmdline.slice(1);
  const targets: string[] = [];
  let flagsEnded = false;

  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? "";
    if (!flagsEnded && a === "--") {
      flagsEnded = true;
      continue;
    }
    if (!flagsEnded && a.startsWith("-")) {
      if (a === "--cwd" || a.startsWith("--cwd=")) return true;
      if (VALUE_FLAGS.has(a)) i++;
      continue;
    }
    targets.push(a);
  }

  if (targets.length === 0) return !NON_DOM_ROOT.test(normCwd);

  for (const t of targets) {
    if (/\.(?:tsx|jsx)$/i.test(t)) return true;
    const full = resolve(cwd, t).replaceAll("\\", "/");
    if (!NON_DOM_ROOT.test(full)) return true;
  }
  return false;
}

if (shouldPreloadDom(readLinuxCmdline(), process.cwd(), process.env)) {
  const { attachDom } = await import("./dom");
  attachDom();
  await import("react-dom/client");
  await import("radix-ui");
  await import("@testing-library/react");
  await import("@testing-library/user-event");
}
