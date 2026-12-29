import { describe, expect, test } from "bun:test";
import type { TFunction } from "i18next";
import type {
  AgentStatus,
  AgentWork,
  AppNotification,
  ConnectorDef,
  MailAccount,
  Message,
  PendingReturn,
  ServerUpdateNotice,
  WorkingRun,
  WorkView,
} from "../src/api/types";
import { type BrowserTrailStep, browserTrailHosts, browserTrailLines } from "../src/browser/trail";
import { barEntries, type ConsultWithDetails, entriesOffScreen } from "../src/lib/activity";
import { agoraGlyph, agoraSections } from "../src/lib/agora";
import { approvalLead, approvalLeadRest } from "../src/lib/approval-lead";
import { base64url } from "../src/lib/base64url";
import { centralDayView } from "../src/lib/central-day-view";
import { countryLocale } from "../src/lib/country-locale";
import { planRound, type QuickDecision } from "../src/lib/decision-round";
import { googleFileLinksIn } from "../src/lib/google-docs-links";
import { whenWords } from "../src/lib/impact-review";
import { importFailureText } from "../src/lib/import/flow";
import { detect as detectHermes, parse as parseHermes } from "../src/lib/import/hermes";
import { parse as parseOpenbot } from "../src/lib/import/openbot";
import { parse as parsePaperclip } from "../src/lib/import/paperclip";
import { Draft, ImportError, type ImportFile } from "../src/lib/import/shared";
import { reaisOf } from "../src/lib/instinct";
import { draftLinks, LINKS_CHECKED } from "../src/lib/link-check";
import { workAnchorBody } from "../src/lib/long-work";
import { newestAccount } from "../src/lib/mail";
import { postDraftLink } from "../src/lib/post-drafts";
import { routineTemplateOptions } from "../src/lib/routine-templates";
import { futureRunsByRoutine } from "../src/lib/routine-view";
import { latestLabel } from "../src/lib/server-outdated";
import { answerAfter } from "../src/lib/team-plan";
import { workingNow } from "../src/lib/working";
import { youtubeLinksIn } from "../src/lib/youtube";
import type { LiveRun } from "../src/realtime/streams";

const fakeT = ((key: string, opts?: Record<string, unknown>) =>
  opts ? `${key}:${JSON.stringify(opts)}` : key) as unknown as TFunction;

