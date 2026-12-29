import { afterEach, expect, test } from "bun:test";
import { createMemoryPubSub } from "@dougbot/adapters";
import { array, forAll, pick, product } from "@dougbot/ui/testing/property";
import { drainOutbox, listMessages, openDm, postPersonMessage } from "../src";
import { continuedTranscript, createTurnText, type Transcript } from "../src/executor";
import {
  endsWithSentinel,
  interruptedReply,
  isSentinelOnly,
  policyWithPass,
  replyPolicyFor,
  stripSentinel,
  visibleText,
} from "../src/reply-policy";
import { type Fixture, setupEach } from "./fixtures";

test("efeb4fc6df 141ce2e027 1ee025231e 00406affb5 fc5c8f8081: which notices require a reply", () => {
  const cases: [Record<string, unknown>, boolean][] = [
    [{}, false],
    [{ notice: { kind: "meeting_request" } }, false],
    [{ notice: { kind: "portal_watch", refs: { personId: "owner" } } }, true],
    [{ notice: { kind: "portal_watch", refs: { personId: "owner", issueId: "task" } } }, false],
  ];
  for (const kind of [
    "agent_note",
    "wait_result",
    "talker_reply",
    "follow_up",
    "github_event",
    "work_follow_up",
    "agent_interrupted",
  ])
    cases.push([{ notice: { kind } }, true]);
  for (const report of [undefined, "news", "always"]) {
    cases.push(
      [{ notice: { kind: "routine_handoff", refs: { report } } }, report !== "always"],
      [{ machineTask: { routine: { report } } }, report !== "always"],
    );
  }
  for (const [meta, optional] of cases) {
    for (let mask = 0; mask < 16; mask++) {
      const background = !!(mask & 1),
        answerOwed = !!(mask & 2),
        catchUp = !!(mask & 4),
        moot = !!(mask & 8);
      const policy = replyPolicyFor(
        { agentId: "agent", trigger: "mention", hop: 1, background },
        { authorType: "agent", authorAgentId: "agent", meta },
        { answerOwed, catchUp, moot },
      );
      expect(policy).toEqual({ background, mayPass: !background && !answerOwed && (optional || catchUp || moot) });
    }
  }
});

test("sentinel wrapping distinguishes an answer, a quiet note and silence", () => {
  const edges = ["", " ", "**", "[]", "##", "''", "\t", "``", "__", "  |"];
  for (const [left, right, word] of product(edges, edges, ["NO_REPLY", "NO-REPLY", "noRePLy", "NO REPLY"])) {
    const line = left + word + right;
    const note = "Job finished.";
    expect(stripSentinel(line)).toBe("");
    expect(isSentinelOnly(line)).toBe(true);
    expect(endsWithSentinel(`${note}\n${line}`)).toBe(true);
    expect(stripSentinel(`${note}\n${line}`)).toBe(note);
    expect(endsWithSentinel(`${line}\n${note}`)).toBe(false);
    expect(stripSentinel(`${line}\n${note}`)).toBe(note);
  }
  for (const n of [1, 200, 4000]) {
    const sep = "*".repeat(n);
    const text = `Header\n${sep}\nNO_REPLY`;
    expect(stripSentinel(text)).toBe(`Header\n${sep}`);
    expect(endsWithSentinel(text)).toBe(true);
  }
});

test("repeated silence markers cannot uncover another marker or eat the answer", () => {
  for (const [count, wrap, gap] of product([2, 3, 5, 80], ["", "**", "`"], [" ", "\t", ""])) {
    const run = Array(count).fill(`${wrap}NO_REPLY${wrap}`).join(gap);
    expect(isSentinelOnly(run)).toBe(true);
    for (const answer of ["Done.", "SEND_NO_REPLY", "NO_REPLY_列"]) {
      for (const text of [`${run} ${answer}`, `${answer} ${run}`, `${run} ${answer} ${run}`]) {
        const cleaned = stripSentinel(text);
        expect(cleaned).toBe(answer);
        expect(stripSentinel(cleaned)).toBe(cleaned);
        expect(visibleText(text, false).trim()).toBe(answer);
      }
    }
  }
});

test("identifiers ending in the silence word remain visible and cannot silence a reply", () => {
  for (const [prefix, divider, suffix] of product(
    ["SEND", "send", "A2", "ação", "列", "e\u0301", "𐐀"],
    ["_", "__"],
    ["", "!", "  "],
  )) {
    const input = `Use ${prefix}${divider}NO_REPLY${suffix}`;
    expect(stripSentinel(input)).toBe(input.trim());
    expect(endsWithSentinel(input)).toBe(false);
    expect(visibleText(input, false)).toBe(input);
    const leading = `NO_REPLY${divider}${prefix}${suffix}`;
    expect(stripSentinel(leading)).toBe(leading.trim());
    expect(endsWithSentinel(leading)).toBe(false);
  }
});

