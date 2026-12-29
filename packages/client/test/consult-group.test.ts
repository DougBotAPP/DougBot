import { describe, expect, test } from "bun:test";
import { array, forAll, pick, record } from "@dougbot/ui/testing/property";
import type { TFunction } from "i18next";
import type { RunConsultation } from "../src/api/types";
import {
  asExchanges,
  buildConsultationTree,
  consultAskedKey,
  consultationIndex,
  consultBlocksNearEnd,
  consultChoiceKey,
  consultChoiceOf,
  consultChoices,
  consultGroupSummary,
  consultLineKey,
  consultLineState,
  consultNoticeFolds,
  consultOriginKey,
  consultPair,
  consultsForLine,
  consultTreeDetails,
  consultTreeSummary,
  EXCHANGE_GAP_MS,
  exchangeIds,
  firstLoadedOfRun,
  formatDurationMs,
  formatTokenCount,
  groupsByRun,
  pairItemOf,
  type RelayRow,
  relayedAnswers,
  replyConsultItems,
  subtreeConsultations,
  visibleHandoffs,
} from "../src/lib/consult-group";
import { consultTimeText } from "../src/lib/consultations";

const T0 = Date.parse("2026-10-29T10:00:00Z");
const iso = (s: number) => new Date(T0 + s * 1000).toISOString();

const q = (over: Partial<RunConsultation> = {}): RunConsultation => ({
  id: "q1",
  runId: "r1",
  agentId: "lia",
  consultedAgentId: "theo",
  consultedRunId: "r-theo",
  status: "open",
  waiting: null,
  question: "How are rates today?",
  answer: null,
  createdAt: iso(0),
  answeredAt: null,
  expiresAt: iso(900),
  ...over,
});

test("only a visible direct hand-off can take a second run out of the first reply's exchange", () => {
  const second = q({ id: "q2", runId: "r2", kind: "note", createdAt: iso(20) });
  const { exchanges, byRun, topIds } = consultationIndex([q(), second]);
  const first = { id: "m1", agentRunId: "r1" };
  for (const reason of ["not_in_channel", "audience"]) {
    const row = {
      id: "m2",
      agentRunId: "r2",
      meta: { reach: [{ reason, agentId: "theo", handle: "theo", consultationId: "q2" }] },
    };
    for (const rows of [[first], [first, row], [row, first], [first]]) {
      const shown = visibleHandoffs(rows, exchanges);
      const items = replyConsultItems(byRun.get("r1"), topIds, [], new Set(), shown);
      expect(items.map((c) => c.id)).toEqual(rows.length === 2 && reason === "not_in_channel" ? ["q1"] : ["q1", "q2"]);
    }
  }
});

describe("consultLineState", () => {
  const now = T0 + 60_000;
  test("open: working, or waiting on a person", () => {
    expect(consultLineState(q(), now)).toBe("working");
    expect(consultLineState(q({ waiting: "approval" }), now)).toBe("waiting");
    expect(consultLineState(q({ waiting: "input" }), now)).toBe("waiting");
  });
  test("open, waiting for its computer to come back: still out, not on a person", () => {
    expect(consultLineState(q({ waiting: "computer" }), now)).toBe("offline");
    expect(consultLineState(q({ waiting: "computer" }), T0 + 901_000)).toBe("expired");
  });
  test("open, parked because its AI provider is down: still out, not working and not on a person", () => {
    expect(consultLineState(q({ waiting: "outage" }), now)).toBe("offline");
    expect(consultLineKey("offline", q({ waiting: "outage" }))).toBe("chat.consultGroup.waitingProvider");
  });
  test("open past its deadline reads as expired before the worker closes it", () => {
    expect(consultLineState(q(), T0 + 901_000)).toBe("expired");
  });
  test("closed: answered (with words), failed, expired", () => {
    expect(consultLineState(q({ status: "answered", answer: "Up 6 bp" }), now)).toBe("answered");
    expect(consultLineState(q({ status: "answered", answer: "  " }), now)).toBe("failed");
    expect(consultLineState(q({ status: "failed", answer: "no reply" }), now)).toBe("failed");
    expect(consultLineState(q({ status: "expired" }), now)).toBe("expired");
  });
  test("open, its part done, on what it handed to other agents: still out, on no person", () => {
    expect(consultLineState(q({ waiting: "agents" }), now)).toBe("handedOn");
    expect(consultGroupSummary([q({ waiting: "agents" })], now)).toMatchObject({ open: true, waiting: false });
  });
});