describe("linear-time link and text helpers (no ReDoS)", () => {
  test("draftLinks strips trailing punctuation, deduplicates, caps at LINKS_CHECKED and stays linear", () => {
    expect(
      draftLinks(
        "See https://a.test/1., https://a.test/1; https://b.test/2)]}! https://c.test/3 https://d.test/4 https://e.test/5 https://f.test/6",
      ),
    ).toEqual(["https://a.test/1", "https://b.test/2", "https://c.test/3", "https://d.test/4", "https://e.test/5"]);
    expect(draftLinks("no links here")).toEqual([]);

    const bad = Array.from({ length: 12 }, (_, i) => `https://example.com/${i}/${".".repeat(5_000)}x`).join(" ");
    const started = performance.now();
    const out = draftLinks(bad);
    expect(performance.now() - started).toBeLessThan(50);
    expect(out).toHaveLength(LINKS_CHECKED);
    expect(out[0]).toBe(`https://example.com/0/${".".repeat(5_000)}x`);
  });

  test("youtubeLinksIn, googleFileLinksIn, postDraftLink and approvalLead stay linear on punctuation floods", () => {
    const dots = ".".repeat(20_000);
    const t0 = performance.now();
    expect(youtubeLinksIn(`https://youtu.be/${dots}x https://youtu.be/dQw4w9WgXcQ...`)).toEqual([
      { id: "dQw4w9WgXcQ", start: 0, url: "https://youtu.be/dQw4w9WgXcQ" },
    ]);
    expect(
      googleFileLinksIn(
        `https://docs.google.com/document/d/${dots}x **https://docs.google.com/document/d/1234567890abcdef/edit**`,
      ),
    ).toEqual([
      {
        kind: "document",
        documentId: "1234567890abcdef",
        tabId: null,
        account: null,
        url: "https://docs.google.com/document/d/1234567890abcdef/edit",
      },
    ]);
    expect(postDraftLink({ result: { ok: true, text: `https://x.com/u/${dots}x` } })).toBe(`https://x.com/u/${dots}x`);
    expect(postDraftLink({ result: { ok: true, text: "Posted https://x.com/u/123!!!" } })).toBe("https://x.com/u/123");
    expect(approvalLead({ why: `${dots}x` })).toBeNull();
    expect(approvalLeadRest({ why: `${dots}x` }, `${dots}x`)).toBeNull();
    expect(approvalLeadRest({ why: `${dots}x` }, "Different title")).toBe(`${dots}x`);
    expect(
      approvalLeadRest({ why: "Rodar código bash para atualizar preços. Depois revisar." }, "Atualizar preços"),
    ).toBe("Depois revisar.");
    expect(performance.now() - t0).toBeLessThan(100);
  });

  test("workAnchorBody matches trailing estimate stripping across edge cases and stays linear", () => {
    const doneWork = { status: "done" } as WorkView;
    const reference = (body: string) =>
      body.replace(/(^|[.!?…]\s+)[^.!?…\n]*~\s?\d+\s?min[^.!?…\n]*[.!?…]?\s*$/i, "$1").trim() || body;
    const cases = [
      "Vou pesquisar isso agora. Devo levar ~5 min.",
      "Vou pesquisar isso agora.\nDevo levar ~5 min.",
      "Vou pesquisar isso agora.\r\nDevo levar ~5 min.",
      "Vou pesquisar isso agora.\n\n  ~12 min!  \n",
      "Trabalhando ~3 min",
      "Linha 1\nTrabalhando ~3 min",
      "Sem tempo aqui. Só texto normal.",
      "Feito!~5 min",
      "Feito! ~5 min...",
      "A.   B   ~10min?  ",
      "A.   ~ 5 min",
      "A.   ~5  min",
      "   ~2 min.  ",
      "Primeiro parágrafo.\nSegundo sem ponto\n~5 min.",
      "Primeiro parágrafo.\n\n~5 min.",
      "A.\u00a0~5 min",
      "   ",
    ];
    for (const body of cases) {
      expect(workAnchorBody(fakeT, body, undefined, doneWork)).toBe(reference(body));
    }

    const badNoTilde = `Relatório.${" ".repeat(25_000)}sem tempo aqui`;
    const badWithTilde = `Relatório.${" ".repeat(25_000)}~sem tempo`;
    const started = performance.now();
    expect(workAnchorBody(fakeT, badNoTilde, undefined, doneWork)).toBe(badNoTilde);
    expect(workAnchorBody(fakeT, badWithTilde, undefined, doneWork)).toBe(badWithTilde);
    expect(performance.now() - started).toBeLessThan(50);
  });
});

describe("base64url chunked encoding", () => {
  test("encodes empty, short, unaligned subarrays and 256 KB payloads without stack overflow", () => {
    expect(base64url(new Uint8Array(0))).toBe("");
    for (const len of [1, 2, 3, 4, 255, 8191, 8192, 8193, 256 * 1024, 512 * 1024]) {
      const buf = new Uint8Array(len);
      for (let i = 0; i < len; i++) buf[i] = (i * 31 + 7) & 255;
      const encoded = base64url(buf);
      expect(encoded).not.toMatch(/[+/=]/);
      expect(Buffer.from(encoded, "base64url")).toEqual(Buffer.from(buf));
    }
    const backed = new Uint8Array([9, 8, 7, 6, 5, 4]);
    const slice = backed.subarray(1, 5);
    expect(Buffer.from(base64url(slice), "base64url")).toEqual(Buffer.from([8, 7, 6, 5]));
  });
});

