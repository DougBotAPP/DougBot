import { describe, expect, test } from "bun:test";
import type { Message } from "../src/api/types";
import { offersOptions, openPickOf, pickOf, savedFilesOf } from "../src/lib/file-pick";
import { upsertMessage } from "../src/lib/message-order";

type PickMsg = Pick<Message, "id" | "author" | "meta" | "createdAt">;

const offerMeta = {
  artifacts: [{ id: "a1" }, { id: "a2" }],
  pick: { artifactId: "a1" },
};

const deliveryMeta = {
  artifacts: [{ id: "a1" }, { id: "a2" }],
};

/** Naive reference implementation matching the original sort-and-scan specification. */
function referenceOpenPickOf(messages: readonly PickMsg[]): string | null {
  const sorted = [...messages].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  for (let i = sorted.length - 1; i >= 0; i--) {
    const m = sorted[i] as PickMsg;
    if (m.author.type === "person") return null;
    if (m.author.type === "agent" && offersOptions(m.meta)) return m.id;
  }
  return null;
}

describe("file-pick", () => {
  test("empty, plain deliveries, single-file picks and person answers", () => {
    expect(openPickOf([])).toBeNull();
    expect(openPickOf([], { ordered: true })).toBeNull();
    expect(
      openPickOf([
        { id: "p1", author: { type: "person", id: "u1" }, createdAt: "2026-12-01T10:00:00.000Z" },
        { id: "a1", author: { type: "agent", id: "ada" }, meta: offerMeta, createdAt: "2026-12-01T10:01:00.000Z" },
        { id: "a2", author: { type: "agent", id: "ada" }, meta: deliveryMeta, createdAt: "2026-12-01T10:02:00.000Z" },
      ]),
    ).toBe("a1");
    expect(
      openPickOf([
        { id: "a1", author: { type: "agent", id: "ada" }, meta: offerMeta, createdAt: "2026-12-01T10:01:00.000Z" },
        { id: "p2", author: { type: "person", id: "u1" }, createdAt: "2026-12-01T10:03:00.000Z" },
      ]),
    ).toBeNull();
    expect(
      openPickOf([
        {
          id: "single",
          author: { type: "agent", id: "ada" },
          meta: { artifacts: [{ id: "a1" }], pick: { artifactId: "a1" } },
          createdAt: "2026-12-01T10:01:00.000Z",
        },
      ]),
    ).toBeNull();
    expect(pickOf(offerMeta)).toBe("a1");
    expect(pickOf(deliveryMeta)).toBeNull();
    expect(
      savedFilesOf({
        artifacts: [{ id: "a1" }, { id: "a2" }],
        proof: [
          { kind: "file", ref: "a1" },
          { kind: "file", ref: "a1" },
          { kind: "file", ref: "other" },
        ],
      }),
    ).toBe(1);
  });

  test("timestamp ties preserve stable-sort order (later array index wins) and handle non-ISO strings", () => {
    const t = "2026-12-01T10:00:00.000Z";
    const person: PickMsg = { id: "p", author: { type: "person", id: "u1" }, createdAt: t };
    const offer: PickMsg = { id: "o", author: { type: "agent", id: "ada" }, meta: offerMeta, createdAt: t };
    expect(openPickOf([person, offer])).toBe("o");
    expect(openPickOf([offer, person])).toBeNull();
    // Non-ISO timestamp strings compare via `localeCompare`.
    expect(
      openPickOf([
        { id: "o1", author: { type: "agent", id: "ada" }, meta: offerMeta, createdAt: "2" },
        { id: "p1", author: { type: "person", id: "u1" }, createdAt: "10" },
      ]),
    ).toBe("o1");
    expect(
      openPickOf([
        { id: "o1", author: { type: "agent", id: "ada" }, meta: offerMeta, createdAt: "a" },
        { id: "p1", author: { type: "person", id: "u1" }, createdAt: "B" },
      ]),
    ).toBe(
      referenceOpenPickOf([
        { id: "o1", author: { type: "agent", id: "ada" }, meta: offerMeta, createdAt: "a" },
        { id: "p1", author: { type: "person", id: "u1" }, createdAt: "B" },
      ]),
    );
  });

  test("upsertMessage chronological fast-path agrees with reference across appends and pending messages", () => {
    const baseMs = Date.parse("2026-12-01T00:00:00.000Z");
    const makeMsg = (i: number, isPerson: boolean, withOffer: boolean, local?: Message["local"]): Message => ({
      id: `m-${String(i).padStart(4, "0")}`,
      channelId: "ch",
      threadId: null,
      author: isPerson ? { type: "person", id: "u1" } : { type: "agent", id: "ada" },
      body: `msg ${i}`,
      mentionedAgentIds: [],
      agentRunId: isPerson ? null : `r-${i}`,
      createdAt: new Date(baseMs + i * 60_000).toISOString(),
      ...(withOffer ? { meta: offerMeta } : {}),
      ...(local ? { local } : {}),
    });
    let list: Message[] = [];
    for (let i = 0; i < 40; i++) {
      list = upsertMessage(list, makeMsg(i, i % 5 === 0, i % 3 === 1));
      expect(openPickOf(list)).toBe(referenceOpenPickOf(list));
      expect(openPickOf(list, { ordered: true })).toBe(referenceOpenPickOf(list));
    }
    // A pending message with a skewed earlier client timestamp must NOT trigger the ordered fast-path.
    const skewedPending = { ...makeMsg(99, true, false, "pending"), createdAt: new Date(baseMs).toISOString() };
    const withPending = upsertMessage(list, skewedPending);
    expect(openPickOf(withPending)).toBe(referenceOpenPickOf(withPending));
  });

  test("fuzz equivalence against reference across 300 randomized unsorted, tied and mixed inputs", () => {
    let seed = 0x12345678;
    const rnd = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 0x100000000;
    };
    const baseMs = Date.parse("2026-12-01T00:00:00.000Z");
    for (let trial = 0; trial < 300; trial++) {
      const n = Math.floor(rnd() * 60);
      const msgs: PickMsg[] = [];
      for (let i = 0; i < n; i++) {
        const r = rnd();
        const type = r < 0.35 ? ("person" as const) : r < 0.85 ? ("agent" as const) : ("app" as const);
        const meta =
          type === "agent" ? (rnd() < 0.3 ? offerMeta : rnd() < 0.5 ? deliveryMeta : { origins: ["x"] }) : undefined;
        const bucket = Math.floor(rnd() * Math.max(1, Math.floor(n / 3)));
        const createdAt = trial % 10 === 0 ? String(bucket) : new Date(baseMs + bucket * 60_000).toISOString();
        msgs.push({
          id: `m-${i}`,
          author: { type, id: type === "app" ? null : `${type}-1` },
          meta,
          createdAt,
        });
      }
      const expected = referenceOpenPickOf(msgs);
      expect(openPickOf(msgs)).toBe(expected);
      const sorted = [...msgs].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      expect(openPickOf(sorted, { ordered: true })).toBe(referenceOpenPickOf(sorted));
    }
  });
});
