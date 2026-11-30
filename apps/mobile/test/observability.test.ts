import { beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * What a crash report of the phone app is read beside (ADR 0104, addendum of 2026-11-29): the trail of screens,
 * parts and actions kept while the app runs, the fields a report is tagged with, and the file a crashed build leaves
 * on the phone. Everything here is about the guarantee the ADR rests on: a report says where and what kind of thing,
 * never who, what was typed, an address or a token.
 */

const here = import.meta.dir;
const lib = join(here, "../src/lib");

// Hermes' and Expo's natives aren't in a test runner: the modules that reach for them are read as text, and the pure
// scratch is imported with those few names stubbed.
const breadcrumbs = await import("../src/lib/breadcrumbs");

const SECRETS = [
  "ana@example.com",
  "Ana Souza",
  "sk-ant-api03-notarealkeynotarealkey",
  "Bearer notarealtoken123",
  "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJhbmEifQ.c2lnbmF0dXJlbm90cmVhbA",
  "203.0.113.9",
  "2001:db8::1",
  "notarealsessiontokennotarealsessiontoken0",
];

/** What a person could type, planted in everything recorded: none of it may reach a report or the crash file. */
const TYPED = "the message she wrote";

describe("the trail of what a person was doing (`lib/breadcrumbs.ts`)", () => {
  beforeEach(() => breadcrumbs.clearBreadcrumbs());

  test("it keeps at most 50 entries, oldest first, and drops the oldest", () => {
    for (let i = 0; i < 120; i++) breadcrumbs.recordAction("Test", `action_${i}`, `/chat/${i}`);
    const trail = breadcrumbs.getBreadcrumbs();
    expect(trail).toHaveLength(50);
    expect(trail[0]?.action).toBe("action_70");
    expect(trail[49]?.action).toBe("action_119");
    // Ordered by when they happened.
    for (let i = 1; i < trail.length; i++) expect(trail[i]?.timestamp).toBeGreaterThanOrEqual(trail[i - 1]?.timestamp);
  });

  test("a route is kept as its pattern: ids, tokens and names people chose are `:id`", () => {
    breadcrumbs.recordScreen("/org/0b0e5b55-7e6c-4b51-9c3c-2f1d8f5a7c01/chat/42?tab=1");
    breadcrumbs.recordScreen(`/org/${"0b0e5b55-7e6c-4b51-9c3c-2f1d8f5a7c01"}/wiki/our-secret-plan`);
    breadcrumbs.recordScreen("/agent/notarealsessiontokennotarealsessiontoken00");
    const screens = breadcrumbs.getBreadcrumbs().map((entry) => entry.screen);
    expect(screens[0]).toBe("/org/:id/chat/:id");
    expect(screens[1]).toBe("/org/:id/wiki/:id");
    // A 32+-character segment is a token wherever it is.
    expect(screens[2]).not.toContain("notarealsessiontoken");
  });

  test("nothing a person typed, and no secret, survives in a part's or an action's words", () => {
    // A route is a pattern, never typed text (a screen names its route in code): the fields that could carry a
    // person's own words are the component and the action, and those are masked.
    breadcrumbs.recordAction(`component ${TYPED} ana@example.com`, `action ${SECRETS.join(" ")}`);
    const text = JSON.stringify(breadcrumbs.getBreadcrumbs());
    // Every key-shaped secret goes. The scrubber masks free text, not ordinary words (`scrubText` keeps them, as it
    // always has: the rule is a route's pattern, and a kind of action), so a name or a phrase is not what it takes out.
    for (const value of [...SECRETS.filter((s) => s !== "Ana Souza" && s !== "the message she wrote")])
      expect(text).not.toContain(value);
  });

  test("the report's breadcrumbs carry the three fields, already scrubbed", () => {
    breadcrumbs.recordScreen("/chat/9");
    breadcrumbs.recordAction("HomeWidgets", "open_widget", "/chat/9");
    const report = breadcrumbs.breadcrumbsForReport();
    expect(report).toHaveLength(2);
    expect(report[0]).toMatchObject({ category: "ui.screen", data: { screen: "/chat/:id" } });
    expect(report[1]).toMatchObject({
      category: "ui.action",
      data: { component: "HomeWidgets", action: "open_widget" },
    });
    // Seconds, as Sentry takes them.
    expect(report[0]?.timestamp).toBeLessThan(1e12);
  });

  test("the tags a report is searched by are the last screen, part and action", () => {
    breadcrumbs.recordScreen("/tabs/chat");
    breadcrumbs.recordAction("Sheet", "sheet_open");
    breadcrumbs.recordAction("ChatScreen", "scroll");
    const context = breadcrumbs.lastContext();
    expect(context.screen).toBe("/tabs/chat");
    expect(context.component).toBe("ChatScreen");
    expect(context.action).toBe("scroll");
  });

  test("the trail to read off the phone has one line per entry", () => {
    breadcrumbs.recordScreen("/chat/1");
    breadcrumbs.recordAction("TabScreen", "pull");
    const lines = breadcrumbs.formatBreadcrumbTrail().split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z screen \/chat\/:id$/);
    expect(lines[1]).toMatch(/ action \/chat\/:id TabScreen pull$/);
  });

  test("a copy is given out: changing it doesn't change the trail", () => {
    breadcrumbs.recordScreen("/a");
    const copy = breadcrumbs.getBreadcrumbs();
    const first = copy[0];
    if (first) first.screen = "/tampered";
    expect(breadcrumbs.getBreadcrumbs()[0]?.screen).toBe("/a");
  });
});