test("the end of a draft never discloses a silence marker before trailing whitespace", () => {
  for (const [prefix, mark, spaces] of product(["Done. ", "Done.", "✅ "], ["", "**", "`"], [" ", "\t", "  \r"])) {
    for (let n = 1; n <= 8; n++) {
      const suffix = "NO_REPLY".slice(0, n);
      expect(visibleText(prefix + mark + suffix + mark + spaces, false)).toBe(prefix);
    }
  }
});

test("cfab1cb463: a routine's author and the outstanding question determine who may pass", () => {
  const bits = [true, false];
  for (const [authorType, routine, direct, answerOwed, followUp, quoted] of product(
    ["person", "agent"] as const,
    bits,
    bits,
    bits,
    bits,
    bits,
  )) {
    const meta = {
      ...(routine ? { routine: { id: "routine" } } : {}),
      replyTo: { author: { type: "agent", id: quoted ? "dev" : "other" } },
    };
    const policy = replyPolicyFor(
      { agentId: "dev", trigger: direct ? "mention" : "router", background: false, hop: 1 },
      { authorType, meta },
      { answerOwed, followUp },
    );
    expect(policy.mayPass).toBe(!(direct || quoted || answerOwed || followUp || (routine && authorType === "person")));
  }
});

test("5b78c93183: continuing preserves the pass tool and answers every unfinished call just once", () => {
  for (const [passListed, answerOwed, count] of product([true, false], [true, false], [0, 1, 3, 10])) {
    const calls = Array.from({ length: count }, (_, i) => ({
      type: "tool_use" as const,
      id: `call-${i}`,
      name: "read",
      input: {},
    }));
    const saved: Transcript = {
      messages: [{ role: "assistant", content: [{ type: "text", text: "Next." }, ...calls] }],
      system: [],
      toolGroups: ["drive"],
      passListed,
      answerOwed,
      postedCount: 1,
      postedUpTo: 1,
    };
    const copy = structuredClone(saved);
    const next = continuedTranscript(saved, "Continue.");
    expect(Boolean(next.passListed)).toBe(passListed);
    expect(next.toolGroups).toEqual(saved.toolGroups);
    expect(next.messages[0]).toEqual(saved.messages[0]);
    expect(next.messages[1]).toMatchObject({
      role: "user",
      content: [
        ...calls.map(({ id }) => ({ type: "tool_result", toolUseId: id, isError: true })),
        { type: "text", text: "Continue." },
      ],
    });
    expect(next.postedUpTo).toBe(2);
    expect(saved).toEqual(copy);
  }
});

test("8c8576d9a5: stopping keeps working text for continuation and sends only answer stretches to the current channel", async () => {
  for (const [n, moved] of product([0, 1, 279, 280, 281, 3000], [false, true])) {
    const events: string[] = [];
    const pubsub = createMemoryPubSub();
    pubsub.publish = async (_, event) => {
      if (event.type === "agent.typing") events.push(String(event.channelId));
    };
    const where = { runId: "test-run", agentId: "dev", channelId: "start", threadId: null };
    const output = createTurnText(pubsub, { id: where.runId, turns: 0 }, where, {});
    if (moved) where.channelId = "end";
    const words = "x".repeat(n);
    output.push(` ${words} `);
    output.toolEnded();
    output.push("Final");
    await output.flush();
    expect(events).toEqual([where.channelId]);
    expect(output.text()).toBe([words, "Final"].filter(Boolean).join("\n\n"));
    expect(output.answer()).toBe(`${n >= 280 ? ` ${words} ` : ""}Final`);
  }
});

test("5b78c93183: listing a tool survives losing permission to pass, while a moot request adds no tool", () => {
  const bits = [false, true];
  for (const [direct, background, answerOwed, catchUp, moot, passListed] of product(
    bits,
    bits,
    bits,
    bits,
    bits,
    bits,
  )) {
    const run = { agentId: "dev", background, trigger: direct ? ("mention" as const) : ("router" as const), hop: 1 };
    const trigger = { authorType: "person" as const, meta: {} };
    const allowed = !background && !answerOwed;
    const state = policyWithPass(run, trigger, { answerOwed, catchUp, moot, passListed });
    expect(state).toEqual({
      background,
      mayPass: allowed && (!direct || catchUp || moot),
      listsPass: passListed || (allowed && (!direct || catchUp)),
    });
  }
});

