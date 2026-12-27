import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { QueryClient } from "@tanstack/react-query";
import type { TFunction } from "i18next";
import { ApiError } from "../src/api/http";
import { keys } from "../src/api/keys";
import type { AiLimit, AppNotification, OrgRole } from "../src/api/types";
import { desktopPointerOf } from "../src/browser/cursor";
import { pasteEvents } from "../src/browser/input";
import { pasteBytes } from "../src/desktop/protocol";
import { aiGovernanceLine } from "../src/lib/ai-governance-notice";
import { aiLimitAccount, aiLimitTitleAccount, aiLimitWhen } from "../src/lib/ai-limits";
import { APP_CLIENTS, claudeDesktopConfig, IMPORT_APP_CLIENTS, starterPrompt } from "../src/lib/app-clients";
import { type Advanced, advancedDefaults, effortOf, isAdvancedDefault } from "../src/lib/brain-advanced";
import { connectRoutineOf, connectRoutineRules, reviewApp } from "../src/lib/connect-routines";
import { githubAppPanel } from "../src/lib/github-app";
import { isOnScreen, noticeLine, raisesIsland, settledBy } from "../src/lib/island";
import { NO_PROJECT, PROJECT_COLORS, projectFilterOf } from "../src/lib/issue-projects";
import { desktopUseCapability } from "../src/lib/machine-capabilities";
import { mcpAppPage } from "../src/lib/mcp-apps";
import { tooLongRefusal } from "../src/lib/message-length";
import { handleForName, readBudget } from "../src/lib/new-agent";
import { companyContext, companyOf } from "../src/lib/onboarding";
import { personalHelperRole, personalSettingsNav } from "../src/lib/personal-view";
import { resetWhen as planResetWhen, usageWhen as planUsageWhen } from "../src/lib/plan-usage";
import { outsideWeek, weekMoveFor } from "../src/lib/portal-week";
import { readQr } from "../src/lib/qr-safety";
import { commentSteps } from "../src/lib/review-comments";
import { routingLineOf } from "../src/lib/routing";
import {
  COMPOSER_SLASH_COMMANDS,
  isCurrencyAmountQuery,
  rankSlashCommands,
  type SearchableCommand,
} from "../src/lib/slash-commands";
import { teamWatchLine } from "../src/lib/team-watch";
import { parseCapForm } from "../src/lib/usage-caps";
import { usagePauseText } from "../src/lib/usage-pause";
import { usageQueueTitle } from "../src/lib/usage-queue";
import { resetWhen, usageWhen } from "../src/lib/usage-when";
import { whoSeesLabel } from "../src/lib/who-sees";
import { applyLiveEvent, LIVE_PRESENCE } from "../src/live/events";

const ROOT = join(import.meta.dir, "..");
const transpiler = new Bun.Transpiler({ loader: "ts" });

const fakeT = ((key: string, opts?: Record<string, unknown>) =>
  opts ? `${key}:${JSON.stringify(opts)}` : key) as unknown as TFunction;

function runtimeImportsOf(relPath: string): string[] {
  const source = readFileSync(join(ROOT, relPath), "utf8");
  return transpiler.scanImports(source).map((imp) => imp.path);
}

describe("usage-when parity with plan-usage", () => {
  const now = new Date("2026-11-18T12:00:00Z");
  const cases = [
    "2026-11-18T15:30:00Z", // today
    "2026-11-20T09:15:00Z", // weekday within 7 days
    "2026-12-01T10:00:00Z", // >= 7 days, day 1 (pt ordinal)
    "2026-12-15T18:45:00Z", // >= 7 days, regular day
  ];

  test("usageWhen matches plan-usage across locales and ranges", () => {
    for (const locale of [undefined, "en", "pt-BR"]) {
      for (const iso of cases) {
        expect(usageWhen(fakeT, locale, iso, now)).toBe(planUsageWhen(fakeT, locale, iso, now));
      }
    }
  });

  test("resetWhen matches plan-usage across locales and ranges", () => {
    for (const locale of ["en", "pt-BR"]) {
      for (const iso of cases) {
        expect(resetWhen(locale, iso, now)).toEqual(planResetWhen(locale, iso, now));
      }
    }
  });
});

