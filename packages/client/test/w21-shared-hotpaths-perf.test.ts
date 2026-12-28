import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { appLocale, LOCALES, readyLocales } from "@dougbot/i18n/locale";
import { fillPluralGaps } from "@dougbot/i18n/plurals";
import { captureMarks } from "@dougbot/tokens/browser-capture";
import { createFakeMailConnector } from "../../adapters/src/mail-fake";
import { createFakePushSender, createPhonePushSender, PushError, type PushMessage } from "../../adapters/src/push";
import { isHere } from "../../cli/src/here";
import { install } from "../../cli/src/install";
import { answerOf } from "../../cli/src/signin";
import { VERSION } from "../../cli/src/version";
import { parseGoogleBundles } from "../../config/src/connectors";
import { fakeImagePng } from "../../providers/src/fake-picture";
import { planModelPricesOf } from "../../providers/src/plan-prices";
import { foldTalk } from "../src/lib/agent-talk";
import { returnFaces } from "../src/lib/agent-work";
import { accountAgents, partitionAccountSlots } from "../src/lib/ai-cockpit";
import { approvalTraits } from "../src/lib/approval-kind";
import { entersWithMotion } from "../src/lib/chat";
import { activeGrantCount, splitDatabaseNames } from "../src/lib/databases";
import { briefingSeconds, delegateGroups } from "../src/lib/doug-central-view";
import { filmSlots, sceneIndex } from "../src/lib/film-review";
import { safeRedirect } from "../src/lib/guards";
import { handedTasksOf, splitCriteria } from "../src/lib/issues";
import { calmProofOf, proofOf } from "../src/lib/proof";
import { railDefault, railSplit } from "../src/lib/rail-pages";
import { reachHandoffs, reachOf } from "../src/lib/reach";
import { screenSnippet } from "../src/lib/screen-ref";
import { MAX_SECRET_BYTES } from "../src/lib/secret-box";
import { secretValueProblem } from "../src/lib/secret-requests";
import { SIDEBAR_ITEMS, sameOrder, WORKSPACE_TOOLS } from "../src/lib/sidebar-items";
import { strategyCardsOf, swapState } from "../src/lib/strategy";
import { agentActivitySince } from "../src/lib/welcome";

const REPO_ROOT = resolve(import.meta.dir, "../../..");

describe("CLI OAuth callback trailing-slash normalization (linear, no ReDoS)", () => {
  test("matches canonical and trailing-slash issuers identically", () => {
    expect(
      answerOf(
        "http://127.0.0.1/callback?state=s1&code=c1&iss=https%3A%2F%2Fapp.dougbot.app%2F%2F%2F",
        "s1",
        "https://app.dougbot.app",
      ),
    ).toEqual({ code: "c1" });
    expect(
      answerOf(
        "http://127.0.0.1/callback?state=s1&code=c1&iss=https%3A%2F%2Fapp.dougbot.app",
        "s1",
        "https://app.dougbot.app",
      ),
    ).toEqual({ code: "c1" });
    expect(
      answerOf(
        "http://127.0.0.1/callback?state=s1&code=c1&iss=https%3A%2F%2Fevil.test%2F",
        "s1",
        "https://app.dougbot.app",
      ),
    ).toBeNull();
    expect(answerOf("http://127.0.0.1/callback?state=s1&code=c1&iss=%2F%2F%2F", "s1", "")).toEqual({ code: "c1" });
  });

  test("rejects adversarial long slash payloads cleanly", () => {
    const evilIss = `${"/".repeat(30_000)}x`;
    const url = `http://127.0.0.1/callback?state=s1&code=c1&iss=${encodeURIComponent(evilIss)}`;
    expect(answerOf(url, "s1", "https://app.dougbot.app")).toBeNull();

    const allSlashes = "/".repeat(30_000);
    const urlAll = `http://127.0.0.1/callback?state=s1&code=c1&iss=${encodeURIComponent(allSlashes)}`;
    expect(answerOf(urlAll, "s1", "https://app.dougbot.app")).toBeNull();
    expect(answerOf(urlAll, "s1", "")).toEqual({ code: "c1" });
  });
});