test("72bb558da6 f287ba0994: a held reply outranks an absent or unfinished rewrite on restart", () => {
  for (const [heldWording, text, postedUpTo] of product(
    ["", "Ready.", "Done.\nNO_REPLY"],
    ["", "Rewriting.", "NO_REPLY"],
    [0, 1, 2],
  )) {
    const saved = {
      heldWording,
      postedUpTo,
      messages: [
        { role: "assistant" as const, content: "First." },
        { role: "assistant" as const, content: text },
      ],
    };
    const fresh = ["First.", text].slice(postedUpTo).filter((v) => v && v !== "NO_REPLY");
    const held = heldWording.split("\n")[0];
    expect(interruptedReply(saved)).toBe(held || fresh.join("\n\n"));
    expect(interruptedReply(saved, "New.")).toBe([held, ...fresh, "New."].filter(Boolean).join("\n\n"));
  }
});

test("tool boundaries and message reads preserve every absolute offset and every section", () => {
  const op = pick(["tool", "read", " ", "\n", "👍", "", "word", "x".repeat(280)]);
  forAll(array(op, { min: 1, max: 40 }), (ops) => {
    const where = { runId: "quiet", agentId: "dev", channelId: "c", threadId: null };
    const turn = createTurnText(createMemoryPubSub(), { id: where.runId, turns: 0 }, where, { quiet: true });
    const parts = [""];
    for (const action of ops) {
      const current = parts.at(-1) ?? "";
      if (action === "tool") {
        turn.toolEnded();
        parts.push("");
      } else if (action === "read") {
        turn.messageRead();
        if (current.trim() && !current.endsWith("\n\n")) parts[parts.length - 1] += "\n\n";
      } else {
        turn.push(action);
        parts[parts.length - 1] += action;
      }
      const chunks = parts.map((v) => v.trim()).filter(Boolean);
      const text = parts.at(-1) ?? "";
      const to = parts.join("").length;
      expect(turn.stretch()).toEqual({ text, from: to - text.length, to });
      expect(turn.text()).toBe(chunks.join("\n\n"));
      expect(turn.lastText()).toBe(chunks.at(-1) ?? "");
      expect(turn.hasText()).toBe(chunks.length > 0);
      expect(turn.answer()).toBe(
        parts
          .slice(0, -1)
          .filter((v) => v.trim().length >= 280)
          .join("") + text,
      );
    }
  });
});

const setup = setupEach(afterEach);
for (const narration of ["Looking.", "Checking.".repeat(40), "NO_REPLY", ""]) {
  test(`5c48755fb2: a tool step with ${narration.length} units of narration never replaces the final answer`, async () => {
    const f = await setup({
      toolSources: [
        {
          name: "test",
          tools: async () => [
            {
              name: "lookup",
              description: "Read the result",
              scope: "",
              inputSchema: { type: "object", properties: {}, additionalProperties: false },
              async execute() {
                return { content: "42" };
              },
            },
          ],
        },
      ],
      reply: (_, call) =>
        call === 1
          ? { chunks: [narration], toolUses: [{ name: "lookup", input: {} }] }
          : { chunks: ["The result is 42."] },
    });
    const dm = await openDm(f.db, f.owner.id, f.org.id, { agentId: f.agent.id });
    await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, dm.id, { body: "Look it up." });
    await drainOutbox(f.db, f.handlers);
    const replies = (await listMessages(f.db, f.owner.id, f.org.id, dm.id)).filter(
      (m) => m.author.type === "agent" && !m.meta.sayNow,
    );
    expect(replies.map((m) => m.body)).toEqual(["The result is 42."]);
    expect(f.provider.calls).toHaveLength(2);
    expect(JSON.stringify(f.provider.calls[1]?.request.messages)).toContain("42");
  });
}

// 14818d19f1. An overtaken answer of exactly 200 UTF-16 units still fits the rewrite limit.
for (const [size, prefix] of product([199, 200, 201, 280], ["Result", "🚀"])) {
  test(`a new question while writing a ${size}-unit reply beginning with ${prefix} preserves substantial answers`, async () => {
    let dm = "";
    let f: Fixture;
    const postIn = (channelId: string, body: string) =>
      postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, channelId, { body });
    const draft = `${prefix} ${"x".repeat(size - prefix.length - 2)}.`;
    const final = "Second answer.";
    f = await setup({
      reply: (_, call) => (call === 1 ? { chunks: [draft], hold: postIn(dm, "and tomorrow?") } : { chunks: [final] }),
    });
    dm = (await openDm(f.db, f.owner.id, f.org.id, { agentId: f.agent.id })).id;
    await postIn(dm, "check today");
    await drainOutbox(f.db, f.handlers);
    const said = (await listMessages(f.db, f.owner.id, f.org.id, dm))
      .filter((m) => m.author.type === "agent")
      .map((m) => m.body);
    expect(said).toEqual(size <= 200 ? [final] : [draft, final]);
    expect(f.provider.calls).toHaveLength(2);
    expect(JSON.stringify(f.provider.calls[1]?.request.messages)).toContain("and tomorrow?");
  });
}
