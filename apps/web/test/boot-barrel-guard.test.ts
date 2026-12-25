import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SelectSearchContext as RootSelectSearchContext } from "@dougbot/ui";
import { SelectSearchContext as BootSelectSearchContext } from "@dougbot/ui/boot";
import { DEV_VIEWS as PLACE_DEV_VIEWS, devViewOf as placeDevViewOf } from "@/components/dev/place";
import { DEV_VIEWS, devViewOf } from "@/components/dev/view";

const SRC = join(import.meta.dir, "../src");

describe("boot bundle barrel isolation", () => {
  test("providers.tsx imports SelectSearchContext from @dougbot/ui/boot, never from @dougbot/ui root barrel", () => {
    const src = readFileSync(join(SRC, "app/providers.tsx"), "utf8");
    expect(src).toContain('from "@dougbot/ui/boot"');
    expect(src).not.toMatch(/import\s+(?!type\b)[^;]*from\s+"@dougbot\/ui"/);
    expect(BootSelectSearchContext).toBe(RootSelectSearchContext);
  });

  test("org.$orgId.dev.tsx imports devViewOf from pure dev/view.ts with zero @dougbot/client imports", () => {
    const routeSrc = readFileSync(join(SRC, "routes/org.$orgId.dev.tsx"), "utf8");
    const viewSrc = readFileSync(join(SRC, "components/dev/view.ts"), "utf8");
    expect(routeSrc).toContain('from "@/components/dev/view"');
    expect(routeSrc).not.toContain('from "@/components/dev/place"');
    expect(viewSrc).not.toContain("@dougbot/client");
    expect(DEV_VIEWS).toEqual(PLACE_DEV_VIEWS);
    expect(devViewOf("code")).toBe("code");
    expect(devViewOf("split")).toBe("split");
    expect(devViewOf("result")).toBe("result");
    expect(devViewOf("invalid")).toBeUndefined();
    expect(placeDevViewOf("split")).toBe("split");
  });
});
