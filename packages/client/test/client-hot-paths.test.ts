import { afterEach, describe, expect, test } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import { applyReactions, cacheMessageWork } from "../src/api/queries";
import type { Message, ReactionCount, WorkView } from "../src/api/types";
import { keys, type OlderPages } from "../src/index";
import { readPhrase } from "../src/lib/agenda-phrase";
import {
  type CalItem,
  dayEntries,
  dayRuns,
  hourLabel,
  isBarItem,
  layoutBars,
  onDay,
  shortDay,
  viewDays,
} from "../src/lib/calendar";
import { captionOptionsOf } from "../src/lib/copy-craft";
import { portalMonthName, portalWhen } from "../src/lib/portal";
import { findPromise } from "../src/lib/promise-check";
import { deleteLeavers } from "../src/lib/roles";
import { markTerms } from "../src/lib/search-filters";
import { linkParts } from "../src/lib/text-links";
import { norm } from "../src/lib/tool-review";
import { resolveWikiLink, splitSection, wikiSlug } from "../src/lib/wiki";
import { splitCanceled, toolItemsSaved, type Work, type WorkItem } from "../src/lib/work";
import { LIVE_TIMING, LiveRoom, type LiveRoomOptions, liveSocketUrl } from "../src/live";
import { FakeLiveServer } from "../src/live/testing";
import { applySteerEvent, emptySteer, type SteerEvent, steerStateIn } from "../src/realtime/steer";
import { FILE, fakeClock, ORG, QUICK } from "./live-helpers";

