import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";

/*
 * The tests' Doug team texts (docs/adr/doug-0063-protected-house-material.md §5): the real ones are not in this
 * repository, so test processes that run engine, server or deploy suites start with stand-ins made here, one per
 * template and house skill, each its own words (a template's names itself in capitals, as the real ones do).
 * Loaded by the root `bunfig.toml`'s preload; non-engine/non-server tests skip eager parsing of `files.gen.ts`
 * and build on demand if `TEST_DOUG_TEAM_TEXTS` is imported directly.
 */

const WORDS =
  "marca peça capa ritmo grade tom texto prazo cliente prova revisão entrega cor fonte foto corte trilha roteiro funil campanha verba lance público criativo teste relatório meta canal conta venda caixa margem fluxo rotina pauta estilo contraste respiro tipografia legenda gancho promessa oferta escala".split(
    " ",
  );

/** A text of `n` words picked by a generator seeded with `seed`: the same every run, different for every seed. */
function words(seed: string, n: number) {
  let h = 2166136261;
  for (const c of seed) h = Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0;
  const out: string[] = [];
  for (let i = 0; i < n; i++) {
    h = Math.imul(h ^ (h >>> 15), 2246822507) >>> 0;
    h = Math.imul(h ^ (h >>> 13), 3266489909) >>> 0;
    out.push(WORDS[h % WORDS.length] as string);
  }
  return out.join(" ");
}

const nameOf = (text: string) => /^name:\s*(.+)$/m.exec(text)?.[1]?.trim() ?? "";

interface TestDougTeamTexts {
  agents: Record<string, string>;
  skills: Record<string, string>;
}

const TEST_FILE = /[._](?:test|spec)\.[cm]?[jt]sx?$/;
const DOUG_TEAM_TARGET =
  /(?:^|\/)(?:packages\/engine|apps\/server|deploy)(?:\/|$)|(?:^|\/)apps\/web\/test\/live-real-server\.test\.tsx$/;
const KNOWN_NON_ENGINE_ROOT =
  /(?:^|\/)(?:apps\/(?:web|mobile|desktop|extension)|packages\/(?:adapters|cli|client|config|db|i18n|live|modules|providers|setup|tokens|ui)|scripts|clients)(?:\/|$)/;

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

function extractTargets(cmdline: readonly string[]): string[] {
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

export function shouldPreloadDougTeamTexts(
  ctx: { argv?: readonly string[]; cmdline?: readonly string[] | null; cwd?: string } = {},
): boolean {
  const argv = ctx.argv ?? process.argv;
  const cwd = ctx.cwd ?? process.cwd();
  const cmdline = ctx.cmdline === undefined ? readLinuxCmdline() : ctx.cmdline;
  const entryFile = (argv[1] ?? "").replace(/\\/g, "/");

  if (cmdline !== null) {
    if (cmdline.includes("--test-worker")) {
      if (cmdline.includes("--no-isolate")) return true;
      return entryFile && TEST_FILE.test(entryFile) ? DOUG_TEAM_TARGET.test(entryFile) : true;
    }
    if (cmdline.includes("test")) {
      const targets = extractTargets(cmdline);
      if (targets.length > 0) {
        return targets.some((target) => {
          const normalized = resolve(cwd, target).replace(/\\/g, "/");
          if (DOUG_TEAM_TARGET.test(normalized)) return true;
          return !KNOWN_NON_ENGINE_ROOT.test(normalized);
        });
      }
      const normCwd = cwd.replace(/\\/g, "/");
      if (DOUG_TEAM_TARGET.test(normCwd)) return true;
      return !KNOWN_NON_ENGINE_ROOT.test(normCwd);
    }
    // Non-test script import (e.g. `packages/engine/eval/craft.ts`): always preload.
    return true;
  }

  if (entryFile && TEST_FILE.test(entryFile)) {
    if (DOUG_TEAM_TARGET.test(entryFile)) return true;
    return !KNOWN_NON_ENGINE_ROOT.test(entryFile);
  }
  return true;
}

function buildFrom(agentFiles: Record<string, string>, skillFiles: Record<string, string>): TestDougTeamTexts {
  return {
    agents: Object.fromEntries(
      Object.entries(agentFiles).map(([handle, text]) => [
        handle,
        `# ${nameOf(text).toUpperCase()}\n\n${words(handle, 220)}.\n\n## Como trabalha\n${words(`${handle}:2`, 180)}.`,
      ]),
    ),
    skills: Object.fromEntries(
      Object.keys(skillFiles).map((slug) => [
        slug,
        `# ${slug}\n\n${words(slug, 200)}.\n\n## Passos\n${words(`${slug}:2`, 160)}.`,
      ]),
    ),
  };
}

let cached: TestDougTeamTexts | null = null;
const requireHere = createRequire(import.meta.url);

function ensureTexts(): TestDougTeamTexts {
  if (cached) return cached;
  const { AGENT_FILES, SKILL_FILES } = requireHere("../src/doug-team/files.gen") as {
    AGENT_FILES: Record<string, string>;
    SKILL_FILES: Record<string, string>;
  };
  const { setDougTeamTexts } = requireHere("../src/doug-team/texts") as {
    setDougTeamTexts: (texts: TestDougTeamTexts) => void;
  };
  cached = buildFrom(AGENT_FILES, SKILL_FILES);
  setDougTeamTexts(cached);
  return cached;
}

if (shouldPreloadDougTeamTexts()) {
  const [{ AGENT_FILES, SKILL_FILES }, { setDougTeamTexts }] = await Promise.all([
    import("../src/doug-team/files.gen"),
    import("../src/doug-team/texts"),
  ]);
  cached = buildFrom(AGENT_FILES, SKILL_FILES);
  setDougTeamTexts(cached);
}

export const TEST_DOUG_TEAM_TEXTS: TestDougTeamTexts = new Proxy({} as TestDougTeamTexts, {
  get(_target, prop, receiver) {
    return Reflect.get(ensureTexts(), prop, receiver);
  },
  has(_target, prop) {
    return Reflect.has(ensureTexts(), prop);
  },
  ownKeys() {
    return Reflect.ownKeys(ensureTexts());
  },
  getOwnPropertyDescriptor(_target, prop) {
    return Reflect.getOwnPropertyDescriptor(ensureTexts(), prop);
  },
});