describe("the words of a block, by what its run asked or handed off (ADR 0095)", () => {
  const note = (over: Partial<RunConsultation> = {}) => q({ kind: "note", ...over });
  test("each line by its state; only a note that couldn't finish says so its own way", () => {
    expect(consultLineKey("working", note())).toBe("chat.consultGroup.working");
    expect(consultLineKey("waiting", note({ waiting: "approval" }))).toBe("chat.consultGroup.waitingApproval");
    expect(consultLineKey("waiting", note({ waiting: "input" }))).toBe("chat.consultGroup.waitingInput");
    expect(consultLineKey("offline", note())).toBe("chat.consultGroup.waitingComputer");
    expect(consultLineKey("handedOn", note())).toBe("chat.consultGroup.waitingAgents");
    expect(consultLineKey("answered", note())).toBe("chat.consultation.answered");
    expect(consultLineKey("expired", note())).toBe("chat.consultation.expired");
    expect(consultLineKey("failed", note())).toBe("chat.consultation.failedNote");
    expect(consultLineKey("failed", q())).toBe("chat.consultation.failed");
  });
  test("what was asked or handed, and where it came from", () => {
    expect(consultAskedKey(note())).toBe("chat.consultation.wrote");
    expect(consultAskedKey(q())).toBe("chat.consultation.asked");
    expect(consultOriginKey(note(), true)).toBe("chat.consultPanel.originNote");
    expect(consultOriginKey(note(), false)).toBe("chat.consultPanel.originNoteDm");
    expect(consultOriginKey(q(), true)).toBe("chat.consultPanel.origin");
    expect(consultOriginKey(q(), false)).toBe("chat.consultPanel.originDm");
  });
});

describe("groupsByRun", () => {
  test("by the asking run, each run's oldest first", () => {
    const groups = groupsByRun([
      q({ id: "b", createdAt: iso(5) }),
      q({ id: "x", runId: "r2" }),
      q({ id: "a", createdAt: iso(1) }),
    ]);
    expect([...groups.keys()]).toEqual(["r1", "r2"]);
    expect(groups.get("r1")?.map((c) => c.id)).toEqual(["a", "b"]);
  });
});

describe("an exchange between two agents: one row, one conversation", () => {
  // Lia asks Theo, Theo hands Lia a note while answering, Lia hands Theo a note into that same run: three asking runs.
  const exchange = [
    q({ id: "ask", runId: "r1", status: "answered", answer: "ok", answeredAt: iso(187) }),
    q({
      id: "back",
      kind: "note",
      runId: "r2",
      agentId: "theo",
      consultedAgentId: "lia",
      status: "answered",
      answer: "ok",
      createdAt: iso(41),
      answeredAt: iso(97),
    }),
    q({
      id: "into",
      kind: "note",
      runId: "r3",
      status: "answered",
      answer: "ok",
      createdAt: iso(55),
      answeredAt: iso(187),
    }),
  ];

  test("its questions draw on the first asking run's reply, with the whole exchange's time and the other face", () => {
    const groups = groupsByRun(asExchanges(exchange));
    expect([...groups.keys()]).toEqual(["r1"]);
    expect(groups.get("r1")?.map((c) => c.id)).toEqual(["ask", "back", "into"]);
    const pair = consultPair(groups.get("r1") ?? [], T0 + 300_000, "lia");
    expect(pair?.faces).toEqual([{ agentId: "theo", off: false }]);
    expect(pair?.seconds).toBe(187);
  });

  test("its row opens all of it, whichever question opens it", () => {
    expect(exchangeIds(exchange, "into")).toEqual(["ask", "back", "into"]);
    expect(exchangeIds(exchange, "missing")).toEqual(["missing"]);
  });

  test("another pair, or the same pair a while after it ended, is its own row", () => {
    const later = q({ id: "later", runId: "r4", createdAt: iso(187 + EXCHANGE_GAP_MS / 1000 + 1) });
    const others = q({ id: "others", runId: "r5", agentId: "lia", consultedAgentId: "rio", createdAt: iso(60) });
    const groups = groupsByRun(asExchanges([...exchange, later, others]));
    expect([...groups.keys()].sort()).toEqual(["r1", "r4", "r5"]);
    // While one is still out, the next between the same two joins it.
    const open = q({ id: "open", runId: "r6", createdAt: iso(1000) });
    const joins = q({ id: "joins", runId: "r7", agentId: "theo", consultedAgentId: "lia", createdAt: iso(5000) });
    expect(asExchanges([open, joins]).map((c) => c.runId)).toEqual(["r6", "r6"]);
  });
});