describe("ReDoS-free parsers and exact match parity", () => {
  const now = new Date(2026, 11, 16, 10, 0);

  test("findPromise matches all valid EN/PT whitespace and preposition shapes and resists 6 KB whitespace", () => {
    const ptCases: [string, string | undefined][] = [
      ["entrego sexta 15h", "15:00"],
      ["entrego sexta, 15h", "15:00"],
      ["entrego sexta,15h30", "15:30"],
      ["entrego sexta às 15h", "15:00"],
      ["entrego sexta as 15:30", "15:30"],
      ["entrego sexta, às 15h", "15:00"],
      ["entrego sexta até 15h", "15:00"],
      ["entrego sexta ate 15:45", "15:45"],
      ["entrego sexta até às 15h", "15:00"],
      ["entrego sexta, até às 15h30", "15:30"],
      ["entrego sexta,  ate   as  15:00", "15:00"],
      ["entrego sexta até15h", undefined],
      ["entrego sexta 20", undefined],
    ];
    for (const [text, expectedTime] of ptCases) {
      const found = findPromise(text, now);
      expect(found?.day).toBe("2026-12-18");
      expect(found?.time).toBe(expectedTime);
    }

    const enCases: [string, string | undefined][] = [
      ["I'll send it by Friday 3pm", "15:00"],
      ["I'll send it by Friday, 3pm", "15:00"],
      ["I'll send it by Friday,3:30pm", "15:30"],
      ["I'll send it by Friday at 3pm", "15:00"],
      ["I'll send it by Friday, at 3:15 pm", "15:15"],
      ["I'll send it by Friday before 4pm", "16:00"],
      ["I'll send it by Friday, by 11am", "11:00"],
      ["I'll send it by Friday at3pm", "15:00"],
      ["I'll send it by Friday at the office", undefined],
    ];
    for (const [text, expectedTime] of enCases) {
      const found = findPromise(text, now);
      expect(found?.day).toBe("2026-12-18");
      expect(found?.time).toBe(expectedTime);
    }

    // 6 KB adversarial whitespace inputs must complete linearly without backtracking stalls.
    const pad = " ".repeat(6000);
    for (const draft of [
      `entrego até sexta${pad}combinado`,
      `entrego até sexta, até${pad}combinado`,
      `I'll send it by Friday${pad}thanks`,
      `I'll send it by Friday, at${pad}noon`,
    ]) {
      const found = findPromise(draft, now);
      expect(found?.day).toBe("2026-12-18");
      expect(found?.time).toBeUndefined();
    }
  });

  test("linkParts extracts URLs and emails cleanly and resists 6 KB dotted non-email inputs", () => {
    expect(linkParts("Contact alice.smith+ops@sub.example.co.uk or www.example.org/docs.")).toEqual([
      { text: "Contact " },
      { text: "alice.smith+ops@sub.example.co.uk", href: "mailto:alice.smith+ops@sub.example.co.uk" },
      { text: " or " },
      { text: "www.example.org/docs", href: "https://www.example.org/docs" },
      { text: "." },
    ]);
    expect(linkParts("(dev-team@dougbot.app)")).toEqual([
      { text: "(" },
      { text: "dev-team@dougbot.app", href: "mailto:dev-team@dougbot.app" },
      { text: ")" },
    ]);
    const adversarial = `${"a.".repeat(3000)}a`;
    expect(linkParts(adversarial)).toEqual([{ text: adversarial }]);
  });

  test("splitCanceled matches legacy trailing-italic semantics on all edge cases and resists 6 KB whitespace", () => {
    const legacy = (body: string) => {
      const match = /\n*\s*_([^_\n]+)_\s*$/.exec(body);
      return match ? body.slice(0, match.index).trimEnd() : body;
    };
    const cases = [
      "",
      "_",
      "__",
      "___",
      "_a_",
      "_Stopped._",
      "  \n _Stopped._  ",
      "Oi\n\n_Interrompido._   ",
      "hello _Stopped._",
      "hello_Stopped._",
      "a _first_ _second_",
      "a _first__",
      "hello _a\nb_",
      "a\n_b_",
      "plain text   ",
      "line 1\nline 2\n",
      "a _ok_ \t\r\n",
    ];
    for (const body of cases) {
      expect(splitCanceled(body, { canceled: true }).body).toBe(legacy(body));
    }
    const bigNewlines = `hello${"\n".repeat(6000)}_unclosed`;
    expect(splitCanceled(bigNewlines, { canceled: true }).body).toBe(bigNewlines);
    const bigSpaces = `hello${" ".repeat(6000)}world`;
    expect(splitCanceled(bigSpaces, { canceled: true }).body).toBe(bigSpaces);
  });

  test("captionOptionsOf preserves header parsing parity and resists 6 KB whitespace lines", () => {
    const reply = [
      "   ### **Opção 1** — Direta",
      "   Primeira frase da legenda um. Segunda frase com convite.",
      "__Opção 2:__ Comece o dia com café fresco. Passe por aqui hoje cedo.",
      "  ### Opção 3",
      "A terceira opção chega quente. Experimente o novo blend da casa.",
    ].join("\n");
    const opts = captionOptionsOf(reply);
    expect(opts.map((o) => o.label)).toEqual(["Opção 1", "Opção 2", "Opção 3"]);
    expect(opts[0]?.start).toBe("Primeira frase da legenda um.");
    expect(opts[1]?.start).toBe("Comece o dia com café fresco.");

    const adversarial = [
      `${" ".repeat(6000)}plain line`,
      `###${" ".repeat(6000)}not an option`,
      `**${" ".repeat(6000)}still not an option`,
    ].join("\n");
    expect(captionOptionsOf(adversarial)).toEqual([]);
  });
});

describe("steer event short-circuiting with lazy WeakMap index", () => {
  test("streaming deltas and finished runs short-circuit over large settled history while tracking active transitions", () => {
    let state = emptySteer;
    for (let i = 0; i < 400; i++) {
      const runId = `hist-${i}`;
      const msgId = `m-${i}`;
      state = applySteerEvent(state, {
        type: "agent.run.steered",
        channelId: "c1",
        runId,
        agentId: "ada",
        messageId: msgId,
      });
      state = applySteerEvent(state, {
        type: "agent.run.read",
        channelId: "c1",
        runId,
        agentId: "ada",
        messageIds: [msgId],
      });
    }
    // Streaming tokens for an unrelated run return the exact same state reference.
    const delta: SteerEvent = { type: "agent.delta", channelId: "c1", runId: "active-1" };
    const afterDelta = applySteerEvent(state, delta);
    expect(afterDelta).toBe(state);
    expect(
      applySteerEvent(afterDelta, { type: "run.finished", channelId: "c1", runId: "active-1", status: "done" }),
    ).toBe(state);

    // Redispatched message (`starts: true`) flips from waiting -> read on the new run's first delta, then stays settled.
    let s = applySteerEvent(state, {
      type: "agent.run.redispatched",
      channelId: "c1",
      runId: "old",
      newRunId: "r-new",
      agentId: "ada",
      messageIds: ["m-re"],
    });
    expect(steerStateIn(s, "m-re")).toEqual({ runId: "r-new", agentId: "ada", state: "waiting" });
    expect(applySteerEvent(s, { type: "agent.run", channelId: "c1", runId: "r-new", status: "queued" })).toBe(s);
    s = applySteerEvent(s, { type: "agent.delta", channelId: "c1", runId: "r-new" });
    expect(steerStateIn(s, "m-re")?.state).toBe("read");
    expect(applySteerEvent(s, { type: "agent.delta", channelId: "c1", runId: "r-new" })).toBe(s);

    // Normal steered message (no `starts`) is untouched by deltas and settled on run.finished.
    s = applySteerEvent(s, {
      type: "agent.run.steered",
      channelId: "c1",
      runId: "r-live",
      agentId: "ada",
      messageId: "m-live",
    });
    expect(applySteerEvent(s, { type: "agent.delta", channelId: "c1", runId: "r-live" })).toBe(s);
    expect(steerStateIn(s, "m-live")?.state).toBe("waiting");
    s = applySteerEvent(s, { type: "run.finished", channelId: "c1", runId: "r-live", status: "done" });
    expect(steerStateIn(s, "m-live")?.state).toBe("read");
    expect(applySteerEvent(s, { type: "run.finished", channelId: "c1", runId: "r-live", status: "done" })).toBe(s);
  });
});