describe("brain-advanced and routing parity", () => {
  test("isAdvancedDefault matches advancedDefaults across all brain kinds and fields", () => {
    const samples: Advanced[] = [
      { effort: "medium", speed: "standard", contextTokens: null },
      { effort: "medium", speed: "standard", contextTokens: null, accountPinned: false },
      { effort: "medium", speed: "standard", contextTokens: null, accountPinned: true },
      { effort: null, speed: "standard", contextTokens: null },
      { effort: null, speed: "fast", contextTokens: null },
      { effort: "high", speed: "standard", contextTokens: null },
      { effort: "medium", speed: "fast", contextTokens: null },
      { effort: "medium", speed: "standard", contextTokens: 200_000 },
    ];
    for (const kind of ["model", "claude_code", "codex"] as const) {
      for (const now of samples) {
        const expected = JSON.stringify(advancedDefaults(kind, now)) === JSON.stringify(now);
        expect(isAdvancedDefault(kind, now)).toBe(expected);
      }
    }
    expect(effortOf("model", "auto")).toBeNull();
    expect(effortOf("model", "max")).toBe("high");
    expect(effortOf("claude_code", "max")).toBe("max");
  });

  test("routingLineOf resolves all catalog provider labels and falls back for unknown ids", () => {
    const expected: Record<string, string> = {
      anthropic: "Claude",
      openai: "OpenAI",
      gemini: "Gemini",
      openrouter: "OpenRouter",
      deepseek: "DeepSeek",
      moonshot: "Kimi",
      zai: "Z.ai",
      minimax: "MiniMax",
      meta: "Muse",
      commandcode: "Command Code",
      opendesign: "OpenDesign",
      unknown_vendor: "unknown_vendor",
    };
    for (const [id, label] of Object.entries(expected)) {
      const line = routingLineOf(
        {
          any: true,
          routing: { by: "rules", mine: "rules", noSmallModel: id },
        } as unknown as Parameters<typeof routingLineOf>[0],
        () => null,
      );
      expect(line).toEqual({ key: "routing.by.noSmall", params: { provider: label } });
    }
  });
});