describe("consultGroupSummary", () => {
  test("counts what came back and whether some question is still out", () => {
    const now = T0 + 60_000;
    const s = consultGroupSummary(
      [
        q({ id: "1", status: "answered", answer: "A" }),
        q({ id: "2", status: "failed" }),
        q({ id: "3", waiting: "approval" }),
        q({ id: "4" }),
      ],
      now,
    );
    expect(s).toEqual({ total: 4, closed: 2, answered: 1, open: true, waiting: true });
    expect(consultGroupSummary([q({ status: "answered", answer: "A" })], now)).toMatchObject({
      closed: 1,
      open: false,
      waiting: false,
    });
  });
  test("an agent waiting for its computer keeps the question out, but no one is waited on", () => {
    const now = T0 + 60_000;
    expect(consultGroupSummary([q({ waiting: "computer" })], now)).toEqual({
      total: 1,
      closed: 0,
      answered: 0,
      open: true,
      waiting: false,
    });
  });
});

describe("0bba7d20c0: only a loaded answer can replace its notice", () => {
  const list = [q(), q({ id: "q2", runId: "r2" })];
  const folds = (meta: Record<string, unknown> | undefined, loaded: boolean) =>
    consultNoticeFolds([...(loaded ? [{ id: "reply", agentRunId: "r1" }] : []), { id: "notice", meta }], list).get(
      "notice",
    );
  test("an answer keeps its own card when the question or its asking reply is absent", () => {
    for (const loaded of [false, true])
      for (const consultationId of ["q1", "q2", "q9", undefined]) {
        const refs = consultationId ? { consultationId } : {};
        expect(folds({ notice: { kind: "consult_reply", text: "…", refs } }, loaded)).toEqual({
          fold: loaded && consultationId === "q1" ? "hide" : "card",
        });
      }
  });
  test("other notices and plain messages never fold", () => {
    const note = { notice: { kind: "agent_note", text: "hi", refs: { consultationId: "q1" } } };
    expect(folds(note, true)).toBeUndefined();
    expect(folds(undefined, true)).toBeUndefined();
  });
  test("only the question with a visible run folds for either anchor policy", () => {
    for (const anchor of ["first", "last"] as const)
      for (const runId of ["r1", "r2", null]) {
        const map = consultNoticeFolds(
          [{ id: "ask", agentRunId: runId }, answerOf("a"), answerOf("b", "q2")],
          list,
          undefined,
          anchor,
        );
        expect(map.get("a")?.fold).toBe(runId === "r1" ? "hide" : "card");
        expect(map.get("b")?.fold).toBe(runId === "r2" ? "hide" : "card");
      }
  });
});

test("pair time counts until the answer, or until now while open", () => {
  for (const seconds of [1, 12.4, 59.9, 80]) {
    expect(
      consultPair([q({ status: "answered", answer: "done", answeredAt: iso(seconds) })], T0 + 999000)?.seconds,
    ).toBe(Math.round(seconds));
    expect(consultPair([q()], T0 + seconds * 1000)?.seconds).toBe(Math.round(seconds));
  }
});

describe("firstLoadedOfRun", () => {
  test("the run's earliest message, whatever the list's order", () => {
    const list = [
      { id: "m3", agentRunId: "r1", createdAt: iso(30) },
      { id: "m1", agentRunId: "r1", createdAt: iso(10) },
      { id: "m2", agentRunId: "r2", createdAt: iso(1) },
    ];
    expect(firstLoadedOfRun("r1", list)).toBe("m1");
    expect(firstLoadedOfRun("r9", list)).toBeNull();
  });
});

describe("Ver on the phone", () => {
  test("a distant answer targets the first reply of its run even with a later reply", () => {
    const rows = [asked("m1"), said("x"), asked("m3"), said("y"), said("z"), said("w"), answerOf("n")];
    expect(consultNoticeFolds(rows, [q()], undefined, "first").get("n")).toMatchObject({
      fold: "line",
      messageId: "m1",
    });
    expect(consultNoticeFolds(rows, [q()], undefined, "last").get("n")).toMatchObject({
      fold: "line",
      messageId: "m3",
    });
  });
  test("an unloaded asking run leaves the full card accessible", () => {
    expect(consultNoticeFolds([asked("x", "r2"), answerOf("n")], [q()], undefined, "first").get("n")).toEqual({
      fold: "card",
    });
  });
});

// Rows as the conversation draws them: the reply that asked (run r1), others' messages, the answers' notices.
const asked = (id = "ask", runId = "r1") => ({ id, agentRunId: runId });
const said = (id: string) => ({ id, agentRunId: null });
const answerOf = (id: string, consultationId = "q1") => ({
  id,
  agentRunId: null,
  meta: { notice: { kind: "consult_reply", text: "…", refs: { consultationId, runId: "r1" } } },
});