describe("LiveRoom suppresses self cursor/view listener storms while still broadcasting", () => {
  const made: { rooms: LiveRoom[]; servers: FakeLiveServer[] } = { rooms: [], servers: [] };
  afterEach(() => {
    for (const r of made.rooms.splice(0)) r.destroy();
    for (const s of made.servers.splice(0)) s.destroy();
  });

  test("local cursor and view moves do not invoke local peerListeners, yet update peers() and reach remote peers", async () => {
    const clock = fakeClock();
    const server = new FakeLiveServer({ timers: clock.timers, savedDelayMs: 40 });
    made.servers.push(server);
    server.addFile(FILE, { kind: "canvas", mode: "edit" });
    const makeRoom = (id: string) => {
      const opts: LiveRoomOptions = {
        orgId: ORG,
        fileId: FILE,
        me: { kind: "person", id },
        kind: "canvas",
        url: liveSocketUrl("https://app.example.com", ORG, FILE),
        createSocket: server.socketFactory(),
        loadState: async () => server.loadState(FILE),
        timers: clock.timers,
        now: clock.now,
        timing: QUICK,
        backoffJitter: 0,
      };
      const r = new LiveRoom(opts);
      made.rooms.push(r);
      return r;
    };
    const step = async (ms = 0) => {
      clock.advance(ms);
      await server.settle();
    };

    const a = makeRoom("ada");
    const b = makeRoom("bea");
    await step(LIVE_TIMING.awarenessMs);

    let localNotifies = 0;
    let remoteNotifies = 0;
    a.onPeers(() => localNotifies++);
    b.onPeers(() => remoteNotifies++);

    for (let i = 0; i < 50; i++) {
      a.setLocal({ cursor: { x: i * 10, y: i * 5, space: "canvas" } });
      a.setLocal({ view: { x: i, y: i, zoom: 1, w: 800, h: 600 } });
    }
    expect(localNotifies).toBe(0);
    // Reading peers() directly reflects the latest local cursor/view.
    expect(a.peers().find((p) => p.self)?.state.cursor).toEqual({ x: 490, y: 245, space: "canvas" });
    expect(a.peers().find((p) => p.self)?.state.view).toEqual({ x: 49, y: 49, zoom: 1, w: 800, h: 600 });

    // Remote peers still receive awareness broadcasts and fire their peerListeners.
    await step(LIVE_TIMING.awarenessMs);
    expect(remoteNotifies).toBeGreaterThan(0);
    expect(b.peers().find((p) => p.user.id === "ada")?.state.cursor).toEqual({ x: 490, y: 245, space: "canvas" });

    // Removing cursor locally stays quiet locally and propagates remotely.
    a.setLocal({ cursor: undefined });
    expect(localNotifies).toBe(0);
    await step(LIVE_TIMING.awarenessMs);
    expect(b.peers().find((p) => p.user.id === "ada")?.state.cursor).toBeUndefined();

    // Non-quiet local updates (mode, selection, user) still invoke local peerListeners.
    a.setLocal({ mode: "editing" });
    expect(localNotifies).toBe(1);
    a.setLocal({ sel: { canvas: ["shape-1"] }, cursor: { x: 1, y: 2, space: "canvas" } });
    expect(localNotifies).toBe(2);
    a.setUser({ kind: "person", id: "ada-2" });
    expect(localNotifies).toBe(3);
  });
});

