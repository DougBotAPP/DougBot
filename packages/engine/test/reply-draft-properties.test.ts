import { afterEach, expect, test } from "bun:test";
import { createMemoryPubSub, MAX_NOTIFY_BYTES, type PubSub } from "@dougbot/adapters";
import { schema } from "@dougbot/db";
import { type AnswerCard, answerCardsAsText, answerRefs, withoutAnswerDirectives } from "@dougbot/ui/answer/cards";
import { answerCardOf, answerMetaOf, nextAnswerIds, resetAnswerIds, runAnswerCards } from "../src/answer-cards";
import type { ChannelEvent } from "../src/events";
import { createTurnText, dropSquashedEcho } from "../src/executor";
import { opensWith } from "../src/jobs";
import { mentionRun, setupEach } from "./fixtures";

const setup = setupEach(afterEach);
const page = (id: string, title = id): AnswerCard => ({ id, kind: "page", title, url: `https://${id}.example.org/a/` });
const where = {
  channelId: crypto.randomUUID(),
  threadId: crypto.randomUUID(),
  agentId: crypto.randomUUID(),
  runId: crypto.randomUUID(),
};
const run = { id: where.runId, turns: 3 };
type Draft = Extract<ChannelEvent, { type: "agent.draft" }>;

function stream(options: Parameters<typeof createTurnText>[3] = {}, before?: (e: Draft) => Promise<void>) {
  const events: Draft[] = [];
  const sizes: number[] = [];
  const pubsub: PubSub = {
    ...createMemoryPubSub(),
    async publish(t, e) {
      if (e.type === "agent.draft") {
        const draft = e as Draft;
        await before?.(draft);
        sizes.push(Buffer.byteLength(JSON.stringify({ t, e })));
        events.push(draft);
      }
    },
  };
  return { events, sizes, ...createTurnText(pubsub, run, where, options) };
}

test("212d197003 5b2e21ea22: only the longest compact copy before a spaced reply goes", () => {
  for (const word of ["a", "ab", "ABC", "🚀", "Não", "1234567890", "x://host/"]) {
    for (let n = 0; n < 36; n++) {
      for (const gap of ["", " ", "\t\n", "\u00a0", " ".repeat(128)]) {
        const body = `${word.repeat(n) + gap + word.repeat(4) + gap}fim`;
        const head = body.match(/^\S+/)?.[0] ?? "";
        let expected = body;
        if (head.length >= 12 && !head.includes("://") && gap) {
          for (let k = 10; k <= head.length; k++) {
            const rest = body.slice(k);
            if (rest.split(/\s/).join("").startsWith(body.slice(0, k))) expected = rest.trimStart();
          }
        }
        expect(dropSquashedEcho(body)).toBe(expected);
      }
    }
  }
});

test("212d197003: only leading mentions address another agent, with an exact handle", () => {
  for (const who of ["ada", "dev2", "a_b", "e.x", "a-b"])
    for (const before of ["", "  @other, ", "@other @dev,\n"]) {
      const lead = `${before}@${who.toUpperCase()}`;
      expect(opensWith(`${lead} confira`, who)).toBe(true);
      for (const tail of ["x", "_", "2", ".bot", "-dev"]) expect(opensWith(lead + tail, who)).toBe(false);
      expect(opensWith(`Falei com ${lead}`, who)).toBe(false);
    }
});

test("6e9a1c7d45: a tool boundary clears only the previous stretch even when delivery is delayed", async () => {
  for (const n of [1, 279, 280, 281, 2501]) {
    const s = stream();
    const line = "x".repeat(n);
    s.push(line);
    const first = s.flush();
    s.toolEnded();
    s.push("fim".repeat(100));
    await Promise.all([first, s.flush()]);
    const previous = s.events.filter((e) => e.key === "4.0");
    expect(previous.map((e) => e.text).join("")).toBe(n < 280 ? "" : line);
    const later = s.events.filter((e) => e.key === "4.1").map((e) => e.text);
    expect(later).toEqual(n < 280 ? ["fim".repeat(100)] : ["", "fim".repeat(100)]);
    expect(s.text()).toBe(`${line}\n\n${"fim".repeat(100)}`);
  }
});