describe("consultNoticeFolds", () => {
  const list = [q({ status: "answered", answer: "Up 6 bp", answeredAt: iso(80) })];

  test("the reply that asked close above: the notice folds away", () => {
    expect(consultNoticeFolds([asked(), answerOf("n1")], list).get("n1")).toEqual({ fold: "hide" });
    // Two messages between them: still close (CONSULT_NEAR_ROWS).
    expect(consultNoticeFolds([asked(), said("a"), said("b"), answerOf("n1")], list).get("n1")).toEqual({
      fold: "hide",
    });
  });

  test("farther up: one line that leads to it", () => {
    const folds = consultNoticeFolds([asked(), said("a"), said("b"), said("c"), answerOf("n1")], list);
    expect(folds.get("n1")).toEqual({ fold: "line", consultation: list[0] as RunConsultation, messageId: "ask" });
  });

  test("the reply isn't loaded, or the question isn't in the list: the notice keeps its card", () => {
    expect(consultNoticeFolds([said("a"), answerOf("n1")], list).get("n1")).toEqual({ fold: "card" });
    expect(consultNoticeFolds([asked(), answerOf("n1", "q9")], list).get("n1")).toEqual({ fold: "card" });
    expect(consultNoticeFolds([asked(), answerOf("n1")], []).get("n1")).toEqual({ fold: "card" });
  });

  test("a live block is at the end, under everything: its answers fold", () => {
    const rows = [answerOf("n1"), said("a"), said("b"), said("c"), said("d")];
    expect(consultNoticeFolds(rows, list, new Set(["r1"])).get("n1")).toEqual({ fold: "hide" });
  });

  test("answers to several questions in a row don't push their reply away; only notices are listed", () => {
    const four = ["q1", "q2", "q3", "q4"].map((id) => q({ id, status: "answered", answer: "ok" }));
    const rows = [asked(), ...four.map((c, i) => answerOf(`n${i}`, c.id))];
    const folds = consultNoticeFolds(rows, four);
    expect([...folds.values()].map((f) => f.fold)).toEqual(["hide", "hide", "hide", "hide"]);
    expect(folds.has("ask")).toBe(false);
  });

  test("a run that posted several messages: only the one that draws the block counts (web last, phone first)", () => {
    const rows = [asked("first"), said("a"), said("b"), said("c"), said("d"), answerOf("n1")];
    // The web draws the block on the run's last message: a later one right after the notice is close.
    expect(consultNoticeFolds([...rows, asked("later")], list).get("n1")).toEqual({ fold: "hide" });
    const after = [...rows, said("e"), said("f"), said("g"), asked("later")];
    expect(consultNoticeFolds(after, list).get("n1")).toMatchObject({ fold: "line", messageId: "later" });
    // The phone draws it on the first: far up, whatever came later; "Ver" goes to that first message.
    expect(consultNoticeFolds([...rows, asked("later")], list, undefined, "first").get("n1")).toMatchObject({
      fold: "line",
      messageId: "first",
    });
  });

  test("the working line: near the end means the message that draws the block", () => {
    const rows = [asked("first"), said("a"), said("b"), said("c"), asked("later")];
    expect([...consultBlocksNearEnd(rows, list)]).toEqual(["r1"]);
    expect(consultBlocksNearEnd(rows, list, undefined, "first").size).toBe(0);
  });
});

describe("consultBlocksNearEnd", () => {
  const list = [q()];

  test("a reply that asked among the last rows, or a live block", () => {
    expect([...consultBlocksNearEnd([said("a"), asked()], list)]).toEqual(["r1"]);
    expect([...consultBlocksNearEnd([asked(), said("a"), said("b")], list)]).toEqual(["r1"]);
    expect(consultBlocksNearEnd([asked(), said("a"), said("b"), said("c")], list).size).toBe(0);
    expect([...consultBlocksNearEnd([said("a")], list, new Set(["r1"]))]).toEqual(["r1"]);
  });

  test("only runs that asked something; an answer it shows takes no row", () => {
    expect(consultBlocksNearEnd([asked("x", "r2")], list).size).toBe(0);
    expect(consultBlocksNearEnd([said("a")], list, new Set(["r2"])).size).toBe(0);
    const answered = [q({ status: "answered", answer: "ok" })];
    expect([...consultBlocksNearEnd([asked(), said("a"), said("b"), answerOf("n1")], answered)]).toEqual(["r1"]);
  });
});

describe("consultsForLine", () => {
  test("the working line leaves out the runs whose block near the end shows their questions", () => {
    const live = [
      { runId: "r1", agentId: "lia" },
      { runId: "r2", agentId: "dev" },
    ];
    expect(consultsForLine(live, new Set(["r1"]))).toEqual([{ runId: "r2", agentId: "dev" }]);
    expect(consultsForLine(live, new Set())).toBe(live);
  });
});

