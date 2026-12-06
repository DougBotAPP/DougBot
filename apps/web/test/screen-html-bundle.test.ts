import { expect, test } from "bun:test";
import config from "../vite.config";

type CodeSplittingGroup = {
  name: string;
  tags?: string[];
  includeDependenciesRecursively?: boolean;
  priority?: number;
  test: (id: string) => boolean;
};

function codeSplittingGroups(): CodeSplittingGroup[] {
  const rolldown = config.build?.rolldownOptions as
    | { output?: { codeSplitting?: { groups?: CodeSplittingGroup[] } } }
    | undefined;
  return rolldown?.output?.codeSplitting?.groups ?? [];
}

function group(name: string): CodeSplittingGroup {
  const found = codeSplittingGroups().find((g) => g.name === name);
  if (!found) throw new Error(`Missing codeSplitting group "${name}" in apps/web/vite.config.ts`);
  return found;
}

test("/screen.html entry, shared helpers, and virtual helpers stay out of app-initial (ADR 0098)", () => {
  const appInitial = group("app-initial");
  expect(appInitial.includeDependenciesRecursively).toBe(false);

  const screenSideIds = [
    "/repo/apps/web/screen.html",
    "/repo/apps/web/src/screen/main.ts",
    "/repo/apps/web/src/screen/session.ts",
    "/repo/apps/web/src/lib/canvas.ts",
    "/repo/apps/web/src/components/desktop/link.ts",
    "/repo/apps/web/src/components/desktop/paste.ts",
    "/repo/packages/client/src/desktop/protocol.ts",
    "/repo/packages/client/src/realtime/socket-url.ts",
    "/repo/packages/client/src/lib/seat.ts",
    "\0vite/preload-helper.js",
  ];
  for (const id of screenSideIds) {
    expect(appInitial.test(id)).toBe(false);
  }

  expect(appInitial.test("/repo/apps/web/src/main.tsx")).toBe(true);
});

test("screen-shared captures pure helpers shared with /screen.html ahead of app-initial and org-shell", () => {
  const screenShared = group("screen-shared");
  const appInitial = group("app-initial");
  const orgShell = group("org-shell");

  expect(screenShared.includeDependenciesRecursively).toBe(false);
  expect(screenShared.priority ?? 0).toBeGreaterThan(appInitial.priority ?? 0);
  expect(screenShared.priority ?? 0).toBeGreaterThan(orgShell.priority ?? 0);

  const sharedLeaves = [
    "/repo/apps/web/src/lib/canvas.ts",
    "/repo/apps/web/src/components/desktop/link.ts",
    "/repo/apps/web/src/components/desktop/paste.ts",
    "/repo/packages/client/src/desktop/protocol.ts",
    "/repo/packages/client/src/realtime/socket-url.ts",
    "/repo/packages/client/src/lib/seat.ts",
  ];
  for (const id of sharedLeaves) {
    expect(screenShared.test(id)).toBe(true);
    expect(orgShell.test(id)).toBe(false);
  }

  // `seat-context.ts` stays in `org-shell`, separate from pure `seat.ts`.
  expect(screenShared.test("/repo/packages/client/src/lib/seat-context.ts")).toBe(false);
  expect(orgShell.test("/repo/packages/client/src/lib/seat-context.ts")).toBe(true);
});
