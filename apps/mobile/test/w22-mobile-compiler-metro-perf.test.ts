import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import appConfig from "../app.config";

const mobileRoot = resolve(import.meta.dir, "..");
const workspaceRoot = resolve(mobileRoot, "../..");
const fromMobile = createRequire(join(mobileRoot, "package.json"));

function walkFiles(dir: string, skipDirs: Set<string>, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (skipDirs.has(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, skipDirs, out);
    else out.push(full);
  }
  return out;
}

describe("mobile React Compiler 1.0 configuration", () => {
  test("app.config.ts enables experiments.reactCompiler while keeping typedRoutes disabled", () => {
    const config = appConfig({ config: {} as never });
    expect(config.experiments).toEqual({ typedRoutes: false, reactCompiler: true });
  });

  test("react/compiler-runtime is available from React 19 in apps/mobile", () => {
    const runtimePath = fromMobile.resolve("react/compiler-runtime");
    expect(existsSync(runtimePath)).toBe(true);
  });

  test("babel.config.js configures babel-preset-expo with React 19 React Compiler options", () => {
    const babelConfigFactory = require(join(mobileRoot, "babel.config.js")) as (api: {
      cache: (v: boolean) => void;
    }) => { presets: unknown[] };
    let cached = false;
    const babelConfig = babelConfigFactory({
      cache: (v) => {
        cached = v;
      },
    });
    expect(cached).toBe(true);
    expect(babelConfig.presets).toEqual([
      [
        "babel-preset-expo",
        {
          "react-compiler": {
            target: "19",
            panicThreshold: "none",
            customOptOutDirectives: ["worklet"],
          },
        },
      ],
    ]);
  });

  test("babel-preset-expo places React Compiler strictly before react-native-worklets/plugin in dev and prod", () => {
    const presetDir = realpathSync(join(mobileRoot, "node_modules/babel-preset-expo"));
    const fromPreset = createRequire(join(presetDir, "package.json"));
    const expoConfigFn = fromPreset("./build/configs/expo.js") as (
      api: unknown,
      options: Record<string, unknown>,
    ) => { plugins: unknown[] };
    const reactCompilerPlugin = fromPreset("babel-plugin-react-compiler");
    const workletsPlugin = fromMobile("react-native-worklets/plugin");

    for (const isDev of [false, true]) {
      const result = expoConfigFn(
        {
          assertVersion: () => {},
          cache: Object.assign(() => {}, { using: () => {}, forever: () => {}, never: () => {} }),
          caller: () => null,
          env: () => (isDev ? "development" : "production"),
        },
        {
          platform: "ios",
          engine: "hermes",
          isDev,
          isProduction: !isDev,
          isServerEnv: false,
          isReactServer: false,
          isNodeModule: false,
          isFastRefreshEnabled: isDev,
          isReactCompilerEnabled: true,
          isModernEngine: false,
          baseUrl: "",
          bundler: "metro",
          inlineEnvironmentVariables: !isDev,
          lazyDecorators: {
            transformClassProperties: true,
            transformPrivateMethods: true,
            transformPrivateProperties: true,
          },
          reactCompiler: {
            target: "19",
            panicThreshold: "none",
            customOptOutDirectives: ["worklet"],
          },
        },
      );

      const compilerIdx = result.plugins.findIndex((entry) => Array.isArray(entry) && entry[0] === reactCompilerPlugin);
      const workletsIdx = result.plugins.findIndex((entry) => Array.isArray(entry) && entry[0] === workletsPlugin);

      expect(compilerIdx).toBeGreaterThanOrEqual(0);
      expect(workletsIdx).toBeGreaterThan(compilerIdx);

      const compilerOpts = (result.plugins[compilerIdx] as [unknown, Record<string, unknown>])[1];
      expect(compilerOpts.target).toBe("19");
      expect(compilerOpts.panicThreshold).toBe("none");
      expect(compilerOpts.customOptOutDirectives).toEqual(
        expect.arrayContaining(["widget", "use no memo", "use no forget", "worklet"]),
      );
    }
  });

  test("Expo Babel transformer auto-memoizes mobile components while preserving Reanimated worklets", () => {
    const presetDir = realpathSync(join(mobileRoot, "node_modules/babel-preset-expo"));
    const generate = createRequire(join(presetDir, "package.json"))("@babel/generator").default as (ast: unknown) => {
      code: string;
    };
    const expoPkg = realpathSync(fromMobile.resolve("expo/package.json"));
    const metroConfigPkg = realpathSync(createRequire(expoPkg).resolve("@expo/metro-config/package.json"));
    const babelTransformer = createRequire(metroConfigPkg)("./build/babel-transformer") as {
      transform: (args: Record<string, unknown>) => { ast: unknown };
    };

    const transform = (filename: string, src: string, dev: boolean) => {
      const res = babelTransformer.transform({
        filename,
        src,
        options: {
          projectRoot: mobileRoot,
          platform: "ios",
          dev,
          hot: dev,
          minify: false,
          type: "module",
          enableBabelRCLookup: true,
          experimentalImportSupport: true,
          customTransformOptions: { reactCompiler: "true", engine: "hermes", routerRoot: "app" },
        },
        plugins: [],
      });
      return generate(res.ast).code;
    };

    // Hot mobile screens receive React Compiler memoization (`react/compiler-runtime` + `_c(...)`).
    for (const rel of [
      "src/features/chat/ChatScreen.tsx",
      "src/features/chats/ChatsScreen.tsx",
      "src/ui/Grouped.tsx",
    ]) {
      const file = join(mobileRoot, rel);
      const code = transform(file, readFileSync(file, "utf8"), false);
      expect(code).toContain("react/compiler-runtime");
      expect(code).toMatch(/\b_c\(\d+\)/);
    }

    // Reanimated worklet files preserve all worklets untouched while still compiling sibling React components.
    for (const rel of [
      "src/ui/motion/PullDoug.tsx",
      "src/ui/motion/DougFace.tsx",
      "src/ui/android/SwipeBackHost.tsx",
    ]) {
      const file = join(mobileRoot, rel);
      const src = readFileSync(file, "utf8");
      for (const dev of [false, true]) {
        const code = transform(file, src, dev);
        expect(code).toContain("react/compiler-runtime");
        expect(code).toContain("__workletHash");
        for (const match of code.matchAll(/var _worklet_\d+_init_data\s*=\s*\{\s*code:\s*"((?:[^"\\]|\\.)*)"/g)) {
          const workletSrc = JSON.parse(`"${match[1] ?? ""}"`) as string;
          expect(workletSrc).not.toContain("compiler-runtime");
          expect(workletSrc).not.toMatch(/\b_c\(\d+\)/);
        }
      }
    }

    // A `"worklet"` directive opts out even if named like a hook/component, while sibling JSX components compile.
    const syntheticCode = transform(
      join(mobileRoot, "src/synthetic-worklet-compiler-check.tsx"),
      `import { View, Text } from "react-native";
export function useWorkletCalc(x: number) {
  "worklet";
  return { doubled: x * 2 };
}
export function SampleLabel({ title }: { title: string }) {
  return <View><Text>{title}</Text></View>;
}`,
      false,
    );
    expect(syntheticCode).toContain("react/compiler-runtime");
    expect(syntheticCode).toMatch(/\b_c\(\d+\)/);
    expect(syntheticCode).toContain("__workletHash");
    for (const match of syntheticCode.matchAll(/var _worklet_\d+_init_data\s*=\s*\{\s*code:\s*"((?:[^"\\]|\\.)*)"/g)) {
      const workletSrc = JSON.parse(`"${match[1] ?? ""}"`) as string;
      expect(workletSrc).not.toMatch(/\b_c\(\d+\)/);
    }
  }, 30_000);
});