describe("wiki link resolution index", () => {
  test("matches 3-pass reference on title, path, slug, duplicates, accents, and section links", () => {
    const pages = [
      { slug: "guia-de-deploy", title: "Guia de Deploy", folder: "Engenharia" },
      { slug: "guia-de-deploy-2", title: "Guia de Deploy", folder: "Operações" },
      { slug: "introducao", title: "Introdução", folder: "Produto/Docs" },
      { slug: "custom-slug", title: "Runbook Prod", folder: "Infra" },
    ];
    const refResolve = (title: string) => {
      const fold = (s: string) =>
        s
          .toLowerCase()
          .normalize("NFD")
          .replace(/[\u0300-\u036f]/g, "")
          .trim();
      const want = fold(splitSection(title).title);
      const slug = wikiSlug(splitSection(title).title);
      return (
        pages.find((p) => fold(p.title) === want) ??
        pages.find((p) => fold(p.folder ? `${p.folder}/${p.title}` : p.title) === want) ??
        pages.find((p) => p.slug === slug)
      );
    };

    const queries = [
      "Guia de Deploy",
      "guia de deploy#passo-1",
      "Operacoes/Guia de Deploy",
      "Produto/Docs/Introducao",
      "custom-slug",
      "Runbook Prod",
      "missing-page",
    ];
    for (const q of queries) {
      expect(resolveWikiLink(pages, q)).toBe(refResolve(q));
    }
    expect(resolveWikiLink([], "Guia")).toBeUndefined();
    // Fresh array reference builds its own index.
    const subset = pages.slice(1, 2);
    expect(resolveWikiLink(subset, "Guia de Deploy")).toBe(pages[1]);
  });
});

describe("agenda-phrase precompiled tables and ASCII fast path", () => {
  const now = new Date(2026, 11, 21, 10, 20);
  const projects = [
    { id: "p1", name: "Financeiro" },
    { id: "p2", name: "Casa Nova" },
  ];
  const agents = [{ id: "a1", name: "Rosa", handle: "rosa" }];

  test("produces stable results across repeated calls with no global regex lastIndex leakage", () => {
    const inputs: [string, string][] = [
      ["Call bank tomorrow at 3pm for 45 min urgent", "en"],
      ["Review 14:30 every weekday", "en"],
      ["Ligar pro contador amanhã às 15h30 por 45 min #financeiro @rosa", "pt-BR"],
      ["Mandar relatório toda segunda e quinta às 9h", "pt-BR"],
      ["Gimnasio mañana a las 4 de la tarde", "es"],
      ["Café de la mañana", "es"],
      ["Anruf 14:30", "de"],
    ];
    for (const [text, language] of inputs) {
      const first = readPhrase(text, { now, language, projects, agents });
      const second = readPhrase(text, { now, language, projects, agents });
      expect(second).toEqual(first);
    }
    expect(readPhrase("Café de la mañana", { now, language: "es" }).day).toBeNull();
    expect(readPhrase("Call bank tomorrow at 3pm", { now, language: "en", projects, agents }).projectId).toBeNull();
  });
});

