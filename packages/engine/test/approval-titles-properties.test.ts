import { expect, test } from "bun:test";
import { sql } from "@dougbot/db";
import { approvalActionTitle, CODE_APPROVAL_TOOLS, extractActionFromWhy } from "../src/approval-action-title";
import { setup } from "./fixtures";

test("687497144c eccc74e89a: every clipped action title still fits a PostgreSQL jsonb approval", async () => {
  const f = await setup();
  try {
    for (const limit of [90, 120]) {
      for (const ch of ["🍏", "𝕔", "𠮷"]) {
        for (const delta of [-4, -3, -2, -1, 0, 1]) {
          const start = "A".repeat(limit + delta);
          const action = `${start + ch}tail`;
          const expected = `${delta === -2 ? start : action.slice(0, limit - 1)}…`;
          const titles = [];
          for (const tool of CODE_APPROVAL_TOOLS) {
            for (const prefix of ["", "Run bash code to ", "Rodar código bash para "]) {
              const text = prefix + action;
              titles.push(
                limit === 90
                  ? approvalActionTitle({ tool, why: text })
                  : approvalActionTitle({ tool, params: { action: text } }),
              );
              if (limit === 120) titles.push(approvalActionTitle({ tool, title: text }));
            }
          }
          await f.db.execute(sql`select ${JSON.stringify({ titles })}::jsonb`);
          expect(titles).toEqual(titles.map(() => expected));
        }
      }
    }
  } finally {
    await f.close();
  }
});

test("bfc2c4b195: invalid text cannot contaminate an action, existing title, skill or key name", () => {
  for (const bad of ["\0", "\ud800", "\udc00", "\udc00\ud800"]) {
    const text = `Backup${bad} now`;
    for (const input of [{ title: text }, { why: text }, { params: { action: text } }]) {
      for (const tool of CODE_APPROVAL_TOOLS) expect(approvalActionTitle({ tool, ...input })).toBe("Backup now");
    }
    expect(approvalActionTitle({ tool: "run_skill_script", params: { keys: [bad], skill: text } })).toBe(
      "Use the Backup now skill",
    );
    expect(approvalActionTitle({ tool: "run_code", params: { keys: [bad, text] } })).toBe("Use saved key Backup now");
    expect(approvalActionTitle({ tool: "read_file", title: text })).toBe("Backup now");
  }
});

test("eccc74e89a 687497144c: custom budgets never grow the first sentence or return a bare command", () => {
  for (let max = 0; max <= 70; max++) {
    for (const sentence of ["Send the report to the finance team", "Rebuild🍏the🍏catalog", "Backup and restore"]) {
      const title = extractActionFromWhy(`${sentence}. Further details.`, max);
      expect(title?.length ?? 0).toBeLessThanOrEqual(max);
      if (max >= sentence.length) expect(title).toBe(sentence);
      if (title) expect(Array.from(title).some((c) => /^[\ud800-\udfff]$/.test(c))).toBe(false);
    }
    expect(extractActionFromWhy("Run bash code. Further details.", max)).toBeNull();
  }
});