test("a draft waits for asynchronous card delivery before publishing the referring line", async () => {
  let begin = () => {},
    done = () => {};
  const started = new Promise<void>((r) => {
    begin = r;
  });
  const gate = new Promise<void>((r) => {
    done = r;
  });
  const s = stream({ cards: async (ids) => ids.map((id) => page(id, "界".repeat(750))) }, async (e) => {
    if (e.cards) {
      begin();
      await gate;
    }
  });
  const ids = ["w1", "w2", "w3", "w4", "w5"];
  const text = ids.map((id) => `::card[${id}]`).join("\n");
  s.push(text);
  const sent = s.flush();
  await started;
  await Bun.sleep(0);
  const early = s.events.length;
  done();
  await sent;
  expect(early).toBe(0);
  expect(s.events.at(-1)?.text).toBe(text);
  expect(s.events.flatMap((e) => e.cards?.map((c) => c.id) ?? [])).toEqual(ids);
  expect(Math.max(...s.sizes)).toBeLessThanOrEqual(MAX_NOTIFY_BYTES);
});

test("687497144c: every draft chunk and every intermediate prefix contains complete characters", async () => {
  for (const n of [279, 2499, 2500, 4999]) {
    const s = stream();
    const text = `${"a".repeat(n)}🚀${"📦".repeat(1400)}`;
    for (const part of [text.slice(0, n + 1), text.slice(n + 1)]) {
      s.push(part);
      await s.flush();
    }
    let held = "";
    for (const e of s.events) {
      expect(e.at).toBe(held.length);
      expect(e.text).not.toMatch(/[\uD800-\uDFFF]/u);
      held += e.text;
    }
    expect(held).toBe(text);
  }
});

test("even JSON escape sequences must fit in the PostgreSQL notification envelope", async () => {
  for (const c of ["界", "\u0001", "\n", "\\", '"']) {
    const s = stream();
    const text = `before${c.repeat(5000)}after`;
    s.push(text);
    await s.flush();
    expect(Math.max(...s.sizes)).toBeLessThanOrEqual(MAX_NOTIFY_BYTES);
    expect(s.events.map((e) => e.text).join("")).toBe(text);
  }
});

test("a code example neither attaches a search result nor turns into a card in plain text", () => {
  const card = page("w1");
  for (const fence of ["```", "```md", "  ```plain text"])
    for (const end of ["", "\n```"]) {
      const code = `${fence}\n::card[w1]\n::map[p1]\n::images[i1]${end}`;
      expect(answerRefs(code)).toEqual([]);
      expect(answerCardsAsText(code, [card])).toBe(code.trim());
      expect(withoutAnswerDirectives(code)).toBe(code.trim());
      expect(answerMetaOf(code, new Map([[card.id, card]]))).toBeNull();
      if (end) expect(answerRefs(`${code}\n::card[w2]`)).toEqual(["w2"]);
    }
});

test("a reply lists named cards before linked sites, only once and in the search order", () => {
  for (let n = 1; n < 80; n++) {
    const items = Array.from({ length: n }, (_, i) => page(`w${i}`));
    const links = items.map((c) => `[link](${c.url}//)`).reverse();
    const meta = answerMetaOf(["::card[w0]", ...links, ...links].join("\n"), new Map(items.map((c) => [c.id, c])));
    expect(meta?.sources.map((c) => c.title)).toEqual(items.slice(0, 8).map((c) => c.title));
  }
});

test("card numbers progress independently for each workspace, run and search kind, including cold races", async () => {
  const f = await setup();
  resetAnswerIds();
  try {
    for (const orgId of [f.org.id, crypto.randomUUID()])
      for (const letter of ["p", "w", "i"] as const) {
        const ids = await Promise.all(
          [1, 3, 2, 4].map((count) => nextAnswerIds(f.db, { orgId, runId: where.runId }, letter, count)),
        );
        expect(ids.flat().sort()).toEqual(Array.from({ length: 10 }, (_, i) => letter + (i + 1)).sort());
      }
  } finally {
    resetAnswerIds();
  }
});