describe("consultChoices (the dialog of a row of several)", () => {
  const now = T0 + 60_000;
  test("one choice per asked agent, in the order asked, the one still out first: every agent the row shows", () => {
    const group = [
      q({ status: "answered", answer: "Up 6 bp.", answeredAt: iso(30) }),
      q({ id: "q2", consultedAgentId: "iris", consultedRunId: "r-iris" }),
      q({ id: "q3", status: "answered", answer: "Done.", answeredAt: iso(40) }),
      q({ id: "q4", status: "open", createdAt: iso(45) }),
    ];
    const choices = consultChoices(group, now, "lia");
    expect(choices.map((c) => [c.agentId, c.opens, c.state])).toEqual([
      ["theo", "q4", "working"],
      ["iris", "q2", "working"],
    ]);
    expect(consultPair(group, now, "lia")?.faces.map((f) => f.agentId)).toEqual(choices.map((c) => c.agentId));
  });

  test("in an exchange the other agent asked back: it is still that agent's choice, not the asker's", () => {
    const back = q({ id: "q2", agentId: "theo", consultedAgentId: "lia", createdAt: iso(10) });
    expect(consultChoices([q(), back], now, "lia").map((c) => c.agentId)).toEqual(["theo"]);
  });

  test("it opens on a question the asker asked, even while the other agent's question back is still out", () => {
    const asked = q({ status: "answered", answer: "Up 6 bp.", answeredAt: iso(30) });
    const back = q({ id: "q2", agentId: "theo", consultedAgentId: "lia", createdAt: iso(10) });
    const group = [back, asked];
    const choices = consultChoices(group, now, "lia");
    expect(choices.map((c) => [c.agentId, c.opens])).toEqual([["theo", "q1"]]);
    // The row may open on the question back: it is still that agent's choice.
    expect(consultChoiceOf(choices, group, "q2")?.agentId).toBe("theo");
    expect(consultChoiceOf(choices, group, "nope")).toBeUndefined();
  });

  test("each says where it stands in a word: answered, at work, waiting, unanswered", () => {
    expect(consultChoiceKey("answered", q())).toBe("chat.consultPair.answered");
    expect(consultChoiceKey("working", q())).toBe("chat.consultPair.working");
    expect(consultChoiceKey("waiting", q({ waiting: "approval" }))).toBe("chat.consultPair.waitingApproval");
    expect(consultChoiceKey("expired", q())).toBe("chat.consultPair.noAnswer");
    expect(consultChoiceKey("failed", q({ kind: "note" }))).toBe("chat.consultPair.notFinished");
  });
});

describe("consultPair (the row before the reply)", () => {
  const now = T0 + 42_000;
  test("one question answered: the two agents and how long it took, no word", () => {
    const pair = consultPair([q({ status: "answered", answer: "Up 6 bp", answeredAt: iso(120) })], now);
    expect(pair).toEqual({
      faces: [{ agentId: "theo", off: false }],
      opens: "q1",
      word: null,
      tone: null,
      seconds: 120,
    });
  });
  test("still out: a short word by where it is and the clock since it went out", () => {
    expect(consultPair([q()], now)).toMatchObject({
      word: { key: "chat.consultPair.asking" },
      tone: "live",
      seconds: 42,
    });
    expect(consultPair([q({ kind: "note" })], now)?.word?.key).toBe("chat.consultPair.working");
    expect(consultPair([q({ waiting: "approval" })], now)?.word?.key).toBe("chat.consultPair.waitingApproval");
    expect(consultPair([q({ waiting: "input" })], now)?.word?.key).toBe("chat.consultPair.waitingInput");
    expect(consultPair([q({ waiting: "computer" })], now)?.word?.key).toBe("chat.consultPair.waitingComputer");
    expect(consultPair([q({ waiting: "outage" })], now)?.word?.key).toBe("chat.consultPair.waitingProvider");
    expect(consultPair([q({ waiting: "agents" })], now)?.word?.key).toBe("chat.consultPair.handedOn");
  });
  test("unanswered: 'não respondeu' (a note: 'não terminou'), its face dimmed, no time", () => {
    expect(consultPair([q({ status: "expired" })], now)).toEqual({
      faces: [{ agentId: "theo", off: true }],
      opens: "q1",
      word: { key: "chat.consultPair.noAnswer" },
      tone: "bad",
      seconds: null,
    });
    expect(consultPair([q({ kind: "note", status: "failed" })], now)?.word?.key).toBe("chat.consultPair.notFinished");
  });
  test("several fold into one row: each agent once, the count while out, the whole span once in", () => {
    const three = [
      q({ id: "a", consultedAgentId: "atlas", status: "answered", answer: "A", answeredAt: iso(30) }),
      q({ id: "b", consultedAgentId: "iris", createdAt: iso(5) }),
      q({ id: "c", consultedAgentId: "rio", createdAt: iso(10) }),
    ];
    expect(consultPair(three, now)).toMatchObject({
      faces: [
        { agentId: "atlas", off: false },
        { agentId: "iris", off: false },
        { agentId: "rio", off: false },
      ],
      // The first still out opens.
      opens: "b",
      word: { key: "chat.consultGroup.progress", values: { done: 1, total: 3 } },
      tone: "live",
      seconds: 42,
    });
    const done = [
      q({ id: "a", consultedAgentId: "atlas", status: "answered", answer: "A", answeredAt: iso(30) }),
      q({ id: "b", consultedAgentId: "iris", status: "answered", answer: "B", answeredAt: iso(240) }),
    ];
    expect(consultPair(done, now)).toMatchObject({ opens: "a", word: null, tone: null, seconds: 240 });
    const some = [done[0], q({ id: "b", consultedAgentId: "iris", status: "failed" })] as RunConsultation[];
    expect(consultPair(some, now)).toMatchObject({
      faces: [
        { agentId: "atlas", off: false },
        { agentId: "iris", off: true },
      ],
      word: { key: "chat.consultPair.someAnswered", values: { done: 1, total: 2 } },
      tone: "bad",
      seconds: null,
    });
  });
  test("a reply's `meta.consulted` entry: closed, no times", () => {
    const item = pairItemOf({ agentId: "theo", consultationId: "k1", status: "answered", question: "?", answer: "!" });
    expect(consultPair([item], now)).toEqual({
      faces: [{ agentId: "theo", off: false }],
      opens: "k1",
      word: null,
      tone: null,
      seconds: null,
    });
    expect(consultPair([], now)).toBeNull();
  });
});