describe("chat timeline hot-path helpers", () => {
  test("proofOf and calmProofOf preserve exact filtering and dedupe rules", () => {
    expect(proofOf(null)).toEqual([]);
    expect(proofOf({ artifacts: [{ id: "a1" }], tasks: [{ number: 5 }] })).toEqual([]);
    expect(calmProofOf({ artifacts: [{ id: "a1" }], tasks: [{ number: 5 }] })).toEqual([]);

    const meta = {
      artifacts: [{ id: "file-shown" }],
      tasks: [{ number: 42 }],
      proof: [
        { kind: "file", label: "Shown", ref: "file-shown" },
        { kind: "file", label: "Report", ref: "file-new" },
        { kind: "image", label: "", ref: "img-1" },
        { kind: "task", label: "", ref: "42" },
        { kind: "task", label: "", ref: "77" },
        { kind: "task", label: "Bad", ref: "abc" },
        { kind: "link", label: "", ref: "https://example.com/a" },
        { kind: "link", label: "Insecure", ref: "http://example.com/b" },
        { kind: "action", label: "Sent email", ref: "ignored" },
        { kind: "unknown", label: "Ignored", ref: "x" },
      ],
    };

    expect(proofOf(meta)).toEqual([
      { kind: "file", label: "Report", ref: "file-new" },
      { kind: "image", label: "", ref: "img-1" },
      { kind: "task", label: "#77", ref: "77" },
      { kind: "link", label: "example.com/a", ref: "https://example.com/a" },
      { kind: "action", label: "Sent email", ref: null },
    ]);

    expect(calmProofOf(meta)).toEqual([
      { kind: "file", label: "Report", ref: "file-new" },
      { kind: "image", label: "", ref: "img-1" },
      { kind: "link", label: "example.com/a", ref: "https://example.com/a" },
    ]);
  });

  test("reachOf and reachHandoffs share stable empty set and extract open handoffs", () => {
    const emptyA = reachHandoffs(undefined);
    const emptyB = reachHandoffs({});
    const emptyC = reachHandoffs({ reach: [] });
    expect(emptyA.size).toBe(0);
    expect(emptyA).toBe(emptyB);
    expect(emptyB).toBe(emptyC);

    const meta = {
      reach: [
        { agentId: "a1", handle: "ana", reason: "not_in_channel", consultationId: "c1" },
        { agentId: "a2", handle: "bob", reason: "audience", consultationId: "c2" },
        { agentId: "a3", handle: "cid", reason: "not_in_channel" },
        null,
      ],
    };
    expect(reachOf(meta)).toHaveLength(3);
    expect([...reachHandoffs(meta)]).toEqual(["c1"]);
  });

  test("strategyCardsOf and swapState preserve swaps, dedupe and history state", () => {
    expect(strategyCardsOf({ author: { type: "user" } as never, actions: [], meta: {} })).toEqual({
      swaps: [],
      views: [],
    });
    expect(strategyCardsOf({ author: { type: "agent" } as never, actions: [], meta: {} })).toEqual({
      swaps: [],
      views: [],
    });

    const swapAction = {
      kind: "strategy.changed",
      createdAt: "2026-10-01T10:00:00.000Z",
      undoneAt: null,
      undoableUntil: "2026-10-02T10:00:00.000Z",
      target: { id: "v1" },
      params: {
        change: {
          about: " Ads ",
          headline: "R$ 500/day",
          why: "Scale",
          by: "Ana",
          previous: null,
          parts: [],
        },
      },
    } as never;

    const msg = {
      author: { type: "agent" } as never,
      actions: [swapAction],
      meta: {
        strategies: [
          {
            key: "ads",
            about: "ads",
            current: {
              id: "v1",
              headline: "R$ 500/day",
              parts: [],
              why: "",
              by: null,
              since: "2026-10-01",
              until: null,
              endedBecause: "",
            },
            history: [],
          },
          {
            key: "seo",
            about: "SEO",
            current: {
              id: "v2",
              headline: "Blog",
              parts: [],
              why: "",
              by: null,
              since: "2026-10-01",
              until: null,
              endedBecause: "",
            },
            history: [],
          },
        ],
      },
    };

    const cards = strategyCardsOf(msg);
    expect(cards.swaps).toHaveLength(1);
    expect(cards.views.map((v) => v.key)).toEqual(["seo"]);

    const swap = cards.swaps[0];
    expect(swap).toBeDefined();
    if (!swap) return;
    expect(
      swapState(swap, [
        {
          key: "ads",
          about: "ads",
          current: {
            id: "v2",
            headline: "Next",
            parts: [],
            why: "",
            by: null,
            since: "2026-10-05",
            until: null,
            endedBecause: "",
          },
          history: [
            {
              id: "v1",
              headline: "Old",
              parts: [],
              why: "",
              by: null,
              since: "2026-10-01",
              until: "2026-10-05",
              endedBecause: "",
            },
          ],
        },
      ]),
    ).toEqual({ kind: "past", until: "2026-10-05" });
  });

  test("handedTasksOf, splitCriteria, and entersWithMotion preserve semantics", () => {
    expect(handedTasksOf(null)).toEqual([]);
    expect(
      handedTasksOf({
        tasks: [
          null,
          { issueId: "i1", number: 10, title: "Fix", agentId: "a1", channelId: "ch1", rootId: "r1" },
          { issueId: "i2", number: 11, title: "No root" },
        ],
      }),
    ).toEqual([{ issueId: "i1", number: 10, title: "Fix", agentId: "a1", channelId: "ch1", rootId: "r1" }]);

    expect(splitCriteria("Intro\n- [ ] First\n* Second\nOutro")).toEqual({
      description: "Intro\nOutro",
      criteria: ["First", "Second"],
    });

    const mountedAt = Date.parse("2026-12-28T01:00:10.000Z");
    const initial = new Set(["old-key"]);
    expect(entersWithMotion("old-key", "2026-12-28T01:00:05.000Z", initial, mountedAt)).toBe(false);
    expect(entersWithMotion("new-key", "2026-12-28T01:00:05.000Z", initial, mountedAt)).toBe(true);
    expect(entersWithMotion("ancient", "2026-12-28T00:00:00.000Z", initial, mountedAt)).toBe(false);
    expect(entersWithMotion("bad-date", "not-a-date", initial, mountedAt)).toBe(false);
  });

  test("foldTalk fast path matches full markdown folding across edge cases", () => {
    expect(foldTalk("@Ana, feito!", 96)).toBeNull();
    expect(foldTalk("", 96)).toBeNull();
    // Long single-line paragraph exceeding FOLD_MIN_LINES * perLine still folds.
    const longSingleLine = "word ".repeat(320).trim();
    const folded = foldTalk(longSingleLine, 96);
    expect(folded).not.toBeNull();
    expect(folded?.more).toBeGreaterThanOrEqual(4);
    // Bare CR paragraph breaks bypass the single-line fast path so parseMarkdown splits blocks.
    const crLines = Array.from({ length: 16 }, (_, i) => `Paragraph ${i + 1}`).join("\r\r");
    expect(foldTalk(crLines, 96)).not.toBeNull();
    // Small perLine boundary (<= 2) skips fast path cleanly.
    expect(foldTalk("hello world", 2)).toBeNull();
  });
});

