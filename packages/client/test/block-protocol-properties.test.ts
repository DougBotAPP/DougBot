import { expect, test } from "bun:test";
import { ApiError } from "../src/api/http";
import { createHttpApi } from "../src/api/http-client";
import { blockEvent, pollAnswered, pollTally } from "../src/lib/blocks";
import {
  answeredFirst,
  choiceLetter,
  choiceOfKey,
  choiceSummary,
  emptyDraft,
  moveStep,
  pickChoice,
} from "../src/lib/choices";
import { MAX_MESSAGE_LENGTH } from "../src/lib/message-length";

test("4c6473095e: every reply and vote reaches the HTTP request as JSON, including clearing votes", async () => {
  const sent: unknown[] = [];
  const api = createHttpApi({
    fetch: async (url, init) => {
      sent.push([url, init?.method, JSON.parse(String(init?.body))]);
      return Response.json({});
    },
  });
  for (const id of ["one", "a/b", "a?b#c", "ç"]) {
    const base = "/api/app/organizations/org";
    const text = `reply "\n🌐${id}`;
    const clientId = crypto.randomUUID();
    await api.artifacts.reply("org", id, text, clientId);
    expect(sent.pop()).toEqual([`${base}/artifacts/${encodeURIComponent(id)}/reply`, "POST", { text, clientId }]);
    for (const options of [[], [0], [1, 0], [2, 4, 0]]) {
      await api.artifacts.vote("org", id, options);
      expect(sent.pop()).toEqual([`${base}/polls/${encodeURIComponent(id)}/vote`, "PUT", { options }]);
    }
  }
});

const draw = { dougbot: 1, type: "draw", used: true, name: "pick" };
test("draws reject malformed options before coercion, for object and JSON messages", () => {
  for (const used of [false, true])
    for (const bad of [{ toString: 0 }, [{ toString: null }], {}, null, []]) {
      const raw = { ...draw, used, options: [bad, "ok"] };
      for (const message of [raw, JSON.stringify(raw)]) expect(blockEvent(message)).toBeNull();
    }
});

test("truncating a block draft, error or draw preserves whole Unicode scalars at every limit", () => {
  for (const suffix of ["🍩", "𠮷"])
    for (const offset of [-2, -1, 0, 1]) {
      const value = (n: number) => "a".repeat(n + offset) + suffix;
      const expected = (n: number) => (offset === -2 ? value(n) : "a".repeat(Math.min(n, n + offset)));
      const draft = { dougbot: 1, type: "draft", label: value(40), text: value(2000), hint: value(200) };
      expect(blockEvent(draft)).toMatchObject({ label: expected(40), text: expected(2000), hint: expected(200) });
      expect(blockEvent({ dougbot: 1, type: "error", message: value(200) })).toMatchObject({ message: expected(200) });
      expect(blockEvent({ ...draw, options: [value(200), 0] })).toMatchObject({ options: [expected(200), "0"] });
    }
});

test("multi-select vote counts and shares agree with a per-option reference over every 3 by 3 ballot", () => {
  const labels = ["a", "b", "c"];
  const marks = labels.flatMap((userId) => labels.map((_, option) => ({ userId, option })));
  for (let mask = 0; mask < 2 ** marks.length; mask++) {
    const votes = marks.filter((_, i) => (mask >> i) & 1);
    const poll = { id: "p", closedAt: null, closesAt: "2030-01-01", people: 3, votes };
    expect(pollAnswered(poll)).toBe(labels.filter((id) => votes.some((v) => v.userId === id)).length);
    expect(pollTally(labels, poll)).toEqual(
      labels.map((label, option) => {
        const voters = votes.filter((v) => v.option === option).map((v) => v.userId);
        return { label, option, voters, share: voters.length / 3 };
      }),
    );
  }
});

test("bfc6353d0b: only a competing answer is recoverable and keys follow the current question", () => {
  for (const code of ["choices.answered", "choices.invalid", "conflict", "internal"]) {
    expect(answeredFirst(new ApiError(409, code, "x"))).toBe(code === "choices.answered");
    expect(answeredFirst({ status: 409, code })).toBe(false);
  }
  for (let n = 2; n <= 6; n++) {
    const options = Array.from({ length: n }, (_, i) => ({ label: choiceLetter(i) }));
    const questions = [
      { question: "first", options },
      { question: "next", options },
    ];
    const draft = pickChoice(emptyDraft(questions), 0).draft;
    expect(moveStep(moveStep(draft, -1), 1)).toEqual(draft);
    for (let i = 0; i < 26; i++)
      for (const key of [choiceLetter(i), choiceLetter(i).toLowerCase()]) {
        expect(choiceOfKey(key, n + 1)).toBe(i <= n ? i : null);
      }
    for (const key of ["ArrowLeft", "Enter", "0", "ﬀ", "ﬁ", "ﬃ"]) expect(choiceOfKey(key, n + 1)).toBeNull();
  }
});

test("3cea979c62: written choices survive editing, submission and summary through the message limit", async () => {
  let payload: unknown;
  const api = createHttpApi({
    fetch: async (_url, init) => {
      payload = JSON.parse(String(init?.body));
      return Response.json({});
    },
  });
  const question = { question: "When?", options: [{ label: "Today" }, { label: "Tomorrow" }] };
  const questions = [question, question];
  for (const length of [999, 1000, 1001, MAX_MESSAGE_LENGTH - 1, MAX_MESSAGE_LENGTH]) {
    const written = `${"a".repeat(length - 2)}🌐`;
    const first = pickChoice(emptyDraft(questions), 0);
    const edited = pickChoice(moveStep(first.draft, -1), 2, written);
    const { send } = pickChoice(edited.draft, 1);
    if (!send) throw Error("missing submission");
    const clientId = crypto.randomUUID();
    await api.artifacts.answerChoices("org", "id", send.picks, clientId, send.others);
    expect(payload).toEqual({ clientId, picks: [2, 1], others: [written, null] });
    expect(choiceSummary(questions, send.picks, send.others).map((r) => r.label)).toEqual([written, "Tomorrow"]);
  }
});