test("a row's time: its clock while it's out, how long it took once it's back, in hours past the first", () => {
  const t = ((key: string, values: { time: string }) => `${key} ${values.time}`) as unknown as TFunction;
  expect(consultTimeText(t, "en", true, 42)).toBe("42 s");
  expect(consultTimeText(t, "en", false, 1446 * 60)).toBe("chat.consultPair.took 24 h");
});

describe("a consulted agent's words its asker passes on (relayedAnswers)", () => {
  const asked = q({
    id: "q1",
    runId: "theo-run",
    agentId: "theo",
    consultedAgentId: "atlas",
    consultedRunId: "atlas-run",
  });
  const row = (id: string, authorId: string, agentRunId: string | null, meta?: Record<string, unknown>): RelayRow => ({
    id,
    body: `message ${id}`,
    author: { type: agentRunId === null && authorId === "ana" ? "person" : "agent", id: authorId },
    agentRunId,
    ...(meta ? { meta } : {}),
  });
  const relayOf = (rows: RelayRow[], list = [asked]) => {
    const { relays, relayed, standIns } = relayedAnswers(rows, list);
    return {
      relayed: [...relayed],
      relays: [...relays].map(([id, r]) => [id, r.message.id, r.consultation.id]),
      standIns: [...standIns].map(([id, c]) => [id, c.id]),
    };
  };

  test("the asker's next message quotes them, and they take no row", () => {
    expect(relayOf([row("p", "ana", null), row("a", "atlas", "atlas-run"), row("t", "theo", "theo-run-2")])).toEqual({
      relayed: ["a"],
      relays: [["t", "a", "q1"]],
      standIns: [],
    });
  });

  test("until the asker writes, or with it farther than a few rows, the question's pair row stands in for them", () => {
    expect(relayOf([row("p", "ana", null), row("a", "atlas", "atlas-run")])).toEqual({
      relayed: ["a"],
      relays: [],
      standIns: [["a", "q1"]],
    });
    const far = [
      row("a", "atlas", "atlas-run"),
      row("p1", "ana", null),
      row("p2", "ana", null),
      row("p3", "ana", null),
    ];
    expect(relayOf([...far, row("t", "theo", "theo-run")])).toEqual({
      relayed: ["a"],
      relays: [],
      standIns: [["a", "q1"]],
    });
  });

  test("one pair row per question: its later words draw nothing", () => {
    const rows = [row("a1", "atlas", "atlas-run"), row("p", "ana", null), row("a2", "atlas", "atlas-run")];
    expect(relayOf(rows)).toEqual({ relayed: ["a1", "a2"], relays: [], standIns: [["a1", "q1"]] });
  });

  test("what the consulted run posts for the person stays: a request, a file, or DougBot cards", () => {
    const kept = [
      row("q", "atlas", "atlas-run", { question: { id: "aq" } }),
      row("ap", "atlas", "atlas-run", { approvalId: "ap1" }),
      row("f", "atlas", "atlas-run", { artifacts: [{ id: "f1" }] }),
      row("pp", "atlas", "atlas-run", { proactiveProposals: [{ id: "p1" }] }),
      row("rr", "atlas", "atlas-run", { routineReport: { checked: ["ok"] } }),
      row("ss", "atlas", "atlas-run", { skillSuggestion: { slug: "s" } }),
      row("mr", "atlas", "atlas-run", { memoryReview: { id: "m" } }),
      row("bh", "atlas", "atlas-run", { browserHandoff: { id: "b" } }),
      row("dw", "atlas", "atlas-run", { deviceWait: { id: "d" } }),
      row("t", "theo", "theo-run"),
    ];
    expect(relayOf(kept)).toEqual({ relayed: [], relays: [], standIns: [] });
  });

  test("two plain messages before the asker answers quote the last one and fold both", () => {
    expect(relayOf([row("a1", "atlas", "atlas-run"), row("a2", "atlas", "atlas-run"), row("t", "theo", "r")])).toEqual({
      relayed: ["a1", "a2"],
      relays: [["t", "a2", "q1"]],
      standIns: [],
    });
  });
});