describe("mobile Metro resolver.blockList", () => {
  const metroConfig = require(join(mobileRoot, "metro.config.js")) as {
    resolver: { blockList: RegExp | RegExp[] };
  };
  const patterns = Array.isArray(metroConfig.resolver.blockList)
    ? metroConfig.resolver.blockList
    : [metroConfig.resolver.blockList];
  const isBlocked = (candidate: string) => patterns.some((re) => re.test(candidate));

  test("preserves Expo default blockList entries and uses uniform flags for Metro flattenBlockList", () => {
    expect(patterns.length).toBeGreaterThanOrEqual(4);
    const flags = patterns[0]?.flags ?? "";
    for (const re of patterns) {
      expect(re).toBeInstanceOf(RegExp);
      expect(re.flags).toBe(flags);
    }
    // Expo defaults remain active.
    expect(isBlocked(`${mobileRoot}/.expo/types`)).toBe(true);
    expect(isBlocked(`${mobileRoot}/.expo/web/cache`)).toBe(true);
    expect(isBlocked(`${mobileRoot}/src/__tests__/foo.ts`)).toBe(true);
    expect(isBlocked("android/app/build")).toBe(true);
    expect(isBlocked("ios/Pods")).toBe(true);
  });

  test("blocks non-mobile monorepo directories at both directory and file level, plus test suites", () => {
    const excludedDirs = [
      "apps/web",
      "apps/desktop",
      "apps/extension",
      "apps/server",
      "packages/engine",
      "packages/db",
      "packages/cli",
      "packages/setup",
      "packages/config",
      "packages/modules",
      "deploy",
      "docs",
      "clients",
      "eval",
      "scripts",
    ];
    for (const dir of excludedDirs) {
      // Directory-level match ensures metro-file-map skips the subtree without calling readdir inside it.
      expect(isBlocked(join(workspaceRoot, dir))).toBe(true);
      expect(isBlocked(join(workspaceRoot, dir, "src/index.ts"))).toBe(true);
    }

    // Workspace test directories and *.test.ts(x) files are excluded.
    expect(isBlocked(join(workspaceRoot, "apps/mobile/test"))).toBe(true);
    expect(isBlocked(join(workspaceRoot, "apps/mobile/test/hints.test.ts"))).toBe(true);
    expect(isBlocked(join(workspaceRoot, "packages/client/test"))).toBe(true);
    expect(isBlocked(join(workspaceRoot, "packages/ui/test/foo.test.tsx"))).toBe(true);
    expect(isBlocked(join(workspaceRoot, "apps/mobile/src/sample.test.tsx"))).toBe(true);
    expect(isBlocked(join(workspaceRoot, "packages/client/src/sample.test.ts"))).toBe(true);
  });

  test("never blocks node_modules paths or any real mobile/workspace source file", () => {
    // node_modules packages that contain docs/, clients/, eval/, or test/ paths must stay resolvable.
    expect(isBlocked(join(workspaceRoot, "node_modules/some-pkg/docs/index.js"))).toBe(false);
    expect(isBlocked(join(workspaceRoot, "node_modules/some-pkg/clients/index.js"))).toBe(false);
    expect(isBlocked(join(workspaceRoot, "node_modules/some-pkg/test/index.js"))).toBe(false);
    expect(isBlocked(join(workspaceRoot, "apps/mobile/node_modules/some-pkg/foo.test.js"))).toBe(false);
    expect(isBlocked(join(workspaceRoot, "apps/mobile/scripts/android-firebase.ts"))).toBe(false);

    // Zero real source files across apps/mobile and its 7 workspace packages are blocked.
    const mobileSourceRoots = [
      join(mobileRoot, "app"),
      join(mobileRoot, "src"),
      join(mobileRoot, "harness"),
      join(mobileRoot, "assets"),
      join(workspaceRoot, "packages/adapters/src"),
      join(workspaceRoot, "packages/client/src"),
      join(workspaceRoot, "packages/i18n/src"),
      join(workspaceRoot, "packages/live/src"),
      join(workspaceRoot, "packages/providers/src"),
      join(workspaceRoot, "packages/tokens/src"),
      join(workspaceRoot, "packages/ui/src"),
    ];
    const skip = new Set(["node_modules", ".git", "test", "__tests__"]);
    const blockedSources: string[] = [];
    let checked = 0;
    for (const root of mobileSourceRoots) {
      for (const file of walkFiles(root, skip)) {
        if (/\.test\.[jt]sx?$/.test(file)) continue;
        checked++;
        if (isBlocked(file)) blockedSources.push(file);
      }
    }
    expect(checked).toBeGreaterThan(2_000);
    expect(blockedSources).toEqual([]);
  });

  test("cuts crawled non-node_modules monorepo files by more than 55%", () => {
    const skip = new Set(["node_modules", ".git"]);
    const allWorkspaceFiles = walkFiles(workspaceRoot, skip);
    const keptFiles = allWorkspaceFiles.filter((file) => !isBlocked(file));
    const reduction = 1 - keptFiles.length / allWorkspaceFiles.length;
    expect(allWorkspaceFiles.length).toBeGreaterThan(10_000);
    expect(keptFiles.length).toBeLessThan(allWorkspaceFiles.length * 0.45);
    expect(reduction).toBeGreaterThan(0.55);
  });
});
