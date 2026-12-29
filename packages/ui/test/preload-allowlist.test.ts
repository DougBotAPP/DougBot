import { describe, expect, test } from "bun:test";
import { shouldPreloadDom } from "../testing/preload";

const REPO = "/workspace/repo";

describe("shouldPreloadDom allowlist", () => {
  test("skips eager DOM preload when every explicit target resolves inside non-DOM roots", () => {
    expect(shouldPreloadDom(["bun", "test", "apps/server/test/runner/zip.test.ts"], REPO, {})).toBe(false);
    expect(shouldPreloadDom(["bun", "test", "packages/engine/test/pdf.test.ts"], REPO, {})).toBe(false);
    expect(shouldPreloadDom(["bun", "test", "packages/db/test/template-fs.test.ts"], REPO, {})).toBe(false);
    expect(shouldPreloadDom(["bun", "test", "packages/shared/test/util.test.ts"], REPO, {})).toBe(false);
    expect(shouldPreloadDom(["bun", "test", "scripts/check-migrations.test.ts"], REPO, {})).toBe(false);
    expect(
      shouldPreloadDom(
        ["bun", "test", "--timeout", "10000", "-t", "zip", "--shard", "1/4", "apps/server/test/runner/zip.test.ts"],
        REPO,
        {},
      ),
    ).toBe(false);
    expect(shouldPreloadDom(["bun", "test", "--", "packages/db/test/schema.test.ts"], REPO, {})).toBe(false);
  });

  test("uses cwd fallback when cmdline is unavailable or no positional targets are provided", () => {
    expect(shouldPreloadDom(null, `${REPO}/apps/server`, {})).toBe(false);
    expect(shouldPreloadDom(null, `${REPO}/packages/engine`, {})).toBe(false);
    expect(shouldPreloadDom(["bun", "test"], `${REPO}/apps/server`, {})).toBe(false);
    expect(shouldPreloadDom(null, REPO, {})).toBe(true);
    expect(shouldPreloadDom(["bun", "test"], REPO, {})).toBe(true);
    expect(shouldPreloadDom(["bun", "test"], `${REPO}/apps/web`, {})).toBe(true);
    expect(shouldPreloadDom(["bun", "test"], `${REPO}/packages/ui`, {})).toBe(true);
  });

  test("conservatively loads DOM for overrides, tsx/jsx targets, DOM roots, mixed runs, and --cwd", () => {
    expect(shouldPreloadDom(["bun", "test", "packages/db/test/schema.test.ts"], REPO, { DOUGBOT_TEST_DOM: "1" })).toBe(
      true,
    );
    expect(
      shouldPreloadDom(["bun", "test", "packages/db/test/schema.test.ts"], REPO, { GEOMETRY_OUT: "/tmp/geo" }),
    ).toBe(true);
    expect(shouldPreloadDom(["bun", "test", "packages/engine/test/sample.tsx"], REPO, {})).toBe(true);
    expect(shouldPreloadDom(["bun", "test", "apps/server/test/view.jsx"], REPO, {})).toBe(true);
    expect(shouldPreloadDom(["bun", "test", "packages/ui/test/media.test.tsx"], REPO, {})).toBe(true);
    expect(shouldPreloadDom(["bun", "test", "apps/web/test/brand-files.test.ts"], REPO, {})).toBe(true);
    expect(shouldPreloadDom(["bun", "test", "packages/client/test/foo.test.ts"], REPO, {})).toBe(true);
    expect(shouldPreloadDom(["bun", "test", "apps/desktop/test/bar.test.ts"], REPO, {})).toBe(true);
    expect(shouldPreloadDom(["bun", "test", "apps/mobile/test/baz.test.ts"], REPO, {})).toBe(true);
    expect(
      shouldPreloadDom(
        ["bun", "test", "packages/db/test/schema.test.ts", "apps/web/test/brand-files.test.ts"],
        REPO,
        {},
      ),
    ).toBe(true);
    expect(shouldPreloadDom(["bun", "test", "--", "apps/web/test/brand-files.test.ts"], REPO, {})).toBe(true);
    expect(shouldPreloadDom(["bun", "test", "--cwd", "apps/web", "packages/db/test/schema.test.ts"], REPO, {})).toBe(
      true,
    );
    expect(shouldPreloadDom(["bun", "test", "media"], REPO, {})).toBe(true);
  });
});