describe("connect-routines, personal-view, who-sees and detoxed leaf helpers", () => {
  test("connectRoutineRules deduplicates rules by value and reviewApp checks read tools", () => {
    const inbox = connectRoutineOf("mailbox");
    expect(inbox).not.toBeNull();
    if (!inbox) return;
    const rules = connectRoutineRules(inbox);
    expect(rules[0]).toEqual({ freq: "daily", interval: 1, times: ["08:00"] });
    // `everyDay("08:00")` is already first so it must not be duplicated in the trailing presets.
    expect(rules.filter((r) => r.freq === "daily" && !r.byWeekday && r.times[0] === "08:00")).toHaveLength(1);

    const defOnlyWrite = {
      id: "stripe",
      tools: [
        { scope: "stripe.write", sensitive: false },
        { scope: "stripe.read", sensitive: true },
      ],
    } as unknown as Parameters<typeof reviewApp>[1];
    expect(reviewApp(fakeT, defOnlyWrite, null)).toBeNull();

    const defWithRead = {
      id: "stripe",
      tools: [{ scope: "stripe.read", sensitive: false }],
    } as unknown as Parameters<typeof reviewApp>[1];
    expect(reviewApp(fakeT, defWithRead, null)).toBe("stripe");
  });

  test("personalSettingsNav and personalHelperRole preserve ordering and tie-breaking", () => {
    const sections = [
      { id: "roles" },
      { id: "billing" },
      { id: "members" },
      { id: "usage" },
      { id: "account" },
      { id: "audit" },
    ];
    const solo = personalSettingsNav(sections, 0);
    expect(solo.main.map((s) => s.id)).toEqual(["account", "usage"]);
    expect(solo.advanced.map((s) => s.id)).toEqual(["roles", "members", "audit"]);

    const shared = personalSettingsNav(sections, 2);
    expect(shared.main.map((s) => s.id)).toEqual(["account", "members", "usage"]);
    expect(shared.advanced.map((s) => s.id)).toEqual(["roles", "audit"]);

    const roles: OrgRole[] = [
      { id: "r1", kind: "custom", givable: true, position: 3, permissions: ["administrator"] } as unknown as OrgRole,
      { id: "r2", kind: "custom", givable: true, position: 1, permissions: ["administrator"] } as unknown as OrgRole,
      { id: "r3", kind: "custom", givable: true, position: 1, permissions: ["administrator"] } as unknown as OrgRole,
      { id: "r4", kind: "custom", givable: false, position: 0, permissions: ["administrator"] } as unknown as OrgRole,
    ];
    expect(personalHelperRole(roles)?.id).toBe("r2");
  });

  test("whoSeesLabel switches everyone key for personal workspaces", () => {
    expect(whoSeesLabel(fakeT, { mode: "everyone" }, "u1", () => undefined, { mode: "team" })).toBe("whoSees.everyone");
    expect(whoSeesLabel(fakeT, { mode: "everyone" }, "u1", () => undefined, { mode: "personal" })).toBe(
      "whoSees.everyonePersonal",
    );
  });

  test("detoxed helpers preserve exact runtime semantics", () => {
    // ai-limits
    const limit = {
      label: "Claude",
      plan: "max",
      email: "very.long.local.part.for.wrapping@example.com",
    } as Pick<AiLimit, "label" | "plan" | "email">;
    expect(aiLimitAccount(limit)).toBe("Claude · Max");
    expect(aiLimitTitleAccount(limit)).toContain("\u200B@example.com");
    expect(aiLimitWhen("en", "2026-11-18T18:00:00Z", new Date("2026-11-18T12:00:00Z"))).toBeTruthy();

    // portal-week
    const week = { from: "2026-11-16", to: "2026-11-22" };
    expect(
      weekMoveFor({ id: "c1", item: null, done: false, material: false, postOn: null, date: "2026-11-09T10:00" }, week),
    ).toEqual({
      kind: "moved",
      date: "2026-11-16T10:00",
    });
    expect(
      outsideWeek({ id: "c2", item: { id: "i1" } as never, done: false, material: false, postOn: "2026-11-30" }, week),
    ).toBe(true);

    // onboarding
    const ctx = companyContext(fakeT, {
      business: "store",
      line: "Ceramics",
      site: "https://shop.test",
      files: ["a.pdf"],
    });
    const parsed = companyOf(fakeT, ctx);
    expect(parsed.business).toBe("store");
    expect(parsed.line).toBe("Ceramics");
    expect(parsed.site).toBe("https://shop.test");
    expect(parsed.files).toEqual(["a.pdf"]);

    // machine-capabilities
    expect(
      desktopUseCapability({
        os: "linux",
        kind: "personal",
        desktopUse: { available: false, code: "missing_tool", reason: "Run `sudo apt install xdotool` first" },
        access: null,
      } as unknown as Parameters<typeof desktopUseCapability>[0]),
    ).toEqual({
      kind: "missing_requirements",
      code: "missing_tool",
      reason: "Run `sudo apt install xdotool` first",
      command: "sudo apt install xdotool",
    });

    // island
    const notif = {
      id: "n1",
      kind: "mention",
      readAt: null,
      doneAt: null,
      snoozedUntil: "2026-11-18T13:00:00Z",
      source: { channelId: "ch1", threadId: null },
      latest: { text: "hello", title: null, media: { kind: "photo" } },
    } as unknown as AppNotification;
    expect(isOnScreen(notif, [{ channelId: "ch1", threadId: null }])).toBe(true);
    expect(
      raisesIsland(
        { type: "notification.upserted", notification: notif } as never,
        [],
        Date.parse("2026-11-18T12:00:00Z"),
      ),
    ).toBe(false);
    expect(
      settledBy({ type: "notification.upserted", notification: notif } as never, Date.parse("2026-11-18T12:00:00Z")),
    ).toBe("n1");
    expect(noticeLine(notif, (k) => `media:${k}`)).toBe("media:photo");

    // browser input & cursor
    expect(pasteEvents("a".repeat(10_005)).length).toBe(2);
    expect(
      desktopPointerOf(
        {
          type: "agent.desktop.pointer",
          agentId: "a1",
          shared: false,
          pointer: { x: 10, y: 20, width: 100, height: 50, act: "click" },
        },
        "a1",
      ),
    ).toEqual({ x: 10, y: 20, width: 100, height: 50, act: "click" });

    // new-agent & usage-caps
    expect(handleForName("Íris B.")).toBe("irisb");
    expect(readBudget("40,5")).toEqual({ amount: 40.5, invalid: false });
    expect(
      parseCapForm({ dailyUsd: "12,5", monthlyUsd: "", dailyTokens: "1000", monthlyTokens: "" }, true).limits,
    ).toEqual({
      dailyUsd: 12.5,
      dailyTokens: 1000,
    });

    // team-watch & ai-governance-notice
    expect(
      teamWatchLine(fakeT, {
        kind: "team_watch",
        count: 2,
        latest: { reason: "connector", names: ["Slack"], text: "fallback" },
      } as never),
    ).toContain("notifications.teamWatch.connector");
    expect(
      aiGovernanceLine(fakeT, {
        kind: "ai_governance",
        source: { label: "Ada" },
        latest: { reason: "assessment_new", title: "Q4", names: ["Ada"] },
      } as never),
    ).toContain("aiGov.notice.assessmentNew");

    // issue-projects, github-app, mcp-apps, message-length
    expect(PROJECT_COLORS).not.toContain("sky");
    expect(projectFilterOf(NO_PROJECT)).toBe(NO_PROJECT);
    expect(projectFilterOf("550e8400-e29b-41d4-a716-446655440000")).toBe("550e8400-e29b-41d4-a716-446655440000");
    expect(projectFilterOf("not-a-uuid")).toBeUndefined();
    expect(
      githubAppPanel({ installable: true, installations: [], setup: null }, true, {
        authType: "github_app",
        accountLabel: null,
      })?.connectAccount,
    ).toBe(true);
    expect(mcpAppPage("<p>ok</p>", "dark")).toContain(
      '<meta name="viewport" content="width=device-width,initial-scale=1">',
    );

    const apiErr = new ApiError(400, "message.too_long", "too long", { length: 120_000, max: 100_000 });
    expect(tooLongRefusal(fakeT, "en", apiErr, "Shorten it.")).toContain("Shorten it.");
    expect(tooLongRefusal(fakeT, "en", new Error("other"), "Shorten it.")).toBeNull();

    // app-clients, usage-pause, usage-queue
    expect(APP_CLIENTS.length).toBeGreaterThan(10);
    expect(IMPORT_APP_CLIENTS.length).toBeGreaterThan(3);
    expect(claudeDesktopConfig("https://x.test/mcp")).toContain("mcp-remote");
    expect(starterPrompt(fakeT, "@ada")).toContain("ada");
    expect(
      usagePauseText(
        fakeT,
        "en",
        {
          kind: "usage_paused",
          state: "paused",
          runId: "r1",
          agentId: "a1",
          forUserId: null,
          source: "plan",
          percent: 95,
          window: "five_hour",
          plan: "Claude",
          resetsAt: "2026-11-18T15:00:00Z",
          continuedByUserId: null,
          continuedAt: null,
        },
        "Ada",
      ).line,
    ).toContain("usageCard.line");
    expect(
      usageQueueTitle(fakeT, "en", "Theo", {
        reason: "plan",
        plan: "Claude",
        resetsAt: "2026-11-18T15:00:00Z",
        rows: [],
        hidden: 0,
      } as never),
    ).toContain("usageQueue.back");
  });
});