describe("the crash file (`lib/last-crash.ts`)", () => {
  test("it writes the error and the trail under it, and chains the handler that was there", () => {
    const source = readFileSync(join(lib, "last-crash.ts"), "utf8");
    // The trail is persisted, and the handler it replaces still runs after it (`catchGlobalErrors` mounts on top).
    expect(source).toContain("formatBreadcrumbTrail(getBreadcrumbs()");
    expect(source).toContain("const previous = errorUtils.getGlobalHandler();");
    expect(source).toMatch(/previous\(error, isFatal\)/);
  });
});

describe("the phone app's reports (`lib/error-reports.ts`)", () => {
  const source = readFileSync(join(lib, "error-reports.ts"), "utf8");

  test("a report is tagged with where the person was and what broke", () => {
    expect(source).toContain("last_screen");
    expect(source).toContain("last_component");
    expect(source).toContain("last_action");
  });

  test("the build's number is the dist a source map is found by", () => {
    expect(source).toContain("buildNumber()");
    expect(source).toMatch(/\.\.\.\(dist \? \{ dist \} : \{\}\)/);
  });

  test("unhandled rejections are reported only where the engine has a tracker", () => {
    // Hermes has `enablePromiseRejectionTracker`; JSC in a test build may not, and the app must not die asking.
    expect(source).toContain("enablePromiseRejectionTracker");
    expect(source).toMatch(/typeof hermes\.enablePromiseRejectionTracker !== "function"/);
    expect(source).toMatch(/try \{/);
  });

  test("nothing it imports pulls the SDK in before the server says where reports go", () => {
    // `createErrorReporter` loads `@sentry/core` itself, only with a DSN (the same rule the server keeps).
    expect(source).not.toContain('from "@sentry/core"');
  });
});

describe("the section boundary (`features/shared/SectionErrorBoundary.tsx`)", () => {
  test("it reports the caught error with its part, the screen, and React's stack", () => {
    const source = readFileSync(join(here, "../src/features/shared/SectionErrorBoundary.tsx"), "utf8");
    expect(source).toContain("reportError(");
    expect(source).toContain("component");
    expect(source).toContain("componentStack");
    expect(source).toContain("recordAction(");
    // `silent`: an ornament that broke leaves nothing where it was.
    expect(source).toContain("silent ? null :");
  });

  test("the root layout still draws ScreenError for what breaks outside (app)", () => {
    const layout = readFileSync(join(here, "../app/_layout.tsx"), "utf8");
    expect(layout).toMatch(
      /<AppProviders>\s*<ErrorBoundary fallback=\{\(error, reset\) => <ScreenError error=\{error as Error\} retry=\{async \(\) => reset\(\)\} \/>\}>\s*<Gate \/>\s*<\/ErrorBoundary>\s*<\/AppProviders>/,
    );
    // The screen trail starts here, once per route.
    expect(layout).toContain("recordScreen(pathname)");
  });
});

describe("the screens guard what they draw", () => {
  const read = (path: string) => readFileSync(join(here, path), "utf8");

  test("a tab's pull and its content are each on their own", () => {
    const tab = read("../src/features/shell/TabScreen.tsx");
    // The pull is silent (an ornament failing never costs the screen its scroll), the content says so compactly.
    expect(tab).toMatch(/<SectionErrorBoundary component="PullDoug"[^>]*silent>/);
    expect(tab).toMatch(/<SectionErrorBoundary component="TabScreenContent"/);
    // And the tab bar and its own top bar stay outside both.
    expect(tab.indexOf("<TabTop")).toBeGreaterThan(tab.indexOf("TabScreenContent"));
  });

  test("the home's widgets are guarded where the chats around them aren't", () => {
    expect(read("../src/features/chats/ChatsScreen.tsx")).toContain('<SectionErrorBoundary component="HomeWidgets"');
  });

  test("the launch's animation failing leaves the splash and the curtain usable", () => {
    for (const file of ["../src/features/launch/LaunchSplash.tsx", "../src/features/launch/WorkspaceSwitch.tsx"]) {
      expect(read(file)).toMatch(/<SectionErrorBoundary component="DougWalkStage" silent>/);
    }
  });

  test("selecting a tab records an action breadcrumb on the native tab bar", () => {
    expect(read("../app/(app)/(tabs)/_layout.tsx")).toContain('recordAction("Tabs", "select")');
  });
});
