/**
 * First `bun test` preload (root `bunfig.toml`): attaches the DOM and loads
 * the DOM-sensitive libraries of the design system while it is attached, only
 * when the test run actually exercises browser-DOM code.
 * `apps/web/test/preload.ts` does the same for the web app; then
 * `preload-done.ts` detaches the DOM so backend tests never see a browser.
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

const TEST_FILE = /[._](?:test|spec)\.[cm]?[jt]sx?$/;
const JSX_FILE = /\.[cm]?[jt]sx$/;
const DOM_ROOT = /(?:^|\/)(?:apps\/(?:web|desktop|mobile|extension)|packages\/ui)(?:\/|$)/;
const NON_DOM_ROOT =
  /(?:^|\/)(?:apps\/server|packages\/(?:adapters|cli|client|config|db|engine|i18n|live|modules|providers|setup|tokens)|deploy|scripts|clients)(?:\/|$)/;
const DOM_CONTENT =
  /\b(?:setupDom|attachDom|domWindow|ownWindow|DOMParser|ResizeObserver|MutationObserver|HTMLElement|SVGElement)\b|@testing-library\/|happy-dom|react-dom|radix-ui|["']\.\.?\/(?:render|harness|dom)["']/;

const VALUE_FLAGS = new Set([
  "-r",
  "--preload",
  "--timeout",
  "--rerun-each",
  "--max-concurrency",
  "--concurrency",
  "--bail",
  "-t",
  "--test-name-pattern",
  "--shard",
  "--seed",
  "--reporter",
  "--reporter-outfile",
  "--coverage-reporter",
  "--coverage-dir",
  "-c",
  "--config",
  "--cwd",
  "--env-file",
  "--tsconfig-override",
  "--conditions",
  "--define",
]);

function readLinuxCmdline(): string[] | null {
  try {
    const raw = readFileSync("/proc/self/cmdline", "utf8");
    const parts = raw.split("\0").filter(Boolean);
    return parts.length > 0 ? parts : null;
  } catch {
    return null;
  }
}

export function extractTestTargets(cmdline: readonly string[]): string[] {
  const testIndex = cmdline.indexOf("test");
  if (testIndex < 0) return [];
  const targets: string[] = [];
  for (let i = testIndex + 1; i < cmdline.length; i++) {
    const arg = cmdline[i] ?? "";
    if (!arg) continue;
    if (arg === "--") {
      targets.push(...cmdline.slice(i + 1).filter(Boolean));
      break;
    }
    if (arg.startsWith("-")) {
      if (!arg.includes("=") && VALUE_FLAGS.has(arg)) i++;
      continue;
    }
    targets.push(arg);
  }
  return targets;
}

export function fileNeedsDom(
  filePath: string,
  readFile: (path: string) => string = (path) => readFileSync(path, "utf8"),
): boolean {
  const normalized = filePath.replace(/\\/g, "/");
  if (JSX_FILE.test(normalized)) return true;
  if (!DOM_ROOT.test(normalized)) return false;
  try {
    return DOM_CONTENT.test(readFile(filePath));
  } catch {
    return true;
  }
}

export interface PreloadDomContext {
  argv?: readonly string[];
  cmdline?: readonly string[] | null;
  cwd?: string;
  env?: Readonly<Record<string, string | undefined>>;
  readFile?: (path: string) => string;
}

/**
 * Decides whether to eagerly boot happy-dom, React DOM, Radix and Testing Library.
 * Inside `bun test --parallel` (`--test-worker --isolate`), `process.argv[1]` is always the exact
 * test file path, so all ~81% non-DOM test files skip DOM boot completely.
 */
export function shouldPreloadDom(ctx: PreloadDomContext = {}): boolean {
  const env = ctx.env ?? process.env;
  if (env.DOUGBOT_TEST_DOM === "1" || env.DOUGBOT_TEST_DOM === "true") return true;
  if (env.DOUGBOT_TEST_DOM === "0" || env.DOUGBOT_TEST_DOM === "false") return false;

  const argv = ctx.argv ?? process.argv;
  const cwd = ctx.cwd ?? process.cwd();
  const cmdline = ctx.cmdline === undefined ? readLinuxCmdline() : ctx.cmdline;
  const readFile = ctx.readFile ?? ((path: string) => readFileSync(path, "utf8"));
  const entryFile = argv[1] ?? "";

  if (cmdline !== null) {
    if (cmdline.includes("--test-worker")) {
      // A `--no-isolate` worker runs multiple files in one process; only an isolated worker owns a single file.
      if (cmdline.includes("--no-isolate")) return true;
      return entryFile && TEST_FILE.test(entryFile) ? fileNeedsDom(entryFile, readFile) : true;
    }

    const targets = extractTestTargets(cmdline);
    if (targets.length > 0) {
      return targets.some((target) => {
        const resolved = resolve(cwd, target);
        const normalized = resolved.replace(/\\/g, "/");
        if (TEST_FILE.test(normalized)) return fileNeedsDom(resolved, readFile);
        if (DOM_ROOT.test(normalized)) return true;
        if (NON_DOM_ROOT.test(normalized)) return false;
        // Unknown pattern filter (e.g. `bun test login`): fail open so DOM tests stay safe.
        return true;
      });
    }

    // No explicit targets (e.g. `bun test` in a package directory).
    return !NON_DOM_ROOT.test(cwd.replace(/\\/g, "/"));
  }

  // Non-Linux (macOS/Windows): `process.argv[1]` still identifies the active test file.
  if (entryFile && TEST_FILE.test(entryFile)) {
    const normalized = entryFile.replace(/\\/g, "/");
    if (NON_DOM_ROOT.test(normalized)) return false;
    return true;
  }
  return true;
}

if (shouldPreloadDom()) {
  const { attachDom } = await import("./dom");
  attachDom();
  await import("react-dom/client");
  await import("radix-ui");
  await import("@testing-library/react");
  await import("@testing-library/user-event");
} else {
  // Skip the paired `preload-done.ts` teardown so it does not import `happy-dom` just to detach a never-attached DOM.
  plugin({
    name: "skip-preload-done",
    setup(build) {
      build.onLoad({ filter: /packages[\\/]ui[\\/]testing[\\/]preload-done\.ts$/ }, () => ({
        contents: "export {};",
        loader: "js",
      }));
    },
  });
}