describe("CPU hot-path parity tests", () => {
  test("applyLiveEvent matches exact comma-delimited ids without false substring matches", () => {
    const calls: { queryKey: readonly unknown[]; predicate: (q: { queryKey: readonly unknown[] }) => boolean }[] = [];
    const qc = {
      invalidateQueries: (opts: (typeof calls)[number]) => {
        calls.push(opts);
        return Promise.resolve();
      },
    } as unknown as QueryClient;

    expect(applyLiveEvent(qc, "org1", { type: "other" })).toBe(false);
    expect(applyLiveEvent(qc, "org1", { type: LIVE_PRESENCE, artifactId: "a1" } as never)).toBe(true);
    expect(calls[0]?.queryKey).toEqual(["org", "org1", "live", "presence"]);

    const pred = calls[0]?.predicate;
    expect(pred).toBeDefined();
    if (!pred) return;
    expect(pred({ queryKey: ["org", "org1", "live", "presence", "a1"] })).toBe(true);
    expect(pred({ queryKey: ["org", "org1", "live", "presence", "a1,b2"] })).toBe(true);
    expect(pred({ queryKey: ["org", "org1", "live", "presence", "x0,a1,b2"] })).toBe(true);
    expect(pred({ queryKey: ["org", "org1", "live", "presence", "x0,a1"] })).toBe(true);
    expect(pred({ queryKey: ["org", "org1", "live", "presence", "a10,ba1"] })).toBe(false);
    expect(pred({ queryKey: ["org", "org1", "live", "presence", ""] })).toBe(false);
  });

  test("commentSteps binary search matches linear scan across edge cases", () => {
    const notes = [
      { id: "n1", version: 1, atMs: 1000, body: "a" },
      { id: "n2", version: 1, atMs: 2500, body: "b" },
      { id: "n3", version: 1, atMs: 2500, body: "c" },
      { id: "n4", version: 1, atMs: 2500, body: "d" },
      { id: "n5", version: 1, atMs: 5000, body: "e" },
    ] as unknown as Parameters<typeof commentSteps>[0];

    const linearRef = (list: typeof notes, ms: number, picked: string | null) => {
      const at = Math.round(ms);
      const first = list.findIndex((n) => n.atMs >= at);
      const here = list[first]?.atMs === at;
      const chosen = here && picked ? list.findIndex((n) => n.atMs === at && n.id === picked) : -1;
      const index = here ? (chosen < 0 ? first : chosen) : -1;
      const next = index >= 0 ? index + 1 : first < 0 ? list.length : first;
      return {
        current: list[index],
        previous: list[(index < 0 ? next : index) - 1],
        next: list[next],
        index,
        count: list.length,
      };
    };

    for (const list of [[] as typeof notes, notes]) {
      for (const ms of [-10, 0, 999.6, 1000, 1500, 2499.7, 2500, 4999, 5000, 9999, Number.NaN]) {
        for (const picked of [null, "n1", "n2", "n3", "n4", "missing"]) {
          expect(commentSteps(list, ms, picked)).toEqual(linearRef(list, ms, picked));
        }
      }
    }
  });

  test("pasteBytes matches TextEncoder CRLF byte length across ASCII, UTF-8, surrogates and line breaks", () => {
    const ref = (text: string) => new TextEncoder().encode(text.replace(/\r\n|\r|\n/g, "\r\n")).byteLength + 1;
    const samples = [
      "",
      "hello",
      "\n",
      "\r",
      "\r\n",
      "\r\r\n\n\r",
      "line1\nline2\rline3\r\nline4\r",
      "café naïve ação", // 2-byte UTF-8
      "日本語テスト 中文", // 3-byte UTF-8
      "🚀✨👨‍👩‍👧‍👦🎉", // 4-byte surrogate pairs
      `lone-high:\uD800:end`, // lone high surrogate -> U+FFFD (3 bytes)
      `lone-low:\uDC00:end`, // lone low surrogate -> U+FFFD (3 bytes)
      `high-high-low:\uD83D\uD83D\uDE80`, // lone high + valid pair
      `trailing-high:\uD83D`,
    ];
    for (const sample of samples) {
      expect(pasteBytes(sample)).toBe(ref(sample));
    }
  });

  test("rankSlashCommands matches exact tier ordering and index tie-breaking", () => {
    const cmds: SearchableCommand[] = [
      { key: "desc", label: "/alpha", description: "handles foo tasks" },
      { key: "kwSub", label: "/beta", keywords: ["xfoobar"] },
      { key: "kwPre", label: "/gamma", keywords: ["foobaz"] },
      { key: "alSub", label: "/delta", aliases: ["/my-foo-cmd"] },
      { key: "priSub", label: "/myfoo" },
      { key: "alPre", label: "/epsilon", aliases: ["/foxtrot", "/foobar"] },
      { key: "priPre", label: "/foomatic" },
      { key: "alExact", label: "/zeta", aliases: ["/foo"] },
      { key: "priExact", label: "/foo" },
      { key: "priPreWithExactAlias", label: "/foobeta", aliases: ["/foo"] },
    ];
    expect(rankSlashCommands(cmds, "/FOO").map((c) => c.key)).toEqual([
      "priExact", // 1000
      "alExact", // 950 (index 7)
      "priPreWithExactAlias", // 950 (index 9)
      "priPre", // 850
      "alPre", // 800
      "priSub", // 650
      "alSub", // 600
      "kwPre", // 450
      "kwSub", // 350
      "desc", // 200
    ]);
    expect(
      rankSlashCommands(
        COMPOSER_SLASH_COMMANDS.map((c) => ({ key: c.id, label: c.command, aliases: c.aliases, keywords: c.keywords })),
        "btw",
      )[0]?.key,
    ).toBe("side");
    expect(isCurrencyAmountQuery("50")).toBe(true);
    expect(isCurrencyAmountQuery("skill")).toBe(false);
  });

  test("readQr parses WIFI fields with escapes, case-insensitivity and missing keys", () => {
    expect(readQr("wifi:T:WPA;S:My\\;Net\\:1;P:p\\;a\\\\ss;H:true;;")).toEqual({
      kind: "wifi",
      ssid: "My;Net:1",
      security: "WPA",
      password: "p;a\\ss",
      hidden: true,
      warnings: [],
    });
    expect(readQr("WIFI:S:OpenGuest;;")).toEqual({
      kind: "wifi",
      ssid: "OpenGuest",
      security: null,
      password: null,
      hidden: false,
      warnings: [],
    });
  });
});

