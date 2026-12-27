import { describe, expect, test } from "bun:test";
import { QueryClient, type QueryKey, QueryObserver } from "@tanstack/react-query";
import { keys } from "../src/api/keys";
import { refreshPortalClient } from "../src/api/portal-queries";
import type { ChannelMember, Poll } from "../src/api/types";
import { crmKeys, invalidateCrmWhatsAppLink } from "../src/crm/queries";
import { invalidateKanbanBoardChange, kanbanKeys } from "../src/kanban/queries";
import { boldRuns } from "../src/lib/actions";
import { isDraftAddress } from "../src/lib/approval-draft";
import { EMAIL, isEmail } from "../src/lib/auth-text";
import { pollTally } from "../src/lib/blocks";
import { agentComputer, channelComputers, spansComputers } from "../src/lib/channel-machines";
import { sameServer, serverCovers } from "../src/lib/custom-tools";
import { parse as parseOpenBotRun } from "../src/lib/import/openbotrun";
import { Draft } from "../src/lib/import/shared";
import { folderName, installCommand } from "../src/lib/machines";
import { liveKeys, refreshLiveArtifactLists } from "../src/live/queries";
import { invalidateVideoReviews } from "../src/video-reviews/hooks";
import { reviewLinksIn } from "../src/video-reviews/words";

async function mountObserved(qc: QueryClient, entries: readonly QueryKey[]) {
  const refetched: QueryKey[] = [];
  const unsubs: (() => void)[] = [];
  for (const queryKey of entries) {
    const queryFn = async () => {
      refetched.push(queryKey);
      return { ok: true };
    };
    const obs = new QueryObserver(qc, { queryKey, queryFn, staleTime: 30_000 });
    unsubs.push(obs.subscribe(() => {}));
    await qc.ensureQueryData({ queryKey, queryFn, staleTime: 30_000 });
  }
  refetched.length = 0;
  return {
    refetched,
    cleanup() {
      for (const unsub of unsubs) unsub();
      qc.clear();
    },
  };
}

