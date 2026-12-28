import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createFakeProvider } from "../src/fake";
import { ProviderError } from "../src/index";
import { ProviderError as DirectProviderError, type ModelMessage, type ModelRequest } from "../src/types";

const ROOT = join(import.meta.dir, "../../..");
const readRepo = (rel: string) => readFileSync(join(ROOT, rel), "utf8");

// Loaded dynamically so `packages/providers` typecheck does not compile DOM/engine test files.
const PRELOAD_MODULE = "../../ui/testing/preload";
const DOUG_TEAM_MODULE = "../../engine/test/doug-team-texts";
const { fileNeedsDom, shouldPreloadDom } = (await import(PRELOAD_MODULE)) as {
  fileNeedsDom: (filePath: string) => boolean;
  shouldPreloadDom: (ctx?: {
    argv?: readonly string[];
    cmdline?: readonly string[] | null;
    cwd?: string;
    env?: Readonly<Record<string, string | undefined>>;
  }) => boolean;
};
const { shouldPreloadDougTeamTexts, TEST_DOUG_TEAM_TEXTS } = (await import(DOUG_TEAM_MODULE)) as {
  shouldPreloadDougTeamTexts: (ctx?: {
    argv?: readonly string[];
    cmdline?: readonly string[] | null;
    cwd?: string;
  }) => boolean;
  TEST_DOUG_TEAM_TEXTS: { agents: Record<string, string>; skills: Record<string, string> };
};

describe("FakeProvider shallow request snapshot", () => {
  test("snapshots messages, system array, and tools without deep-cloning tool schemas", async () => {
    const fake = createFakeProvider();
    const schemaObj: Record<string, unknown> = { type: "object", properties: { query: { type: "string" } } };
    const tools: NonNullable<ModelRequest["tools"]> = [
      { name: "search", description: "Search docs", inputSchema: schemaObj },
    ];
    const system = [{ text: "Be concise.", cache: true as const }];
    const messages: ModelMessage[] = [{ role: "user", content: "First turn" }];
    const controller = new AbortController();

    await fake.stream(
      {
        model: "claude-haiku-5-5",
        system,
        messages,
        tools,
        maxTokens: 256,
        signal: controller.signal,
      },
      { apiKey: "sk-test", onDelta: () => {} },
    );

    // Mutate caller arrays after the call, mirroring multi-turn executor appends.
    messages.push({ role: "assistant", content: "Echo: First turn." });
    tools.push({ name: "extra", description: "Extra", inputSchema: { type: "object" } });
    system.push({ text: "Second block", cache: true });

    const recorded = fake.calls[0]?.request;
    expect(recorded).toBeDefined();
    expect(recorded?.signal).toBeUndefined();
    expect(recorded?.messages).toHaveLength(1);
    expect(recorded?.tools).toHaveLength(1);
    expect(recorded?.system).toHaveLength(1);
    // Schema object reference is shared rather than recursively structuredCloned.
    expect(recorded?.tools?.[0]?.inputSchema).toBe(schemaObj);
  });
});