describe("queries.ts: sameWorkView and applyReactions", () => {
  const msg = (over: Partial<Message>): Message => ({
    id: "m",
    channelId: "c1",
    threadId: null,
    author: { type: "person", id: "u1" },
    body: "body",
    mentionedAgentIds: [],
    agentRunId: null,
    meta: {},
    createdAt: "2026-10-16T04:24:00.000Z",
    ...over,
  });

  const makeWork = (over: Partial<WorkView> = {}): WorkView => ({
    id: "w1",
    agentId: "ada",
    channelId: "c1",
    title: "Build report",
    status: "live",
    state: "working",
    how: "agent",
    anchorMessageId: "anchor",
    threadId: "anchor",
    homeThreadId: null,
    runId: "r1",
    requestedByUserId: "u1",
    startedAt: "2026-10-16T01:00:00.000Z",
    finishedAt: null,
    nextUpdateAt: "2026-10-16T04:10:00.000Z",
    estimateAt: null,
    lastUpdate: { text: "Running checks", at: "2026-10-16T04:00:00.000Z", seq: 2 },
    question: null,
    plan: [
      { id: "s1", text: "Collect data", state: "done" },
      { id: "s2", text: "Write summary", state: "doing" },
    ],
    issue: { id: "i1", number: 42 },
    resultMessageId: null,
    queuePosition: null,
    pausedUntil: null,
    canceledByUserId: null,
    canceledByAgentId: null,
    errorCode: null,
    ...over,
  });

  test("cacheMessageWork keeps exact array references on structurally equal WorkViews and updates on nested diffs", () => {
    const qc = new QueryClient();
    const initial = [msg({ id: "anchor", longWork: makeWork() })];
    const older: OlderPages = { pages: [msg({ id: "anchor", longWork: makeWork() })], done: false };
    qc.setQueryData(keys.messages("o1", "c1"), initial);
    qc.setQueryData(keys.olderPages("o1", "c1"), older);

    // Identical clone (plus explicit undefined optional field) keeps the exact same cache references.
    cacheMessageWork(qc, "o1", "c1", makeWork({ retrying: undefined }));
    expect(qc.getQueryData(keys.messages("o1", "c1"))).toBe(initial);
    expect(qc.getQueryData(keys.olderPages("o1", "c1"))).toBe(older);

    // Nested plan change produces an updated snapshot.
    cacheMessageWork(
      qc,
      "o1",
      "c1",
      makeWork({
        plan: [
          { id: "s1", text: "Collect data", state: "done" },
          { id: "s2", text: "Write summary", state: "done" },
        ],
      }),
    );
    const updated = qc.getQueryData<Message[]>(keys.messages("o1", "c1"));
    expect(updated).not.toBe(initial);
    expect(updated?.[0]?.longWork?.plan[1]?.state).toBe("done");
  });

  test("applyReactions targets optional channelId from tail and fires agent reactions only for new thumbs", () => {
    const qc = new QueryClient();
    for (let c = 0; c < 10; c++) {
      const ch = `c${c}`;
      const list = Array.from({ length: 50 }, (_, i) =>
        msg({
          id: `${ch}-m${i}`,
          channelId: ch,
          reactions: i === 49 ? [{ reaction: "+1", count: 1, userIds: ["u1"], agentIds: [] }] : [],
        }),
      );
      qc.setQueryData(keys.messages("o1", ch), list);
    }

    const fired: [string, "up" | "down"][] = [];
    const onReact = (id: string, kind: "up" | "down") => fired.push([id, kind]);

    // Same user already gave +1 in cached message -> does not fire again.
    applyReactions(qc, "o1", "c7-m49", [{ reaction: "+1", count: 1, userIds: ["u1"], agentIds: [] }], onReact, "c7");
    expect(fired).toEqual([]);

    // Second user adds +1 -> fires "up".
    const nextUp: ReactionCount[] = [{ reaction: "+1", count: 2, userIds: ["u1", "u2"], agentIds: [] }];
    applyReactions(qc, "o1", "c7-m49", nextUp, onReact, "c7");
    expect(fired).toEqual([["c7-m49", "up"]]);

    // Non-thumb emoji does not fire.
    applyReactions(qc, "o1", "c7-m48", [{ reaction: "🔥", count: 1, userIds: ["u1"], agentIds: [] }], onReact, "c7");
    expect(fired).toEqual([["c7-m49", "up"]]);

    // Thread fallback when message is only in a thread cache.
    qc.setQueryData(keys.thread("o1", "c7", "root"), [
      msg({ id: "t-msg", channelId: "c7", threadId: "root", reactions: [] }),
    ]);
    applyReactions(qc, "o1", "t-msg", [{ reaction: "-1", count: 1, userIds: ["u3"], agentIds: [] }], onReact, "c7");
    expect(fired).toEqual([
      ["c7-m49", "up"],
      ["t-msg", "down"],
    ]);

    // Legacy call without channelId still works.
    applyReactions(qc, "o1", "c3-m49", [{ reaction: "+1", count: 1, userIds: ["u1"], agentIds: [] }], onReact);
    expect(fired).toEqual([
      ["c7-m49", "up"],
      ["t-msg", "down"],
    ]);
  });
});

