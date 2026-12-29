import { expect, test } from "bun:test";
import type { TFunction } from "i18next";
import type { Proposal } from "../src/api/types";
import {
  changedLines,
  chosenRows,
  memoryChange,
  proposalFailures,
  proposalReceipt,
  proposalSections,
  sortProposals,
} from "../src/lib/proposals";

const t = ((key: string, o?: { count: number }) => (o?.count ? `${key}:${o.count}` : key)) as unknown as TFunction;
const row = (id: string, type: string, patch: Partial<Proposal> = {}) =>
  ({ id, target: { type }, status: "pending", canDecide: true, before: "x", after: "y", ...patch }) as Proposal;

test("a conflict belongs only to its own rows and never hides the first unrelated error", () => {
  for (const type of ["agent_instructions", "agent_role", "memory", "org_context", "skill", "agent_settings"])
    for (const mobile of [true, false])
      for (const n of [0, 1, 2, 3])
        for (const pos of [0, 1, 2, 3]) {
          const items = Array.from({ length: n }, (_, i) => row(String(i), type));
          const other = row("other", "agent_access");
          const error = { id: other.id, error: { status: 403 } };
          const failed = items.map((p) => ({ id: p.id, error: { status: 409 } }));
          failed.splice(pos, 0, error);
          const key =
            type === "org_context" || type === "agent_instructions" || (mobile && type === "memory")
              ? "staleSome"
              : "staleSomeAgent";
          const result = proposalFailures(t, [other, ...items], failed, mobile);
          expect(result.other).toBe(error);
          expect(result.message).toBe(n ? `proposals.${key}:${n}` : null);
        }
});

test("be7ee56a0f: grouping equivalent edits retains the exact words of reordered memories and original row identities", () => {
  const texts = ["", " ", "a", "b", "a\nb", "b\na", "a\na", "a\n", "a\u0000b", "🙂"];
  for (const before of texts)
    for (const after of texts) {
      const rows = ["memory", "agent_instructions", "org_context", "skill", "memory"].map((kind, i) =>
        row(String(i), kind, { before, after }),
      );
      rows.push(row("new", "agent_instructions", { before: `keep\n${before}`, after: `keep\n${after}` }));
      const groups = proposalSections(rows);
      const seen = new Set<string>();
      for (const group of groups) {
        if (group.kind !== "text") throw Error("unexpected group");
        expect(seen.has(JSON.stringify(group.lines))).toBe(false);
        seen.add(JSON.stringify(group.lines));
        const indexes = group.rows.map((r) => rows.indexOf(r));
        expect(indexes).toEqual(indexes.toSorted((a, b) => a - b));
        for (const p of group.rows)
          expect(group.lines).toEqual(p.target.type === "memory" ? memoryChange(p) : changedLines(p));
      }
      for (const p of rows) expect(groups.flatMap((g) => g.rows).filter((r) => r === p)).toHaveLength(1);
    }
});

test("49e3692855: waiting on me sorts before newer rows, a stale row cannot be selected", () => {
  for (let mask = 0; mask < 64; mask++) {
    const rows = ["a", "b", "c"].map((id, i) =>
      row(id, "agent_role", {
        canDecide: Boolean(mask & (1 << i)),
        stale: Boolean(mask & (8 << i)),
        createdAt: `2026-01-0${i + 1}`,
      }),
    );
    const mine = rows.filter((p) => !p.stale && p.canDecide);
    expect(sortProposals(rows).slice(0, mine.length)).toEqual(mine.toReversed());
    for (const off of [new Set<string>(), new Set(["a", "c"]), new Set(["a", "b", "c"])])
      expect(chosenRows(rows, off).chosen).toEqual(mine.filter((p) => !off.has(p.id)));
  }
});

test("5556a3050d: the latest decision time and applied state are independent of display order", () => {
  for (const a of ["accepted", "refused"] as const)
    for (const b of ["accepted", "refused"] as const)
      for (const stale of [false, true]) {
        const decidedBy = { userId: "me", name: "Me" };
        const one = row("a", "agent_instructions", { decidedBy, status: a, decidedAt: "2026-01-02T00:00:00Z" });
        const two = row("b", "agent_role", { decidedBy, status: b, stale, decidedAt: "2026-01-01T00:00:00Z" });
        for (const rows of [
          [one, two],
          [two, one],
        ]) {
          const result = proposalReceipt(t, rows, "me");
          expect(result.at).toBe("2026-01-02T00:00:00Z");
          expect(result.done).toBe(a === "accepted" || (!stale && b === "accepted"));
          if (!stale && a === b)
            expect(result.text).toBe(a === "accepted" ? "rightHand.card.appliedByYou" : "rightHand.card.declinedByYou");
          else expect(result.text).toBe("proposals.acceptedSome");
        }
      }
});