describe("barrel detox & query key invariants", () => {
  test("detoxed client modules do not retain runtime imports to heavy barrels", () => {
    expect(runtimeImportsOf("src/live/events.ts")).not.toContain("./queries");
    expect(runtimeImportsOf("src/cli-mcps/queries.ts")).not.toContain("../api/keys");
    expect(runtimeImportsOf("src/lib/usage-pause.ts")).not.toContain("./plan-usage");
    expect(runtimeImportsOf("src/lib/usage-queue.ts")).not.toContain("./plan-usage");
    expect(runtimeImportsOf("src/lib/ai-limits.ts")).not.toContain("./plan-usage");
    expect(runtimeImportsOf("src/lib/ai-limits.ts")).not.toContain("./ai-accounts");
    expect(runtimeImportsOf("src/lib/brain-advanced.ts")).not.toContain("./providers");
    expect(runtimeImportsOf("src/lib/routing.ts")).not.toContain("./providers");
    expect(runtimeImportsOf("src/lib/connect-routines.ts")).not.toContain("./access-levels");
    expect(runtimeImportsOf("src/lib/personal-view.ts")).not.toContain("./workspace-mode");
    expect(runtimeImportsOf("src/lib/who-sees.ts")).not.toContain("./workspace-mode");
    expect(runtimeImportsOf("src/lib/portal-week.ts")).not.toContain("./portal");
    expect(runtimeImportsOf("src/lib/onboarding.ts")).not.toContain("./team-plan");
    expect(runtimeImportsOf("src/lib/machine-capabilities.ts")).not.toContain("./machines");
    expect(runtimeImportsOf("src/lib/island.ts")).not.toContain("./notifications");
    expect(runtimeImportsOf("src/lib/island.ts")).not.toContain("./media");
    expect(runtimeImportsOf("src/browser/input.ts")).not.toContain("./live");
    expect(runtimeImportsOf("src/browser/cursor.ts")).not.toContain("./live");
    expect(runtimeImportsOf("src/lib/new-agent.ts")).not.toContain("./text");
    expect(runtimeImportsOf("src/lib/usage-caps.ts")).not.toContain("./text");
    expect(runtimeImportsOf("src/lib/team-watch.ts")).not.toContain("./notifications");
    expect(runtimeImportsOf("src/lib/ai-governance-notice.ts")).not.toContain("./notifications");
    expect(runtimeImportsOf("src/lib/issue-projects.ts")).not.toContain("./format");
    expect(runtimeImportsOf("src/lib/github-app.ts")).not.toContain("./connected");
    expect(runtimeImportsOf("src/lib/mcp-apps.ts")).not.toContain("./blocks");
    expect(runtimeImportsOf("src/lib/message-length.ts")).not.toContain("../api/http");
  });

  test("cli-mcps query key stays aligned with keys.machineMcps", () => {
    const src = readFileSync(join(ROOT, "src/cli-mcps/queries.ts"), "utf8");
    expect(src).toContain(`["org", orgId, "machine-mcps", machineId]`);
    expect(keys.machineMcps("org-1", "m-1")).toEqual(["org", "org-1", "machine-mcps", "m-1"]);
  });
});