describe("calendar and portal optimizations preserve exact parity", () => {
  const focus = new Date(2026, 9, 14);
  const at = (d: Date, h: number, m = 0) => new Date(d.getFullYear(), d.getMonth(), d.getDate(), h, m);
  const mkItem = (key: string, start: Date, end: Date, extra: Partial<CalItem> = {}): CalItem => ({
    key,
    kind: "event",
    source: "person",
    title: key,
    start,
    end,
    allDay: false,
    recurring: false,
    people: [],
    ...extra,
  });

  test("shortDay, hourLabel, portalWhen, and portalMonthName match uncached Intl.DateTimeFormat", () => {
    const dates = [new Date(2026, 0, 5), new Date(2026, 5, 20), new Date(2026, 10, 21), new Date(2027, 2, 14)];
    for (const locale of ["pt-BR", "en", "es", "ja"]) {
      for (const d of dates) {
        const expectedShort = new Intl.DateTimeFormat(locale, { weekday: "short", day: "numeric", month: "short" })
          .format(d)
          .replace(/\./g, "")
          .replace(/ de /g, " ");
        expect(shortDay(locale, d)).toBe(expectedShort);
      }
      for (const h of [0, 1, 12, 13, 23]) {
        const expectedHour =
          locale === "en"
            ? new Intl.DateTimeFormat(locale, { hour: "numeric" }).format(new Date(2000, 0, 1, h))
            : `${String(h).padStart(2, "0")}:00`;
        expect(hourLabel(locale, h)).toBe(expectedHour);
      }
      const now = new Date(2026, 10, 13);
      for (const iso of ["2026-11-21T14:00:00-03:00", "2027-01-02", "2026-03-08"]) {
        const [y = 0, m = 1, day = 1] = iso.slice(0, 10).split("-").map(Number);
        const expectedDate = new Intl.DateTimeFormat(locale, {
          day: "numeric",
          month: "short",
          ...(y === now.getFullYear() ? {} : { year: "numeric" }),
        }).format(new Date(y, m - 1, day));
        const time = iso.includes("T") ? iso.slice(11, 16) : null;
        expect(portalWhen(locale, iso, now)).toBe(time ? `${expectedDate}, ${time}` : expectedDate);
      }
      for (const ym of ["2026-01", "2026-11", "2027-02"]) {
        const [y = 0, m = 1] = ym.split("-").map(Number);
        const expectedMonth = new Intl.DateTimeFormat(locale, { month: "long", year: "numeric" }).format(
          new Date(y, m - 1, 1),
        );
        expect(portalMonthName(locale, ym)).toBe(expectedMonth);
      }
    }
  });

  test("layoutBars and dayEntries match reference algorithms across month, business-week, long-span, and routine bands", () => {
    const days = viewDays("month", focus);
    const refBars = (items: CalItem[], ds: Date[]) => {
      const bars: { key: string; from: number; span: number; lane: number }[] = [];
      const lanes: number[][] = [];
      const sorted = items.filter(isBarItem).sort((a, b) => a.start.getTime() - b.start.getTime());
      for (const item of sorted) {
        const idx = ds.map((d, i) => (onDay(item, d) ? i : -1)).filter((i) => i >= 0);
        if (idx.length === 0) continue;
        const from = idx[0] as number;
        const span = (idx[idx.length - 1] as number) - from + 1;
        let lane = lanes.findIndex((used) => used.every((u) => u < from || u >= from + span));
        if (lane < 0) {
          lane = lanes.length;
          lanes.push([]);
        }
        for (let i = from; i < from + span; i++) lanes[lane]?.push(i);
        bars.push({ key: item.key, from, span, lane });
      }
      return bars;
    };
    const refDayEntries = (items: CalItem[], day: Date) => {
      const allDay = (it: CalItem) => it.allDay && !it.runs;
      return [
        ...items
          .filter((it) => it.kind !== "routine" && onDay(it, day))
          .map((item) => ({ key: item.key, item, at: item.start })),
        ...dayRuns(items, day).map((r) => ({
          key: r.key,
          item: r.item,
          at: r.at,
          day: r.item.runs ? { at: r.at, count: r.count } : undefined,
        })),
      ].sort((a, b) => Number(allDay(b.item)) - Number(allDay(a.item)) || a.at.getTime() - b.at.getTime());
    };

    const dayAt = (i: number) => days[i] as Date;
    const items: CalItem[] = [
      mkItem("trip", at(dayAt(2), 0), at(dayAt(6), 0), { allDay: true }),
      mkItem("conf", at(dayAt(4), 0), at(dayAt(8), 0), { allDay: true }),
      mkItem("deadline", at(dayAt(6), 0), at(dayAt(7), 0), { allDay: true }),
      mkItem("overnight", at(dayAt(10), 22), at(dayAt(11), 2)),
      mkItem("timed-a", at(dayAt(10), 9), at(dayAt(10), 10)),
      mkItem("timed-b", at(dayAt(10), 9), at(dayAt(10), 11)),
      mkItem("zero", at(dayAt(10), 0), at(dayAt(10), 0)),
      mkItem("century", new Date(2026, 0, 1), new Date(2027, 0, 1), { allDay: true }),
      mkItem("out-before", new Date(2025, 0, 1), new Date(2025, 0, 2), { allDay: true }),
      mkItem("r-single-b", at(dayAt(10), 9), at(dayAt(10), 9, 15), {
        kind: "routine",
        source: "routine",
        title: "Zeta",
      }),
      mkItem("r-single-a", at(dayAt(10), 9), at(dayAt(10), 9, 15), {
        kind: "routine",
        source: "routine",
        title: "Alpha",
      }),
      mkItem("band", at(dayAt(10), 0), at(dayAt(12), 0), {
        kind: "routine",
        source: "routine",
        allDay: true,
        runs: [at(dayAt(10), 6), at(dayAt(10), 12), at(dayAt(11), 8)],
      }),
    ];

    // Month view, business-week (with gaps), and reversed non-monotonic days.
    for (const dayList of [days, viewDays("week", focus, true), [...days.slice(0, 7)].reverse()]) {
      expect(
        layoutBars(items, dayList).map((b) => ({ key: b.item.key, from: b.from, span: b.span, lane: b.lane })),
      ).toEqual(refBars(items, dayList));
    }

    // dayEntries parity across every day of the 42-day month grid.
    for (const d of days) {
      expect(dayEntries(items, d)).toEqual(refDayEntries(items, d));
    }
    // Mutating a returned dayEntries array must not poison cached reads.
    const firstRead = dayEntries(items, dayAt(10));
    const expectedLen = firstRead.length;
    firstRead.pop();
    expect(dayEntries(items, dayAt(10))).toHaveLength(expectedLen);
  });
});