describe("cached Intl formatters", () => {
  test("match native formatting and handle >16 distinct locales via bounded cache", () => {
    const iso = "2026-11-27T14:30:00.000Z";
    const locales = [
      "pt-BR",
      "en-US",
      "es-ES",
      "fr-FR",
      "de-DE",
      "it-IT",
      "nl-NL",
      "ja-JP",
      "ko-KR",
      "zh-CN",
      "id-ID",
      "tr-TR",
      "pl-PL",
      "ru-RU",
      "sv-SE",
      "nb-NO",
      "da-DK",
      "fi-FI",
    ];
    for (const locale of locales) {
      expect(whenWords(iso, locale)).toBe(
        new Date(iso).toLocaleString(locale, {
          weekday: "short",
          day: "numeric",
          month: "short",
          hour: "2-digit",
          minute: "2-digit",
        }),
      );
      const notice = {
        current: { version: null, commit: "0000000" },
        latest: { version: null, commit: "a1b2c3d4", date: iso },
      } as ServerUpdateNotice;
      expect(latestLabel(notice, locale)).toBe(
        `a1b2c3d · ${new Date(iso).toLocaleDateString(locale, { day: "numeric", month: "short", year: "numeric" })}`,
      );
      const err = new ImportError("tooLarge", { kind: "files", have: 1200, max: 500 });
      expect(importFailureText(fakeT, { from: "files", step: "read", cause: err }, () => false, false, locale)).toBe(
        `onboarding.import.errors.limit.files:${JSON.stringify({
          have: new Intl.NumberFormat(locale).format(1200),
          max: new Intl.NumberFormat(locale).format(500),
          name: "",
        })}`,
      );
    }
    expect(reaisOf(null)).toBe("");
    expect(reaisOf(123450)).toBe((1234.5).toLocaleString("pt-BR", { maximumFractionDigits: 2 }));
  });
});