describe("linear string scanning and zero-backtracking regexes", () => {
  test("boldRuns matches regex semantics on edge cases and stays linear on unclosed tags", () => {
    const refBoldRuns = (text: string) => {
      const out: { text: string; bold: boolean }[] = [];
      const re = /<b>([\s\S]*?)<\/b>/g;
      let last = 0;
      for (let m = re.exec(text); m; m = re.exec(text)) {
        if (m.index > last) out.push({ text: text.slice(last, m.index), bold: false });
        if (m[1]) out.push({ text: m[1], bold: true });
        last = m.index + m[0].length;
      }
      if (last < text.length) out.push({ text: text.slice(last), bold: false });
      return out;
    };

    const cases = [
      "",
      "plain text",
      "<b>bold</b>",
      "<b></b>",
      "a <b>b</b> c <b>d</b> e",
      "<b>unclosed",
      "<b>first<b>second</b>after",
      "a<b>b<b>c</b>d<b>e",
      "<b>multi\nline</b>",
      "</b><b>x</b>",
      "<b></b><b>a</b></b>",
      "<b>".repeat(50),
    ];
    for (const c of cases) expect(boldRuns(c)).toEqual(refBoldRuns(c));

    const pathological = "<b>".repeat(25_000);
    const t0 = performance.now();
    const result = boldRuns(pathological);
    expect(performance.now() - t0).toBeLessThan(100);
    expect(result).toEqual([{ text: pathological, bold: false }]);
  });

  test("trailing-slash stripping in folderName, installCommand, sameServer, serverCovers, and openbotrun stays linear", () => {
    const refFolderName = (path: string) => {
      const parts = path.replace(/[\\/]+$/, "").split(/[\\/]/);
      return parts[parts.length - 1] || path;
    };
    const paths = [
      "",
      "/",
      "///",
      "\\\\\\",
      "/\\/\\",
      "foo",
      "/Users/you/Projects/loja-v5",
      "/Users/you/Projects/loja-v5///",
      "C:\\Users\\you\\repo\\\\",
      "/a/b/",
      "a\\b",
      "/a",
    ];
    for (const p of paths) expect(folderName(p)).toBe(refFolderName(p));

    const longPath = `${"/".repeat(25_000)}a`;
    const t0 = performance.now();
    expect(folderName(longPath)).toBe("a");
    expect(installCommand(`https://dougbot.app${"/".repeat(25_000)}`)).toBe(
      "curl -fsSL https://dougbot.app/api/machines/install.sh | sh",
    );
    const longUrl = `https://example.com/${"/".repeat(25_000)}x`;
    expect(sameServer(longUrl, longUrl.toUpperCase())).toBe(true);
    expect(sameServer("https://a.com///", "https://A.COM/")).toBe(true);
    expect(sameServer("https://a.com/x", "https://a.com/y")).toBe(false);
    expect(sameServer(null, "https://a.com")).toBe(false);
    expect(serverCovers("https://a.com///", "https://a.com/mcp?v=1")).toBe(true);
    expect(serverCovers(`https://a.com/${"/".repeat(25_000)}x`, "https://a.com/other")).toBe(false);

    const manifest = JSON.stringify({
      format: "openbot-agent-import",
      version: 1,
      source: { app: "grok-bot" },
      agents: [
        {
          key: "bot",
          name: "Bot",
          files: `agents/bot/${"/".repeat(25_000)}dir///`,
          skills: [],
        },
      ],
      channels: [],
    });
    const importFiles = [{ name: "openbot-import.json", text: manifest }];
    const draft = new Draft(importFiles, {});
    parseOpenBotRun(importFiles, draft);
    expect(performance.now() - t0).toBeLessThan(200);
  });

  test("email regexes in auth-text and approval-draft are mathematically equivalent and zero-backtracking", () => {
    const refAuth = /^[^\s@,;:<>()[\]"]+@[^\s@,;:<>()[\]"]+\.[^\s@,;:<>()[\]"]+$/;
    const refDraft = /^[^\s@<>()",;:]+@[^\s@<>()",;:]+\.[^\s@<>()",;:]+$/;
    const alpha = ["a", ".", "@", " "];

    const checkAll = (cur: string, maxLen: number) => {
      expect(EMAIL.test(cur)).toBe(refAuth.test(cur));
      expect(isEmail(cur)).toBe(refAuth.test(cur.trim()));
      expect(isDraftAddress(cur)).toBe(refDraft.test(cur));
      if (cur.length === maxLen) return;
      for (const ch of alpha) checkAll(cur + ch, maxLen);
    };
    checkAll("", 6);

    for (const s of [
      "user@example.com",
      "a@b.c",
      "a@..b",
      "a@b..c",
      "a@.b.c",
      "a@.b",
      "a@b.",
      "a@...",
      "a@..",
      " a@b.c ",
      "user+tag@sub.domain.co.uk",
      "user@[1.2.3.4]",
      "user@a,b.com",
      "user@a;b.com",
      "user@a:b.com",
      "user@a<b>.com",
      "user@a(b).com",
      'user@"a".com',
      "a@b.c@d.e",
    ]) {
      expect(isEmail(s)).toBe(refAuth.test(s.trim()));
      expect(isDraftAddress(s)).toBe(refDraft.test(s));
    }

    const pathological = `a@${".".repeat(25_000)} x`;
    const t0 = performance.now();
    expect(EMAIL.test(`a@${".".repeat(25_000)} `)).toBe(false);
    expect(isEmail(pathological)).toBe(false);
    expect(isDraftAddress(pathological)).toBe(false);
    expect(performance.now() - t0).toBeLessThan(100);
  });
});

describe("single-pass collection helpers", () => {
  test("reviewLinksIn fast-rejects short strings and deduplicates many links in order", () => {
    const org = "11111111-1111-4111-8111-111111111111";
    const r1 = "22222222-2222-4222-8222-000000000001";
    const exact85 = `/org/${org}/review/${r1}`;
    expect(exact85.length).toBe(85);
    expect(reviewLinksIn(exact85.slice(0, 84))).toEqual([]);
    expect(reviewLinksIn(exact85)).toEqual([{ orgId: org, reviewId: r1 }]);
    expect(reviewLinksIn(`https://x/ORG/${org}/Review/${r1}`)).toEqual([{ orgId: org, reviewId: r1 }]);
    expect(reviewLinksIn(`https://x/org/${org}/review/${r1}a`)).toEqual([]);

    const many = Array.from(
      { length: 500 },
      (_, i) => `https://dougbot.app/org/${org}/review/22222222-2222-4222-8222-${String(i % 250).padStart(12, "0")}`,
    ).join(" ");
    const links = reviewLinksIn(many);
    expect(links).toHaveLength(250);
    expect(links[0]?.reviewId).toBe("22222222-2222-4222-8222-000000000000");
    expect(links[249]?.reviewId).toBe("22222222-2222-4222-8222-000000000249");
  });

  test("agentComputer matches channelComputers+spansComputers across all edge cases", () => {
    const refAgentComputer = (members: readonly ChannelMember[] | null | undefined, agentId: string) => {
      if (!spansComputers(channelComputers(members))) return null;
      return members?.find((m) => m.type === "agent" && m.id === agentId)?.machine ?? null;
    };

    const m1 = { id: "m-1", name: "Mac", os: "darwin", online: true, linked: false };
    const m2 = { id: "m-2", name: "Linux", os: "linux", online: false, linked: false };
    const multi: ChannelMember[] = [
      { id: "p-1", type: "person", machine: null },
      { id: "a-1", type: "agent", machine: m1 },
      { id: "a-2", type: "agent", machine: m2 },
      { id: "a-3", type: "agent", machine: null },
    ];
    const single: ChannelMember[] = [
      { id: "a-1", type: "agent", machine: m1 },
      { id: "a-2", type: "agent", machine: m1 },
    ];
    const dupNullFirst: ChannelMember[] = [
      { id: "a-1", type: "agent", machine: null },
      { id: "a-1", type: "agent", machine: m1 },
      { id: "a-2", type: "agent", machine: m2 },
    ];

    for (const [members, id] of [
      [null, "a-1"],
      [undefined, "a-1"],
      [[], "a-1"],
      [single, "a-1"],
      [multi, "a-1"],
      [multi, "a-2"],
      [multi, "a-3"],
      [multi, "p-1"],
      [multi, "missing"],
      [dupNullFirst, "a-1"],
    ] as const) {
      expect(agentComputer(members, id)).toEqual(refAgentComputer(members, id));
    }
  });

  test("pollTally matches per-option filter semantics including out-of-range and zero-people polls", () => {
    const options = Array.from({ length: 20 }, (_, i) => `Option ${i}`);
    const poll: Poll = {
      id: "poll-1",
      closesAt: "2030-01-01T00:00:00.000Z",
      closedAt: null,
      people: 500,
      votes: [
        ...Array.from({ length: 500 }, (_, i) => ({ userId: `u-${i}`, option: i % 20 })),
        { userId: "bad-neg", option: -1 },
        { userId: "bad-high", option: 99 },
        { userId: "bad-float", option: 1.5 },
      ],
    };
    const expected = options.map((label, option) => {
      const voters = poll.votes.filter((v) => v.option === option).map((v) => v.userId);
      return { option, label, voters, share: poll.people > 0 ? voters.length / poll.people : 0 };
    });
    expect(pollTally(options, poll)).toEqual(expected);
    expect(pollTally(["A", "B"], { ...poll, people: 0, votes: [{ userId: "u1", option: 0 }] })).toEqual([
      { option: 0, label: "A", voters: ["u1"], share: 0 },
      { option: 1, label: "B", voters: [], share: 0 },
    ]);
  });
});

describe("surgical TanStack Query invalidations", () => {
  const orgId = "org-1";

  test("refreshLiveArtifactLists refreshes list/week (and optional one/:id) without wiping blobs or office previews", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const qks: QueryKey[] = [keys.artifactList(orgId, {}), keys.artifactWeek(orgId, "all", "UTC")];
    for (let i = 0; i < 15; i++) {
      qks.push(
        keys.artifact(orgId, `f-${i}`),
        keys.artifactBlob(orgId, `f-${i}`, 1),
        keys.artifactVersions(orgId, `f-${i}`),
        liveKeys.officePreview(orgId, `f-${i}`, 1),
        keys.deliveryApprovals(orgId, `f-${i}`),
      );
    }
    const mounted = await mountObserved(qc, qks);
    try {
      await refreshLiveArtifactLists(qc, orgId);
      expect(mounted.refetched).toHaveLength(2);
      expect(mounted.refetched).toContainEqual(keys.artifactList(orgId, {}));
      expect(mounted.refetched).toContainEqual(keys.artifactWeek(orgId, "all", "UTC"));

      mounted.refetched.length = 0;
      await refreshLiveArtifactLists(qc, orgId, "f-0");
      expect(mounted.refetched).toHaveLength(3);
      expect(mounted.refetched).toContainEqual(keys.artifact(orgId, "f-0"));
    } finally {
      mounted.cleanup();
    }
  });

  test("invalidateKanbanBoardChange only refetches the affected board, list, search, and card activity", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const qks: QueryKey[] = [kanbanKeys.list(orgId), crmKeys.companies(orgId, {}), crmKeys.contacts(orgId, {})];
    for (let b = 0; b < 12; b++) {
      qks.push(kanbanKeys.board(orgId, `b-${b}`), kanbanKeys.search(orgId, `b-${b}`, {}));
      for (let c = 0; c < 5; c++) qks.push(kanbanKeys.activity(orgId, `b-${b}-c-${c}`));
    }
    for (let w = 0; w < 6; w++) qks.push(crmKeys.whatsapp(orgId, `chat-${w}`));
    const mounted = await mountObserved(qc, qks);
    try {
      await invalidateKanbanBoardChange(qc, orgId, "b-0", { cardId: "b-0-c-0" });
      expect(mounted.refetched).toHaveLength(4);
      expect(mounted.refetched).toContainEqual(kanbanKeys.board(orgId, "b-0"));
      expect(mounted.refetched).toContainEqual(kanbanKeys.list(orgId));
      expect(mounted.refetched).toContainEqual(kanbanKeys.search(orgId, "b-0", {}));
      expect(mounted.refetched).toContainEqual(kanbanKeys.activity(orgId, "b-0-c-0"));
    } finally {
      mounted.cleanup();
    }
  });

  test("invalidateCrmWhatsAppLink only refetches the target chat, linked contact(s), and contact lists", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const qks: QueryKey[] = [crmKeys.companies(orgId, {}), crmKeys.contacts(orgId, {})];
    for (let i = 0; i < 15; i++) {
      qks.push(crmKeys.company(orgId, `co-${i}`), crmKeys.contact(orgId, `ct-${i}`));
    }
    for (let i = 0; i < 20; i++) qks.push(crmKeys.whatsapp(orgId, `chat-${i}`));
    const mounted = await mountObserved(qc, qks);
    try {
      await invalidateCrmWhatsAppLink(qc, orgId, "chat-0", ["ct-0", "ct-0"]);
      expect(mounted.refetched).toHaveLength(3);
      expect(mounted.refetched).toContainEqual(crmKeys.whatsapp(orgId, "chat-0"));
      expect(mounted.refetched).toContainEqual(crmKeys.contact(orgId, "ct-0"));
      expect(mounted.refetched).toContainEqual(crmKeys.contacts(orgId, {}));
    } finally {
      mounted.cleanup();
    }
  });

  test("invalidateVideoReviews uses exact keys and skips immutable design sources and timelines", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const qks: QueryKey[] = [["org", orgId, "video-reviews"]];
    for (let i = 0; i < 12; i++) {
      const rid = `rev-${i}`;
      qks.push(
        ["org", orgId, "video-reviews", rid],
        ["org", orgId, "video-reviews", rid, "source", 1],
        ["org", orgId, "video-reviews", rid, "source", 2],
        ["org", orgId, "video-reviews", rid, "timeline", 2],
      );
    }
    const mounted = await mountObserved(qc, qks);
    try {
      await invalidateVideoReviews(qc, orgId, ["rev-0", "rev-1"]);
      expect(mounted.refetched).toHaveLength(3);
      expect(mounted.refetched).toContainEqual(["org", orgId, "video-reviews"]);
      expect(mounted.refetched).toContainEqual(["org", orgId, "video-reviews", "rev-0"]);
      expect(mounted.refetched).toContainEqual(["org", orgId, "video-reviews", "rev-1"]);
    } finally {
      mounted.cleanup();
    }
  });

  test("refreshPortalClient excludes other clients' board/plan/history/archived and after-approve", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const qks: QueryKey[] = [
      keys.portalOverview(orgId),
      keys.portalMine(orgId),
      keys.portalPipeline(orgId),
      keys.portalToSchedule(orgId),
      keys.portalTasks(orgId),
      [...keys.portal(orgId), "after-approve"],
    ];
    for (let i = 0; i < 25; i++) {
      const c = `client-${i}`;
      qks.push(keys.portalBoard(orgId, c), keys.portalPlan(orgId, c), keys.portalHistory(orgId, c, `item-${i}`), [
        ...keys.portal(orgId),
        "archived",
        c,
      ]);
    }
    const mounted = await mountObserved(qc, qks);
    try {
      await refreshPortalClient(qc, orgId, "client-0");
      expect(mounted.refetched).toHaveLength(9);
      expect(mounted.refetched).not.toContainEqual([...keys.portal(orgId), "after-approve"]);
      expect(mounted.refetched).toContainEqual(keys.portalBoard(orgId, "client-0"));
      expect(mounted.refetched).toContainEqual(keys.portalPlan(orgId, "client-0"));
      expect(mounted.refetched).toContainEqual(keys.portalHistory(orgId, "client-0", "item-0"));
      expect(mounted.refetched).toContainEqual([...keys.portal(orgId), "archived", "client-0"]);
      expect(mounted.refetched).not.toContainEqual(keys.portalBoard(orgId, "client-1"));
      expect(mounted.refetched).not.toContainEqual(keys.portalPlan(orgId, "client-1"));
      expect(mounted.refetched).not.toContainEqual(keys.portalHistory(orgId, "client-1", "item-1"));
      expect(mounted.refetched).not.toContainEqual([...keys.portal(orgId), "archived", "client-1"]);
    } finally {
      mounted.cleanup();
    }
  });
});
