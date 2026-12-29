import { expect, test } from "bun:test";
import type { Proposal } from "../src/api/types";
import { changedLines, firstChange, onlyKey, pendingOnAgent, sortProposals } from "../src/lib/proposals";

test("equal timestamps preserve proposal order and sorting is idempotent", () => {
  for (const status of ["pending", "accepted", "refused"])
    for (const canDecide of [true, false]) {
      const rows = ["a", "c", "b"].map((id) => ({ id, status, canDecide, createdAt: "2026-01-01" }) as Proposal);
      const first = sortProposals(rows);
      expect(sortProposals(first)).toEqual(first);
      expect(first.map((r) => r.id)).toEqual(["a", "c", "b"]);
    }
});

test("only open instructions and skills count as pending on the named agent", () => {
  for (const type of ["agent_instructions", "agent_role", "skill", "agent_access"])
    for (const stale of [false, true])
      for (const status of ["pending", "accepted", "refused"]) {
        const row = { agentId: "a", target: { type }, stale, status } as Proposal;
        expect(pendingOnAgent([row], "b")).toEqual([]);
        expect(pendingOnAgent([row], "a")).toHaveLength(
          Number(!stale && status === "pending" && ["skill", "agent_instructions"].includes(type)),
        );
      }
});

test("c9c925ded5: switching back to the API groups with a model change, another plan stays separate", () => {
  for (const accountId of [undefined, null, "", "x", "y"])
    for (const model of [true, false]) {
      const settings: NonNullable<Proposal["settings"]> = [{ field: "ai_account", from: null, to: { accountId } }];
      if (model) settings.push({ field: "model", from: "a", to: "b" });
      expect(onlyKey({ settings })).toBe(
        accountId
          ? model
            ? "rightHand.card.only.many"
            : "rightHand.card.only.ai_account"
          : "rightHand.card.only.model",
      );
    }
});

test("preview reports a minimum edit even for moved and repeated lines, removals first", () => {
  const texts = ["a", "b"];
  for (let i = 0; i < 4; i++) texts.push(...texts.filter((s) => s.length === i + 1).flatMap((s) => [`${s}a`, `${s}b`]));
  const subsequences = (text: string) => [...text].reduce((seq, ch) => seq.concat(seq.map((s) => s + ch)), [""]);
  for (const a of texts)
    for (const b of texts) {
      const choices = new Set(subsequences(b));
      const common = Math.max(
        ...subsequences(a)
          .filter((s) => choices.has(s))
          .map((s) => s.length),
      );
      const edits = changedLines({ before: [...a].join("\n"), after: [...b].join("\n") });
      expect(edits.map((e) => e.kind)).toEqual([
        ...Array(a.length - common).fill("del"),
        ...Array(b.length - common).fill("add"),
      ]);
      for (const ch of ["a", "b"]) {
        const net = edits.reduce((n, e) => n + (e.text === ch ? (e.kind === "add" ? 1 : -1) : 0), 0);
        expect(net).toBe(b.split(ch).length - a.split(ch).length);
      }
    }
});

test("7dcddf31d8: the first substantive change skips headings and strips only a list marker", () => {
  for (const marker of ["+", "-", "*"])
    for (const space of [" ", "  ", "\t"])
      for (const text of ["item", "*literal", "-2", "ação"]) {
        const value = changedLines({
          before: "old",
          after: ["## Heading", space + marker + space + text, "more"].join("\n"),
        });
        expect(firstChange(value)).toEqual({ kind: "add", text });
        expect(firstChange([{ kind: "del", text: marker + text }])).toEqual({ kind: "del", text: marker + text });
      }
});