describe("O(N) passes, Map/Set lookups and comparator optimizations", () => {
  test("answerAfter preserves chronological order and tie-breaking in a single pass", () => {
    const mk = (
      id: string,
      createdAt: string,
      type: "person" | "agent",
      body: string,
      local?: Message["local"],
    ): Pick<Message, "id" | "createdAt" | "author" | "body" | "local"> => ({
      id,
      createdAt,
      author: { type, id: `${type}-1` },
      body,
      local,
    });

    const tie = [
      mk("p-before", "2026-01-01T00:00:00.000Z", "person", "before"),
      mk("q", "2026-01-01T00:00:00.000Z", "agent", "question"),
      mk("p-failed", "2026-01-01T00:00:00.000Z", "person", "failed", "failed"),
      mk("p-after", "2026-01-01T00:00:00.000Z", "person", "after"),
      mk("p-later", "2026-01-01T00:00:01.000Z", "person", "later"),
    ];
    expect(answerAfter(tie, "q")).toBe("after");
    expect(answerAfter(tie, null)).toBe("before");
    expect(answerAfter(tie, "missing")).toBeNull();
    expect(
      answerAfter(
        [mk("q", "2026-01-01T00:00:00.000Z", "agent", "q"), mk("p", "2026-01-01T00:00:01.000Z", "person", "")],
        "q",
      ),
    ).toBe("");
  });

  test("planRound preserves reach, budget and tie-breaking across mixed forAgentId items", () => {
    const mk = (
      key: string,
      agentId: string,
      seconds: number,
      createdAt: string,
      forAgentId?: string,
    ): QuickDecision => ({
      kind: "question",
      key,
      questionId: key,
      agentId,
      ...(forAgentId ? { forAgentId } : {}),
      seconds,
      text: "ok?",
      choices: ["yes"],
      notice: { createdAt } as AppNotification,
    });

    const items = [
      mk("q:1", "a1", 30, "2026-01-01T00:00:01.000Z"),
      mk("q:2", "a2", 45, "2026-01-01T00:00:02.000Z", "a3"),
      mk("q:3", "a1", 20, "2026-01-01T00:00:03.000Z"),
      mk("q:4", "a2", 20, "2026-01-01T00:00:04.000Z"),
    ];
    expect(planRound(items, 90)).toEqual({
      budget: 90,
      keys: ["q:2", "q:3", "q:4"],
      agents: 3,
      seconds: 85,
    });
    expect(planRound([], 30)).toEqual({ budget: 30, keys: [], agents: 0, seconds: 0 });
  });

  test("hermes, openbot and paperclip importers discover profiles and match agents/skills via Sets", () => {
    const hermesFiles: ImportFile[] = [
      { name: "SOUL.md", text: "Root" },
      { name: "config.yaml", text: "model: gpt-5\n" },
      { name: "profiles/alpha/SOUL.md", text: "Alpha soul" },
      { name: "profiles/alpha/config.yaml", text: "model: gpt-5\n" },
      { name: "profiles/alpha/skills/ops/deploy/SKILL.md", text: "---\nname: deploy\ndescription: Deploy\n---\nRun" },
      {
        name: "profiles/alpha/cron/jobs.json",
        text: JSON.stringify({
          jobs: [
            {
              id: "j1",
              name: "Deploy",
              prompt: "go",
              skills: ["deploy", "deploy", "unknown"],
              schedule: { kind: "interval", minutes: 60 },
            },
          ],
        }),
      },
      { name: "profiles/incomplete/SOUL.md", text: "Missing config" },
      { name: "profiles//broken.md", text: "ignored" },
    ];
    expect(detectHermes(hermesFiles)).toBe(true);
    const hd = new Draft(hermesFiles, { root: "hermes" });
    parseHermes(hermesFiles, hd);
    expect(hd.agents.map((a) => a.key)).toEqual(["hermes", "alpha"]);
    expect(hd.agents.find((a) => a.key === "alpha")?.skills).toEqual(["deploy"]);

    const openbotFiles: ImportFile[] = [
      { name: "agents.yaml", text: "agents:\n  - id: ada\n    name: Ada\n    type: built-in\n" },
      { name: "channels.yaml", text: "channels:\n  - id: eng\n    name: Eng\n    permitted_agents: [ada, ghost]\n" },
    ];
    const od = new Draft(openbotFiles, {});
    parseOpenbot(openbotFiles, od);
    expect(od.channels[0]?.agents).toEqual([{ key: "ada", autoReply: false }]);

    const paperclipFiles: ImportFile[] = [
      { name: "COMPANY.md", text: "---\nname: Acme\n---\n" },
      {
        name: ".paperclip.yaml",
        text: [
          "routines:",
          "  daily:",
          "    triggers:",
          "      - kind: schedule",
          '        cronExpression: "0 9 * * *"',
          "  orphan:",
          "    triggers:",
          "      - kind: schedule",
          '        cronExpression: "0 10 * * *"',
        ].join("\n"),
      },
      { name: "agents/ada/AGENTS.md", text: "---\nname: Ada\n---\nHi" },
      { name: "tasks/daily/TASK.md", text: "---\nname: Daily\nrecurring: true\nassignee: ada\n---\nCheck" },
      { name: "tasks/orphan/TASK.md", text: "---\nname: Orphan\nrecurring: true\nassignee: missing\n---\nCheck" },
    ];
    const pd = new Draft(paperclipFiles, {});
    parsePaperclip(paperclipFiles, pd);
    expect(pd.routines.map((r) => [r.key, r.agent])).toEqual([["daily", "ada"]]);
    expect(pd.leftOut).toContainEqual({ kind: "routine", label: "Orphan" });
  });

  test("workingNow, newestAccount, agoraGlyph and agoraSections preserve exact ordering and ties", () => {
    const runs: WorkingRun[] = [
      {
        runId: "old",
        agentId: "a1",
        channelId: "c1",
        threadId: null,
        channelKind: "channel",
        channelName: "general",
        status: "running",
        background: false,
        createdAt: "2026-01-01T00:00:01.000Z",
        startedAt: "2026-01-01T00:00:01.000Z",
        label: "older",
      },
      {
        runId: "new",
        agentId: "a1",
        channelId: "c1",
        threadId: null,
        channelKind: "channel",
        channelName: "general",
        status: "running",
        background: false,
        createdAt: "2026-01-01T00:00:05.000Z",
        startedAt: "2026-01-01T00:00:05.000Z",
        label: "newer",
      },
      {
        runId: "bg",
        agentId: "a2",
        channelId: "c2",
        threadId: null,
        channelKind: "channel",
        channelName: "ops",
        status: "running",
        background: true,
        createdAt: "2026-01-01T00:00:10.000Z",
        startedAt: "2026-01-01T00:00:10.000Z",
        label: "bg",
      },
    ];
    const items = workingNow(runs, []);
    expect(items.map((w) => w.key)).toEqual(["r:new"]);

    const accounts = [
      { id: "m1", createdAt: "2026-01-01T00:00:02.000Z" },
      { id: "m2", createdAt: "2026-01-01T00:00:05.000Z" },
      { id: "m3", createdAt: "2026-01-01T00:00:05.000Z" },
    ] as MailAccount[];
    expect(newestAccount([])).toBeNull();
    expect(newestAccount(accounts)?.id).toBe("m2");

    const statuses: Pick<AgentStatus, "agentId" | "work">[] = [
      { agentId: "a2", work: { state: "working", since: "2026-01-01T00:00:02.000Z" } as AgentWork },
      { agentId: "a1", work: { state: "working", since: "2026-01-01T00:00:01.000Z" } as AgentWork },
      { agentId: "a3", work: { state: "working", since: "2026-01-01T00:00:01.000Z" } as AgentWork },
    ];
    expect(agoraGlyph(statuses, 0, new Set(["a4"]))).toEqual({
      mark: "working",
      agentId: "a1",
      working: 4,
      waiting: 0,
    });
    expect(agoraGlyph([], 0, new Set(["live-1"]))).toEqual({
      mark: "working",
      agentId: "live-1",
      working: 1,
      waiting: 0,
    });
    const sections = agoraSections({
      tasks: [],
      followUps: [
        {
          messageId: "f2",
          agentId: "a1",
          at: "2026-01-01T00:02:00.000Z",
          about: "later",
          held: false,
        } as PendingReturn,
        {
          messageId: "f1",
          agentId: "a1",
          at: "2026-01-01T00:01:00.000Z",
          about: "sooner",
          held: false,
        } as PendingReturn,
      ],
    });
    expect(sections.waiting.map((i) => i.key)).toEqual(["f1", "f2"]);
  });

  test("barEntries, entriesOffScreen, browserTrailHosts, browserTrailLines and countryLocale match parity", () => {
    const runs = [
      { runId: "r-fail", agentId: "a-fail", status: "failed", tool: null, connector: null, toolDetail: null },
      { runId: "r-ask", agentId: "a-ask", status: "running", tool: null, connector: null, toolDetail: null },
      { runId: "r-other", agentId: "a-busy", status: "running", tool: null, connector: null, toolDetail: null },
      { runId: "r-busy-2", agentId: "a-busy", status: "queued", tool: null, connector: null, toolDetail: null },
    ] as LiveRun[];
    const consults: ConsultWithDetails[] = [
      {
        runId: "r-fail",
        agentId: "a-fail",
        consultedAgentId: "b",
        status: "asking",
        since: 1_000,
      },
      { runId: "r-ask", agentId: "a-ask", consultedAgentId: "b", status: "asking", since: 1_000 },
      {
        runId: "r-other",
        agentId: "a-busy",
        consultedAgentId: "b",
        status: "asking",
        since: 1_000,
      },
    ] as ConsultWithDetails[];
    const entries = barEntries(
      runs,
      [],
      (id) => id,
      () => undefined,
      consults,
    );
    expect(entries.map((e) => [e.id, Boolean(e.consult)])).toEqual([
      ["a-ask", true],
      ["a-busy", false],
    ]);
    expect(entriesOffScreen(entries, runs, (r) => r.runId === "r-other").map((e) => e.id)).toEqual(["a-ask"]);

    const steps: BrowserTrailStep[] = [
      { tool: "browser_open", detail: "example.com/a", at: "2026-01-01T00:00:00.000Z", failed: false },
      { tool: "browser_read", detail: null, at: "2026-01-01T00:00:01.000Z", failed: false },
      { tool: "browser_click", detail: "next", at: "2026-01-01T00:00:02.000Z", failed: false },
      { tool: "browser_read", detail: null, at: "2026-01-01T00:00:03.000Z", failed: false },
      { tool: "browser_click", detail: "next", at: "2026-01-01T00:00:04.000Z", failed: false },
      { tool: "desktop_open", detail: "Text Editor", at: "2026-01-01T00:00:05.000Z", failed: false },
      { tool: "browser_open", detail: "example.com/b", at: "2026-01-01T00:00:06.000Z", failed: false },
    ];
    expect(browserTrailHosts(steps)).toEqual(["example.com", "Text Editor"]);
    expect(browserTrailLines(steps).map((l) => [l.steps.length, l.times])).toEqual([
      [1, 1],
      [2, 2],
      [1, 1],
      [1, 1],
    ]);

    expect(countryLocale("br", "en")).toBe("pt-BR");
    expect(countryLocale("CA", "fr")).toBe("fr");
    expect(countryLocale("CA", "en")).toBe("en");
    expect(countryLocale("BE", "de")).toBe("de");
    expect(countryLocale("BE", "en")).toBe("nl");
    expect(countryLocale("CH", "it")).toBe("it");
    expect(countryLocale("CH", "en")).toBe("de");
    expect(countryLocale("ZZ", "es")).toBe("es");
  });

  test("centralDayView, routineTemplateOptions and futureRunsByRoutine match parity", () => {
    const now = new Date("2026-12-27T00:00:00.000Z");
    const ws = new Map([["org-1", {}]]);
    const e1 = {
      orgId: "org-1",
      id: "e1",
      allDay: false,
      start: "2026-12-27T10:00:00.000Z",
      end: "2026-12-27T12:00:00.000Z",
    };
    const e2 = {
      orgId: "org-1",
      id: "e2",
      allDay: false,
      start: "2026-12-27T11:00:00.000Z",
      end: "2026-12-27T11:30:00.000Z",
    };
    const eAll = {
      orgId: "org-1",
      id: "e0",
      allDay: true,
      start: "2026-12-27T00:00:00.000Z",
      end: "2026-12-28T00:00:00.000Z",
    };
    const view = centralDayView(
      {
        unavailable: ["org-1", "org-2"],
        tasks: [
          { orgId: "org-1", id: "t1", dueDate: "2026-12-25" },
          { orgId: "org-1", id: "t2", dueDate: "2026-12-24" },
          { orgId: "org-1", id: "t3", dueDate: null },
        ],
        events: [e2, e1, eAll],
      } as unknown as Parameters<typeof centralDayView>[0],
      ws,
      "",
      now,
      now,
    );
    expect(view.events.map((e) => e.id)).toEqual(["e0", "e1", "e2"]);
    expect(view.conflicts.has(e1 as never)).toBe(true);
    expect(view.conflicts.has(e2 as never)).toBe(true);
    expect(view.conflicts.has(eAll as never)).toBe(false);
    expect(view.tasks.overdue.map((t) => t.id)).toEqual(["t2", "t1"]);

    const catalog = [
      { id: "github", label: "GitHub", available: true },
      { id: "github", label: "GitHub Duplicate", available: true },
      { id: "sentry", label: "Sentry", available: false },
    ] as ConnectorDef[];
    const options = routineTemplateOptions(fakeT, catalog);
    expect(options.find((o) => o.value === "prs")?.apps.map((a) => a.label)).toEqual(["GitHub"]);
    expect(options.find((o) => o.value === "errors")).toBeUndefined();

    const to = new Date("2027-01-10T00:00:00.000Z");
    const lookup = futureRunsByRoutine(
      [
        { routineId: "r1", at: "2026-12-29T00:00:00.000Z" },
        { routineId: "r1", at: "2026-12-28T00:00:00.000Z" },
        { routineId: "r1", at: "2026-12-26T00:00:00.000Z" },
      ],
      now,
      to,
    );
    expect(lookup({ id: "r1", nextRunAt: null })).toEqual(["2026-12-28T00:00:00.000Z", "2026-12-29T00:00:00.000Z"]);
    expect(lookup({ id: "r2", nextRunAt: "2026-12-30T00:00:00.000Z" })).toEqual(["2026-12-30T00:00:00.000Z"]);
  });
});