test("a card saved only in a message survives later unrelated replies and tied timestamps", async () => {
  const f = await setup();
  const scope = { channelId: f.general.id, runId: where.runId, orgId: f.org.id };
  const cards = Array.from({ length: 12 }, (_, i) => page(`w${i}`));
  const post = {
    orgId: f.org.id,
    channelId: f.general.id,
    agentRunId: scope.runId,
    authorType: "agent" as const,
    authorAgentId: f.agent.id,
    body: "result",
  };
  const time = new Date("2026-10-01");
  const rows = cards.map((c, i) => ({
    ...post,
    id: `0193aaaa-0000-4000-8000-${String(i).padStart(12, "0")}`,
    createdAt: time,
    meta: { cards: [c] },
  }));
  await f.db.insert(schema.messages).values(rows);
  await f.db
    .insert(schema.messages)
    .values({ ...post, createdAt: new Date(+time + 100), meta: { cards: [{ id: "w1", title: 0 }] } });
  for (const c of cards) expect(await answerCardOf(f.db, scope, c.id)).toEqual(c);
  expect(await answerCardOf(f.db, { ...scope, channelId: crypto.randomUUID() }, "w1")).toBeNull();
});

test("partial and failed card reads retry only unresolved ids on subsequent drafts", async () => {
  for (const failure of ["missing", "rejected", "partial"]) {
    const reads: string[][] = [];
    const s = stream({
      cards: async (ids) => {
        reads.push(ids);
        if (reads.length === 1) {
          if (failure === "rejected") throw new Error("unavailable");
          return failure === "partial" ? [page("w1")] : [];
        }
        return ids.map((id) => page(id));
      },
    });
    s.push("::card[w1]\n::card[w2]");
    const first = s.flush();
    s.push("\nnext");
    const second = s.flush();
    await Promise.all([first, second]);
    s.push(" end");
    await s.flush();
    expect(reads).toEqual([["w1", "w2"], failure === "partial" ? ["w2"] : ["w1", "w2"]]);
    expect(s.events.flatMap((e) => e.cards ?? [])).toEqual([page("w1"), page("w2")]);
  }
});

test("single and batched lookups match the ordered run even with reused ids and malformed cards", async () => {
  const f = await setup();
  const run = await mentionRun(f, crypto.randomUUID());
  const scope = { orgId: f.org.id, channelId: f.general.id, runId: run.id };
  const rows = Array.from({ length: 40 }, (_, i) => ({
    orgId: f.org.id,
    runId: run.id,
    seq: i + 1,
    kind: "tool_result" as const,
    data: {
      data: {
        cards:
          i % 9 === 1
            ? null
            : i % 9 === 2
              ? {}
              : [
                  null,
                  0,
                  "text",
                  { id: i, title: "numeric" },
                  ...Array.from({ length: 8 }, (_, j) => page(`w${(i * j) % 13}`, `${i}/${j}`)),
                  { id: "w2", title: 0 },
                ],
      },
    },
  }));
  await f.db.insert(schema.agentRunSteps).values(rows.reverse());
  const found = await runAnswerCards(f.db, f.org.id, run.id);
  expect(found.size).toBe(13);
  expect(found.get("w0")?.title).toBe("39/7");
  for (let n = 0; n <= 13; n++) {
    const keys = [...found.keys()].slice(0, n).reverse();
    expect([...(await runAnswerCards(f.db, f.org.id, run.id, keys))]).toEqual(
      [...found].filter(([id]) => keys.includes(id)),
    );
  }
  for (const id of [...found.keys(), "missing", "2", 'w1"']) {
    const expected = found.get(id);
    expect(await answerCardOf(f.db, scope, id)).toEqual(expected ?? null);
    expect((await runAnswerCards(f.db, f.org.id, run.id, [id])).get(id)).toEqual(expected);
    expect(await answerCardOf(f.db, { ...scope, orgId: crypto.randomUUID() }, id)).toBeNull();
  }
});

test("rejection by the publisher leaves only that card eligible for the next draft", async () => {
  for (const bad of ["w1", "w2", "w3"]) {
    let refused = false;
    const s = stream({ cards: async (ids) => ids.map((id) => page(id)) }, async (e) => {
      if (e.cards?.[0]?.id === bad && !refused) {
        refused = true;
        throw new Error("not queued");
      }
    });
    for (const text of ["::card[w1]\n::card[w2]\n::card[w3]", "\nmore", " end"]) {
      s.push(text);
      await s.flush();
    }
    expect(refused).toBe(true);
    expect(
      s.events
        .flatMap((e) => e.cards ?? [])
        .map((c) => c.id)
        .sort(),
    ).toEqual(["w1", "w2", "w3"]);
  }
});