describe("DOM and Doug-team test preload gating", () => {
  const isolatedCmd = (file: string) => ({
    argv: ["/usr/bin/bun", file],
    cmdline: ["/usr/bin/bun", "test", "--test-worker", "--isolate", "--preload", "./packages/ui/testing/preload.ts"],
    cwd: ROOT,
    env: {},
  });

  test("skips DOM preload for non-DOM files under --test-worker --isolate", () => {
    expect(shouldPreloadDom(isolatedCmd(join(ROOT, "packages/engine/test/runs.test.ts")))).toBe(false);
    expect(shouldPreloadDom(isolatedCmd(join(ROOT, "apps/server/test/api.test.ts")))).toBe(false);
    expect(shouldPreloadDom(isolatedCmd(join(ROOT, "packages/db/test/date-params.test.ts")))).toBe(false);
    expect(shouldPreloadDom(isolatedCmd(join(ROOT, "packages/providers/test/providers.test.ts")))).toBe(false);
    expect(shouldPreloadDom(isolatedCmd(join(ROOT, "apps/web/test/head-order.test.ts")))).toBe(false);
    expect(shouldPreloadDom(isolatedCmd(join(ROOT, "apps/mobile/test/features/chat-freshness.test.ts")))).toBe(false);
  });

  test("enables DOM preload for .tsx and DOM-using .ts files", () => {
    expect(shouldPreloadDom(isolatedCmd(join(ROOT, "apps/web/test/message-markdown.test.tsx")))).toBe(true);
    expect(shouldPreloadDom(isolatedCmd(join(ROOT, "packages/ui/test/button.test.tsx")))).toBe(true);
    expect(shouldPreloadDom(isolatedCmd(join(ROOT, "apps/extension/test/panel-sessions.test.ts")))).toBe(true);
    expect(shouldPreloadDom(isolatedCmd(join(ROOT, "apps/mobile/test/features/decision-search.test.ts")))).toBe(true);
    expect(shouldPreloadDom(isolatedCmd(join(ROOT, "apps/web/test/locale-preload.test.ts")))).toBe(true);
    expect(fileNeedsDom(join(ROOT, "apps/web/test/head-order.test.ts"))).toBe(false);
    expect(fileNeedsDom(join(ROOT, "apps/extension/test/panel-chat.test.ts"))).toBe(true);
  });

  test("honors DOUGBOT_TEST_DOM overrides and fails open under --no-isolate", () => {
    const nonDom = isolatedCmd(join(ROOT, "packages/providers/test/providers.test.ts"));
    expect(shouldPreloadDom({ ...nonDom, env: { DOUGBOT_TEST_DOM: "1" } })).toBe(true);

    const dom = isolatedCmd(join(ROOT, "apps/web/test/message-markdown.test.tsx"));
    expect(shouldPreloadDom({ ...dom, env: { DOUGBOT_TEST_DOM: "0" } })).toBe(false);

    expect(
      shouldPreloadDom({
        argv: ["/usr/bin/bun", join(ROOT, "packages/engine/test/runs.test.ts")],
        cmdline: ["/usr/bin/bun", "test", "--test-worker", "--no-isolate"],
        cwd: ROOT,
        env: {},
      }),
    ).toBe(true);
  });

  test("handles serial Linux runs and non-Linux fallback via process.argv[1]", () => {
    expect(
      shouldPreloadDom({
        argv: ["/usr/bin/bun", join(ROOT, "packages/engine/test/runs.test.ts")],
        cmdline: ["bun", "test", "packages/engine", "packages/db"],
        cwd: ROOT,
        env: {},
      }),
    ).toBe(false);

    expect(
      shouldPreloadDom({
        argv: ["/usr/bin/bun", join(ROOT, "apps/mobile/test/a.test.ts")],
        cmdline: ["bun", "test", "--timeout", "20000", "apps/mobile/test", "apps/desktop/test"],
        cwd: ROOT,
        env: {},
      }),
    ).toBe(true);

    // macOS / Windows (`cmdline === null`)
    expect(
      shouldPreloadDom({
        argv: ["/usr/bin/bun", join(ROOT, "packages/engine/test/runs.test.ts")],
        cmdline: null,
        cwd: ROOT,
        env: {},
      }),
    ).toBe(false);
    expect(
      shouldPreloadDom({
        argv: ["/usr/bin/bun", join(ROOT, "apps/web/test/head-order.test.ts")],
        cmdline: null,
        cwd: ROOT,
        env: {},
      }),
    ).toBe(true);
  });

  test("gates Doug-team text preload to engine, server, deploy, and live-real-server tests", () => {
    expect(shouldPreloadDougTeamTexts(isolatedCmd(join(ROOT, "packages/engine/test/runs.test.ts")))).toBe(true);
    expect(shouldPreloadDougTeamTexts(isolatedCmd(join(ROOT, "apps/server/test/api.test.ts")))).toBe(true);
    expect(shouldPreloadDougTeamTexts(isolatedCmd(join(ROOT, "deploy/publish-image.test.ts")))).toBe(true);
    expect(shouldPreloadDougTeamTexts(isolatedCmd(join(ROOT, "apps/web/test/live-real-server.test.tsx")))).toBe(true);

    expect(shouldPreloadDougTeamTexts(isolatedCmd(join(ROOT, "apps/web/test/head-order.test.ts")))).toBe(false);
    expect(shouldPreloadDougTeamTexts(isolatedCmd(join(ROOT, "packages/ui/test/button.test.tsx")))).toBe(false);
    expect(shouldPreloadDougTeamTexts(isolatedCmd(join(ROOT, "packages/providers/test/providers.test.ts")))).toBe(
      false,
    );
    expect(
      shouldPreloadDougTeamTexts(isolatedCmd(join(ROOT, "apps/mobile/test/features/chat-freshness.test.ts"))),
    ).toBe(false);

    // Lazy proxy still serves exact TEST_DOUG_TEAM_TEXTS shape on demand.
    expect(Object.keys(TEST_DOUG_TEAM_TEXTS).sort()).toEqual(["agents", "skills"]);
    expect(Object.keys(TEST_DOUG_TEAM_TEXTS.agents).length).toBeGreaterThan(0);
    expect(Object.keys(TEST_DOUG_TEAM_TEXTS.skills).length).toBeGreaterThan(0);
    const cloned = { ...TEST_DOUG_TEAM_TEXTS };
    expect(cloned.agents).toBe(TEST_DOUG_TEAM_TEXTS.agents);
  });

  test("this non-DOM test process never initialized happy-dom", () => {
    expect((globalThis as Record<string, unknown>).__agentesDom).toBeUndefined();
  });
});