describe("shared UI, review, rail, screen, central, cockpit, database, guard helpers", () => {
  test("sceneIndex binary search matches linear scan on all boundaries and filmSlots orders deterministically", () => {
    expect(sceneIndex([], 500)).toBe(-1);
    const scenes = Array.from({ length: 120 }, (_, i) => ({
      startMs: i * 1000,
      endMs: (i + 1) * 1000,
      label: `s${i}`,
      approved: false,
    }));
    const probes = [-10, 0, 999, 1000, 1001, 59_999, 60_000, 119_999, 120_000, 250_000, Number.NaN];
    for (const at of probes) {
      const linear = scenes.findIndex((s) => at < s.endMs);
      const expected = linear < 0 ? scenes.length - 1 : linear;
      expect(sceneIndex(scenes, at)).toBe(expected);
    }

    const base = {
      medium: "video" as const,
      status: "open" as const,
      channelId: "ch1",
      taskId: "t1",
      film: null,
    };
    const r1 = { ...base, id: "b", createdAt: "2026-12-01T00:00:00Z", taskPart: 1 } as never;
    const r2 = { ...base, id: "a", createdAt: "2026-12-01T00:00:00Z", taskPart: 1 } as never;
    const r3 = { ...base, id: "c", createdAt: "2026-11-30T00:00:00Z", taskPart: 1 } as never;
    expect(filmSlots(r1, [r2, r3]).map((s) => s.review?.id)).toEqual(["c", "a", "b"]);
  });

  test("screenSnippet matches whitespace-collapsed truncation on boundaries and Unicode spaces", () => {
    const ref = (raw: string, max?: number) => screenSnippet({ app: "App", text: raw }, max);
    const reference = (raw: string, max = 64) => {
      const flat = raw.replace(/\s+/g, " ").trim();
      if (!flat) return "";
      return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
    };
    const samples = [
      "",
      "   \t\n\u00a0\u3000  ",
      "   hello   ",
      "hello world",
      "hello   w",
      "a",
      "ab",
      "a b",
      "a\u00a0\u2000\u200a\u2028\u2029\u202f\u205f\u3000\ufeffb",
      `   ${"lorem ipsum dolor sit amet ".repeat(350)}   `,
    ];
    for (const s of samples) {
      for (const max of [1, 5, 6, 7, 16, 64]) {
        expect(ref(s, max)).toBe(reference(s, max));
      }
    }
  });

  test("returnFaces, approvalTraits, railDefault, railSplit, sameOrder, WORKSPACE_TOOLS", () => {
    expect(
      returnFaces([
        { agentId: "a1" },
        { agentId: "a1" },
        { agentId: "a2" },
        { agentId: "a3" },
        { agentId: "a4" },
      ] as never),
    ).toEqual(["a1", "a2", "a3"]);

    expect(approvalTraits({ tool: "deploy_app", scope: "deploy", params: { env: "staging" } })).toEqual([
      "production",
      "reversible",
    ]);
    expect(approvalTraits({ tool: "run_cmd", scope: "other", params: { ENV: "  Production " } })).toEqual([
      "production",
    ]);
    expect(approvalTraits({ tool: "run_cmd", scope: "other", params: { env: "staging" } })).toEqual([]);
    expect(approvalTraits({ tool: "mail_draft", scope: "mail:draft", params: { env: "prod" } })).toEqual([
      "unsent",
      "deletable",
    ]);

    expect(railDefault(true)).toBe(railDefault(true));
    expect(railDefault(false)).toBe(railDefault(false));
    expect(railDefault(true)).toContain("dev");
    expect(railDefault(false)).not.toContain("dev");

    const avail = ["home", "issues", "dev", "drive", "team"].map((id) => ({ id }));
    expect(railSplit(avail, ["drive", "drive", "missing", "home", "issues"])).toEqual({
      bar: [{ id: "home" }, { id: "drive" }, { id: "issues" }],
      more: [{ id: "dev" }, { id: "team" }],
    });

    expect([...WORKSPACE_TOOLS]).toEqual([
      ...SIDEBAR_ITEMS.filter((id) => id !== "approvals"),
      "whatsapp",
      "review",
      "marketplace",
      "localApps",
      "widgets",
    ]);
    expect(sameOrder(["a", "b"], ["a", "b"])).toBe(true);
    expect(sameOrder(["a", "b"], ["a", "c"])).toBe(false);
    expect(sameOrder(["a,b"], ["a", "b"])).toBe(false);
  });

  test("doug-central, ai-cockpit, databases, guards, secret-requests, welcome", () => {
    expect(briefingSeconds(undefined)).toBe(0);
    expect(briefingSeconds({ chapters: [{ text: "  one\ttwo\u00a0three\nfour five " }] } as never)).toBe(2);

    expect(
      delegateGroups(
        [
          { orgId: "o1", actions: ["delegate"] },
          { orgId: "o2", actions: ["approve"] },
          { orgId: "o1", actions: ["delegate"] },
        ] as never,
        [
          { orgId: "o1", name: "First", color: "blue" },
          { orgId: "o1", name: "Second", color: "pink" },
        ] as never,
      ),
    ).toEqual([{ orgId: "o1", name: "First", color: "blue", count: 2 }]);

    const part = partitionAccountSlots([
      { id: "a", accountRole: "queue", useOrder: 2 },
      { id: "b", accountRole: "queue", useOrder: null },
      { id: "c", accountRole: "isolated", useOrder: null },
      { id: "d", accountRole: "paused", useOrder: null },
      { id: "e", accountRole: "queue", useOrder: 1 },
    ] as never);
    expect(part.queue.map((s) => [s.account.id, s.queueSlot, s.reserveIndex])).toEqual([
      ["e", 1, null],
      ["a", 2, 1],
    ]);
    expect(part.unplacedQueue.map((s) => s.account.id)).toEqual(["b"]);
    expect(part.isolated.map((s) => s.account.id)).toEqual(["c"]);
    expect(part.paused.map((s) => s.account.id)).toEqual(["d"]);
    expect(part.all.map((s) => s.account.id)).toEqual(["e", "a", "b", "c", "d"]);

    expect(
      accountAgents(
        {
          id: "acc1",
          mine: true,
          status: "active",
          accountRole: "queue",
          shared: true,
          usedBy: [],
          usedByIds: ["ag1"],
          machineId: "m1",
          kind: "claude_code",
          serves: "team",
          policy: { allowedAgentIds: [] },
        } as never,
        [
          {
            agentId: "ag2",
            canEdit: true,
            canUsePlans: true,
            account: null,
            computer: { machineId: "m1" },
            options: [{ kind: "claude_code", available: true }],
          },
        ] as never,
      ),
    ).toEqual([]);

    expect(activeGrantCount({ agents: [{ agentId: "a1" }, { agentId: "a2" }] }, [{ id: "a2" }])).toBe(1);
    expect(activeGrantCount({ agents: [{ agentId: "a1" }] }, undefined)).toBe(1);
    expect(activeGrantCount({ agents: [{ agentId: "a1" }] }, [])).toBe(0);
    expect(splitDatabaseNames(`main, ${"a".repeat(64)}; analytics`)).toEqual({
      valid: ["main", "analytics"],
      invalid: ["a".repeat(64)],
    });

    expect(safeRedirect("/org/1/chat?a=1#h")).toBe("/org/1/chat?a=1#h");
    expect(safeRedirect("//evil.test")).toBeUndefined();
    expect(safeRedirect("/\t/evil.test")).toBeUndefined();
    expect(safeRedirect("/%09/evil.test")).toBeUndefined();
    expect(safeRedirect("/a\\b")).toBeUndefined();

    expect(secretValueProblem("")).toBe("secret.empty");
    expect(secretValueProblem("ok")).toBeNull();
    expect(secretValueProblem("é".repeat(Math.floor(MAX_SECRET_BYTES / 2) + 1))).toBe("secret.tooLarge");

    const since = Date.parse("2026-12-28T00:00:00Z");
    expect(
      agentActivitySince(
        [
          { author: { type: "agent", id: "a1" }, createdAt: "2026-12-28T00:01:00Z" },
          { author: { type: "agent", id: "a2" }, createdAt: "2026-12-28T00:02:00Z" },
          { author: { type: "agent", id: "a2" }, createdAt: "2026-12-28T00:03:00Z" },
          { author: { type: "agent", id: "a1" }, createdAt: "2026-12-27T23:00:00Z" },
          { author: { type: "user", id: "u1" }, createdAt: "2026-12-28T00:04:00Z" },
        ],
        since,
      ),
    ).toEqual({ agentIds: ["a2", "a1"], count: 3 });
  });
});