describe("markTerms, toolItemsSaved, and deleteLeavers parity", () => {
  test("markTerms matches reference across ASCII, accented text, emojis, and overlaps", () => {
    const refMark = (text: string, terms: readonly string[]) => {
      let folded = "";
      const from: number[] = [];
      for (let i = 0; i < text.length; ) {
        const ch = String.fromCodePoint(text.codePointAt(i) ?? 0);
        const f = norm(ch);
        for (let k = 0; k < f.length; k++) from.push(i);
        folded += f;
        i += ch.length;
      }
      from.push(text.length);
      const ranges: [number, number][] = [];
      for (const term of terms.map(norm).filter(Boolean)) {
        for (let at = folded.indexOf(term); at >= 0; at = folded.indexOf(term, at + term.length)) {
          ranges.push([from[at] ?? 0, from[at + term.length] ?? text.length]);
        }
      }
      ranges.sort((a, b) => a[0] - b[0]);
      const merged: [number, number][] = [];
      for (const r of ranges) {
        const last = merged.at(-1);
        if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]);
        else merged.push([...r]);
      }
      const out: { text: string; mark?: boolean }[] = [];
      let pos = 0;
      for (const [start, end] of merged) {
        if (start > pos) out.push({ text: text.slice(pos, start) });
        out.push({ text: text.slice(start, end), mark: true });
        pos = end;
      }
      if (pos < text.length || out.length === 0) out.push({ text: text.slice(pos) });
      return out;
    };

    const cases: [string, string[]][] = [
      ["Deploy the release build today", ["deploy", "release"]],
      ["Ação e reação no relatório de Produção", ["acao", "producao"]],
      ["🎉 O Convite 👨‍👩‍👧 chegou no Café", ["convite", "cafe"]],
      ["convites", ["convite", "vites"]],
      ["plain text", []],
      ["", ["abc"]],
      ["nothing matches here", ["zzz"]],
    ];
    for (const [text, terms] of cases) {
      expect(markTerms(text, terms)).toEqual(refMark(text, terms));
    }
  });

  test("toolItemsSaved matches reference with interleaved narrations and slip recovery", () => {
    const step = (i: number, over: Partial<WorkItem> = {}): WorkItem => ({
      key: `s${i}`,
      kind: "usingTool",
      tool: i % 2 === 0 ? "search" : "fetch",
      ms: 50,
      failed: false,
      count: 1,
      ...over,
    });
    const work: Work = {
      steps: [
        step(0, { failed: true, slip: true }),
        step(1, { failed: true, slip: true }),
        step(2, { failed: false }), // fixes step 0 (`search`)
        step(3, { held: true }), // does NOT fix step 1 (`fetch`)
        step(4, { failed: true, slip: true }), // no later good `search`
      ],
      narration: [
        { key: "n0a", turn: 1, text: "First note", at: 0 },
        { key: "n0b", turn: 1, text: "Second note", at: 0 },
        { key: "n2", turn: 2, text: "Mid note", at: 2 },
        { key: "n-after", turn: 3, text: "Trailing ignored", at: 5 },
      ],
      connectors: [],
      durationMs: 500,
    };
    const items = toolItemsSaved(work);
    expect(
      items.map((it) => (it.kind === "say" ? `say:${it.key}` : `${it.key}:${it.line.state}:${Boolean(it.line.slip)}`)),
    ).toEqual([
      "say:n0a",
      "say:n0b",
      "s0:stop:true",
      "s1:fail:false",
      "say:n2",
      "s2:done:false",
      "s3:stop:false",
      "s4:fail:false",
    ]);
    expect(toolItemsSaved({ steps: [], narration: work.narration, connectors: [], durationMs: null })).toEqual([]);
  });

  test("deleteLeavers preserves exact channel/people order parity with shuffled members and duplicate userIds", () => {
    const refDeleteLeavers = <P extends { userId: string; roleIds?: string[] }>(
      role: { id: string },
      channels: readonly {
        id: string;
        visibility: string;
        audienceRoleIds?: readonly string[];
        createdByUserId?: string | null;
      }[],
      membersOf: (channelId: string) => readonly string[],
      people: readonly P[],
    ) => {
      const out = new Set<P>();
      for (const c of channels) {
        const ids = c.audienceRoleIds ?? [];
        if (c.visibility !== "private" || !ids.includes(role.id)) continue;
        const kept = ids.filter((id) => id !== role.id);
        const members = new Set(membersOf(c.id));
        for (const p of people) {
          const mine = p.roleIds ?? [];
          if (
            members.has(p.userId) &&
            p.userId !== c.createdByUserId &&
            mine.includes(role.id) &&
            !kept.some((id) => mine.includes(id))
          )
            out.add(p);
        }
      }
      return [...out];
    };

    const people = Array.from({ length: 80 }, (_, i) => ({
      userId: `u${i}`,
      roleIds: i % 4 === 0 ? ["r-del"] : i % 4 === 1 ? ["r-del", "r-keep"] : ["r-other"],
    }));
    const channels = [
      { id: "pub", visibility: "public", audienceRoleIds: ["r-del"] },
      { id: "c1", visibility: "private", audienceRoleIds: ["r-del"], createdByUserId: "u0" },
      { id: "c2", visibility: "private", audienceRoleIds: ["r-del", "r-keep"], createdByUserId: "u4" },
      { id: "c3", visibility: "private", audienceRoleIds: ["r-del"] },
    ];
    // Shuffled member order differs from `people` order; output must still match reference order.
    const memberMap: Record<string, string[]> = {
      c1: ["u12", "u0", "u8", "u5", "u4"],
      c2: ["u20", "u17", "u16", "u4", "u1"],
      c3: Array.from({ length: 70 }, (_, i) => `u${69 - i}`),
    };
    const membersOf = (id: string) => memberMap[id] ?? [];
    expect(deleteLeavers({ id: "r-del" }, channels, membersOf, people)).toEqual(
      refDeleteLeavers({ id: "r-del" }, channels, membersOf, people),
    );
    // Duplicate userId defensive fallback.
    const dupPeople = [
      { userId: "dup", roleIds: ["r-del"] },
      { userId: "dup", roleIds: ["r-del", "r-keep"] },
    ];
    const dupChannel = channels[2] as (typeof channels)[number];
    expect(deleteLeavers({ id: "r-del" }, [dupChannel], () => ["dup"], dupPeople)).toEqual(
      refDeleteLeavers({ id: "r-del" }, [dupChannel], () => ["dup"], dupPeople),
    );
  });
});