describe("19-file barrel detox", () => {
  const DETOX_FILES = [
    "packages/engine/src/verify-delivery.ts",
    "packages/engine/src/session-screening.ts",
    "packages/engine/src/run-plan.ts",
    "packages/engine/src/vault/refusals.ts",
    "packages/engine/src/vault/seal.ts",
    "packages/engine/src/streams.ts",
    "packages/engine/src/studio-review.ts",
    "packages/engine/src/gif-key.ts",
    "packages/engine/src/live/web-pictures.ts",
    "packages/engine/src/web-push.ts",
    "packages/engine/src/turn-failure.ts",
    "packages/engine/src/office/xls-formula.ts",
    "apps/server/scripts/data-check.ts",
    "apps/server/scripts/autonomy-report.ts",
    "apps/server/scripts/doug-braco-direito.ts",
    "apps/server/scripts/smoke.ts",
    "apps/server/src/cloudflared.ts",
    "apps/server/src/http/human-check.ts",
    "apps/server/src/push-senders.ts",
  ];

  test("none of the 19 detoxed files imports mega-barrels", () => {
    const barrelRe = /from\s+["']@dougbot\/(?:adapters|providers|live|engine)["']/;
    for (const file of DETOX_FILES) {
      expect(readRepo(file)).not.toMatch(barrelRe);
    }
  });

  test("direct subpath imports share identical error class identity with barrel exports", () => {
    expect(DirectProviderError).toBe(ProviderError);
    const err = new DirectProviderError("rate limited", true, 429);
    expect(err instanceof ProviderError).toBe(true);
  });
});

describe("Dockerfile and CI workflow optimizations", () => {
  test("Dockerfile uses --omit=peer production filter, minified builds, and bundled server entrypoint", () => {
    const df = readRepo("Dockerfile");
    expect(df).toContain("--production --filter '@dougbot/server' --filter '@dougbot/clients' --omit=peer");
    expect(df).toContain("bun build apps/server/runner/main.ts --target=node --minify");
    expect(df).toContain("bun build packages/setup/src/index.ts --target=node --minify");
    expect(df).toContain("bun build packages/cli/src/index.ts --target=node --minify");
    expect(df).toContain(
      "bun build apps/server/src/main.ts apps/server/src/freeze-watch-worker.ts --target=bun --minify",
    );
    expect(df).toContain('ENTRYPOINT ["bun", "/app/apps/server/dist/main.js"]');
  });

  test("ci.yml scopes install profiles and decouples test-apps from test-web/test-geometry", () => {
    const raw = readRepo(".github/workflows/ci.yml");
    const parsed = Bun.YAML.parse(raw) as { jobs: Record<string, { needs?: string | string[] }> };
    expect(parsed.jobs["test-apps"]).toBeDefined();
    expect(parsed.jobs["test-geometry"]?.needs).toEqual(["changes", "test-web"]);
    expect(parsed.jobs.done?.needs).toContain("test-apps");
    for (const prefix of [
      "bun-backend-",
      "bun-web-",
      "bun-geometry-",
      "bun-desktop-",
      "bun-apps-",
      "bun-server-min-",
    ]) {
      expect(raw).toContain(prefix);
    }
  });

  test("desktop.yml scopes installs and compiles runners with --minify --bytecode", () => {
    const raw = readRepo(".github/workflows/desktop.yml");
    const parsed = Bun.YAML.parse(raw) as { jobs: Record<string, unknown> };
    expect(parsed.jobs.macos).toBeDefined();
    expect(parsed.jobs.windows).toBeDefined();
    expect(parsed.jobs.linux).toBeDefined();
    expect(raw).toContain("--omit=peer --cpu=\"*\" --filter '@dougbot/desktop' --filter '@dougbot/server'");
    expect(raw).toContain("bun build --compile --minify --bytecode --target=bun-darwin-arm64");
    expect(raw).toContain("bun build --compile --minify --bytecode --target=bun-windows-x64-baseline");
    expect(raw).toMatch(/bun build --compile --minify --bytecode --target=\$\{\{ matrix\.bun \}\}/);
  });
});