describe("i18n, providers, tokens, adapters, config, cli, and modules", () => {
  test("i18n locale exact fast path, stable readyLocales reference, and plural gap filling", () => {
    for (const info of LOCALES) {
      expect(appLocale([info.code], true)).toBe(info.code);
    }
    expect(appLocale(["pt-PT"], true)).toBe("pt-BR");
    expect(appLocale(["zh-TW"], true)).toBe("zh-Hans");
    expect(appLocale(["in-ID"], true)).toBe("id");
    expect(appLocale(["EN_us"], true)).toBe("en");
    expect(readyLocales()).toBe(readyLocales());
    expect(readyLocales().length).toBe(LOCALES.filter((l) => l.ready).length);

    const pt = fillPluralGaps("pt-BR", { item_one: "1 item", item_other: "{{count}} itens" });
    expect(pt).toEqual({
      item_one: "1 item",
      item_other: "{{count}} itens",
      item_many: "{{count}} itens",
      item_zero: "{{count}} itens",
    });
    const enInput = { item_other: "items" };
    expect(fillPluralGaps("en", enInput)).toBe(enInput);
  });

  test("providers fakeImagePng and planModelPricesOf prototype guard", () => {
    const png1 = fakeImagePng("sunset", "16:9", 0);
    const png2 = fakeImagePng("sunset", "16:9", 0);
    expect(png1).toEqual(png2);
    expect([...png1.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    expect(new TextDecoder().decode(png1.subarray(12, 16))).toBe("IHDR");

    expect(planModelPricesOf("opencode-go/hy4")?.input).toBe(834);
    expect(planModelPricesOf("toString")).toBeNull();
    expect(planModelPricesOf("constructor")).toBeNull();
    expect(planModelPricesOf("__proto__")).toBeNull();
  });

  test("tokens captureMarks and config parseGoogleBundles", () => {
    const many = Array.from({ length: 520 }, (_, i) => ({
      ref: i % 2 === 0 ? `@e${i}` : `e${i}`,
      number: i,
      role: "button",
      name: "Go",
      box: { x: 1, y: 2, width: 3, height: 4 },
    }));
    const marks = captureMarks(many);
    expect(marks).toHaveLength(500);
    expect(marks[0]).toEqual({
      ref: "e0",
      number: 0,
      role: "button",
      name: "Go",
      box: { x: 1, y: 2, width: 3, height: 4 },
    });
    expect(parseGoogleBundles("drive, drive_file, gmail")).toEqual(["drive", "gmail"]);
  });

  test("adapters push batching and mail-fake ISO-date sort", async () => {
    const android = createFakePushSender();
    const ios = createFakePushSender();
    const sender = createPhonePushSender({ android, ios });
    const msgs: PushMessage[] = [
      { to: "i1", platform: "ios", title: "t", body: "b", data: {} },
      { to: "a1", platform: "android", title: "t", body: "b", data: {} },
      { to: "i2", platform: "ios", title: "t", body: "b", data: {} },
    ];
    const results = await sender.send(msgs);
    expect(results.map((r) => [r.token, r.ok])).toEqual([
      ["i1", true],
      ["a1", true],
      ["i2", true],
    ]);

    const failingIos = createPhonePushSender({
      android,
      ios: {
        id: "fail",
        async send() {
          throw new PushError("apns down", true);
        },
      },
    });
    const mixed = await failingIos.send(msgs);
    expect(mixed[0]).toMatchObject({ token: "i1", ok: false, retryable: true });
    expect(mixed[1]).toMatchObject({ token: "a1", ok: true });

    const onlyIos = createPhonePushSender({
      ios: {
        id: "fail",
        async send() {
          throw new PushError("apns down", true);
        },
      },
    });
    await expect(onlyIos.send([msgs[0] as PushMessage])).rejects.toBeInstanceOf(PushError);

    const { provider } = createFakeMailConnector({
      messages: [
        { id: "m1", date: "2026-01-01T00:00:00.000Z" },
        { id: "m2", date: "2026-03-01T00:00:00.000Z" },
        { id: "m3", date: "2026-02-01T00:00:00.000Z" },
      ],
    });
    expect((await provider.search({})).map((m) => m.id)).toEqual(["m2", "m3", "m1"]);
  });

  test("cli install bounded head read, here matching, and version constant", () => {
    expect(typeof VERSION).toBe("string");
    expect(VERSION.length).toBeGreaterThan(0);
    expect(isHere({ id: "m1", name: "other" }, [{ dir: "/tmp", machineId: "m1" }], "my-host")).toBe(true);
    expect(isHere({ id: "m2", name: "My-Mac.local" }, [], "my-mac")).toBe(true);
    expect(isHere({ id: "m2", name: "other" }, [], "my-mac")).toBe(false);

    if (process.platform !== "win32") {
      const dir = mkdtempSync(join(tmpdir(), "doug-cli-head-"));
      try {
        const bin = join(dir, ".local", "bin");
        const src = join(dir, "doug.js");
        writeFileSync(src, "#!/usr/bin/env node\n");
        const foreign = join(dir, "doug");
        // Marker placed past the 512-byte launcher header in a large foreign file is treated as foreign.
        writeFileSync(foreign, `${"x".repeat(2048)}doug: DougBot from the terminal`);
        const res = install({ env: { HOME: dir, PATH: `${dir}:${bin}` }, source: src });
        expect(res).toEqual({ foreign });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  test("modules clients contrast, validation, and zod tree-shaking", async () => {
    const clientsMod = (await import(resolve(REPO_ROOT, "packages/modules/src/clients.ts"))) as {
      accentLegible: (color: string) => boolean;
      clientConfigSchema: { safeParse: (v: unknown) => { success: boolean } };
      contrastRatio: (a: string, b: string) => number;
      locateClient: (code: string | undefined, root?: string | null) => unknown;
    };
    expect(clientsMod.contrastRatio("#000000", "#ffffff")).toBeCloseTo(21, 5);
    expect(clientsMod.accentLegible("#C2410C")).toBe(true);
    expect(clientsMod.accentLegible("#000000")).toBe(false);
    expect(clientsMod.clientConfigSchema.safeParse({ product: { name: "Acme", accent: "#C2410C" } }).success).toBe(
      true,
    );
    expect(clientsMod.clientConfigSchema.safeParse({ product: { name: "Bad\x07Name" } }).success).toBe(false);
    expect(clientsMod.locateClient("064", join(tmpdir(), "definitely-missing-clients-root-99999"))).toMatchObject({
      kind: "no-folder",
      code: "064",
    });

    const scratch = mkdtempSync(join(tmpdir(), "doug-mod-shake-"));
    try {
      const entry = join(scratch, "entry.ts");
      writeFileSync(
        entry,
        `import { resolveAdapters } from ${JSON.stringify(resolve(REPO_ROOT, "packages/modules/src/index.ts"))}; console.log(resolveAdapters);\n`,
      );
      const built = await Bun.build({ entrypoints: [entry], minify: true, target: "node" });
      expect(built.success).toBe(true);
      const output = await (built.outputs[0] as (typeof built.outputs)[number]).text();
      expect(output.length).toBeLessThan(4_000);
      expect(output).not.toContain("ZodError");
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});