describe("buildConsultationTree (nested & parallel delegations, timing and tokens)", () => {
  test("builds nested and parallel branches, aggregates tokens and open state, and filters subtrees", () => {
    const aToB = q({
      id: "c1",
      runId: "r-root",
      agentId: "ada",
      consultedAgentId: "atlas",
      consultedRunId: "r-atlas",
      status: "answered",
      answer: "Atlas done",
      durationMs: 12_400,
      usage: { tokens: 1200, inputTokens: 800, outputTokens: 400, calls: 2, costUsd: 0.01 },
      createdAt: iso(0),
      answeredAt: iso(12),
    });
    const bToC = q({
      id: "c2",
      runId: "r-atlas",
      parentConsultationId: "c1",
      depth: 1,
      agentId: "atlas",
      consultedAgentId: "iris",
      consultedRunId: "r-iris",
      status: "answered",
      answer: "Iris metrics",
      durationMs: 4_200,
      usage: { tokens: 650, inputTokens: 450, outputTokens: 200, calls: 1, costUsd: 0.004 },
      createdAt: iso(2),
      answeredAt: iso(6),
    });
    const aToD = q({
      id: "c3",
      runId: "r-root",
      agentId: "ada",
      consultedAgentId: "nova",
      consultedRunId: "r-nova",
      status: "open",
      answer: null,
      createdAt: iso(1),
    });
    const tree = buildConsultationTree([bToC, aToD, aToB]);
    expect(tree).toHaveLength(2);
    expect(tree[0]?.item.id).toBe("c1");
    expect(tree[0]?.children.map((n) => n.item.id)).toEqual(["c2"]);
    expect(tree[0]?.totalCount).toBe(2);
    expect(tree[0]?.totalTokens).toBe(1850);
    expect(tree[0]?.anyOpen).toBe(false);
    expect(tree[1]?.item.id).toBe("c3");
    expect(tree[1]?.anyOpen).toBe(true);
    // `asExchanges` keeps nested hops out of top-level rows while `subtreeConsultations` recovers them.
    expect(asExchanges([aToB, bToC, aToD]).map((x) => x.id)).toEqual(["c1", "c3"]);
    expect(subtreeConsultations([aToB], [aToB, bToC, aToD]).map((x) => x.id)).toEqual(["c1", "c2"]);
    expect(formatTokenCount(850)).toBe("850");
    expect(formatTokenCount(4200)).toBe("4.2k");
    expect(formatTokenCount(1_500_000)).toBe("1.5M");
    expect(formatDurationMs(420)).toBe("420 ms");
    expect(formatDurationMs(12_400)).toBe("12 s");
    expect(formatDurationMs(135_000)).toBe("2 min 15 s");
  });
});

test("exchange boundaries include exactly five minutes and keep agent pairs distinct", () => {
  const end = "2026-01-01T10:00:00.123400Z";
  const first = q({
    id: "first",
    agentId: "a b",
    consultedAgentId: "c",
    status: "answered",
    createdAt: end,
    answeredAt: end,
  });
  const unrelated = q({ id: "other", agentId: "a", consultedAgentId: "b c", createdAt: end });
  for (const delta of [-1, 0, 1]) {
    const next = q({
      id: "next",
      agentId: "c",
      consultedAgentId: "a b",
      createdAt: `2026-01-01T10:05:00.123${400 + delta}Z`,
    });
    expect(exchangeIds([first, next], "next")).toEqual(delta > 0 ? ["next"] : ["first", "next"]);
    expect(exchangeIds([first, unrelated, next], "other")).toEqual(["other"]);
  }
});

test("rechecking live questions never rereads unchanged messages for either layout", () => {
  let reads = 0;
  const rows = Array.from({ length: 500 }, (_, i) => ({
    id: String(i),
    agentRunId: i === 56 ? "r1" : "different",
    get meta() {
      reads++;
      return i === 499 ? answerOf("a").meta : undefined;
    },
  }));
  const list = [q()];
  const live = new Set<string>();
  for (const anchor of ["first", "last"] as const) {
    for (const run of ["r1", "other", "r1"]) {
      live.clear();
      live.add(run);
      expect(consultNoticeFolds(rows, list, live, anchor).get("499")?.fold).toBe(run === "r1" ? "hide" : "line");
      expect(consultBlocksNearEnd(rows, list, undefined, anchor).size).toBe(0);
    }
  }
  expect(reads).toBeLessThanOrEqual(rows.length);
  expect(consultNoticeFolds(rows, [q({ runId: "missing" })]).get("499")?.fold).toBe("card");
});

test("first and last consultation anchors match visible distances as live runs come and go", () => {
  const gen = record({ run: pick([null, "r1", "r2", "other"]), notice: pick([null, null, "q1", "q2", "unknown"]) });
  const list = [q(), q({ id: "q2", runId: "r2" })];
  forAll(
    array(gen, { max: 35 }),
    (data) => {
      const rows = data.map(({ run, notice }, i) => ({
        ...(notice ? answerOf(String(i), notice) : said(String(i))),
        agentRunId: run,
      }));
      for (const anchor of ["first", "last"] as const)
        for (const live of [new Set<string>(), new Set(["r1"]), new Set(["other", "r2"])]) {
          const questions = data.map(({ notice }) =>
            list.find((c) => c.id === notice && (live.has(c.runId) || data.some((r) => r.run === c.runId))),
          );
          const shown = data.filter((_, i) => !questions[i]);
          const place = (run: string) =>
            anchor === "last" ? shown.findLastIndex((r) => r.run === run) : shown.findIndex((r) => r.run === run);
          const expected = new Map();
          for (const [i, row] of data.entries()) {
            if (!row.notice) continue;
            const c = questions[i];
            const pos = c ? place(c.runId) : -1;
            const at = data.slice(0, i).filter((_, j) => !questions[j]).length;
            const between = pos < at ? at - pos - 1 : pos - at;
            if (c && live.has(c.runId)) expected.set(String(i), { fold: "hide" });
            else if (!c || pos < 0) expected.set(String(i), { fold: "card" });
            else if (between < 3) expected.set(String(i), { fold: "hide" });
            else
              expected.set(String(i), {
                fold: "line",
                consultation: c,
                messageId: String(data.indexOf(shown[pos] as (typeof data)[number])),
              });
          }
          expect(consultNoticeFolds(rows, list, live, anchor)).toEqual(expected);
          const near = list.filter(
            (c) => live.has(c.runId) || (place(c.runId) >= 0 && place(c.runId) >= shown.length - 3),
          );
          expect(consultBlocksNearEnd(rows, list, live, anchor)).toEqual(new Set(near.map((c) => c.runId)));
        }
    },
    { runs: 360 },
  );
});

test("every branch uses the same status, duration and total on both clients", () => {
  const gen = record({
    status: pick(["open", "answered", "failed", "expired"] as const),
    answer: pick(["answer", "  ", null]),
    waiting: pick(["approval", "computer", "agents", "queued", null] as const),
    durationMs: pick([undefined, 0, 500]),
    answeredAt: pick([null, iso(-1), iso(3)]),
  });
  forAll(array(gen), (data) => {
    const list = data.map((x, i) => q({ ...x, id: String(i), parentConsultationId: i % 2 ? String(i - 1) : null }));
    const summary = consultTreeSummary(list);
    expect(summary.totalCount).toBe(list.length);
    expect(summary.anyOpen).toBe(list.some((c) => c.status === "open"));
    for (const now of [T0 + 5000, T0 + 1_000_000]) {
      const pair = consultPair(list, now);
      const group = consultGroupSummary(list, now);
      const active = list.filter((c) => c.status === "open" && Date.parse(c.expiresAt) >= now);
      expect(pair?.opens).toBe((active[0] ?? list[0])?.id);
      expect(group.closed).toBe(list.length - active.length);
      for (const item of list) {
        const d = consultTreeDetails(item, now);
        const ended = item.status === "open" ? now : item.answeredAt ? Date.parse(item.answeredAt) : null;
        expect(d.durationMs).toBe(item.durationMs ?? (ended === null ? null : Math.max(0, ended - T0)));
        expect(d.tone).toBe(
          active.includes(item)
            ? item.waiting
              ? "wait"
              : "live"
            : item.status === "answered" && item.answer?.trim()
              ? "done"
              : "bad",
        );
      }
    }
  });
});
