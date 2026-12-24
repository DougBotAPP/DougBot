import { expect, test } from "bun:test";
import {
  approvalLead,
  approvalLeadRest,
  CODE_APPROVAL_TOOLS,
  cleanNotificationApprovalTitle,
  codeApprovalAction,
} from "../src/lib/approval-lead";

test("eccc74e89a 687497144c: clipping an approval or a legacy notification never leaves half of a character", () => {
  for (const tool of CODE_APPROVAL_TOOLS) {
    for (const ch of ["🍏", "𝕔", "𠮷"]) {
      for (const length of [86, 87, 88, 89, 90, 91]) {
        const start = "A".repeat(length);
        const text = `${start + ch}tail`;
        const expected = `${length === 88 ? start : text.slice(0, 89)}…`;
        for (const prefix of ["", "Run bash code to ", "Rodar código bash para "]) {
          const why = prefix + text;
          const item = { tool, title: "Run bash code", params: {}, why };
          expect(codeApprovalAction(item)).toBe(expected);
          expect(codeApprovalAction({ ...item, params: { action: why }, why: null })).toBe(expected);
          expect(codeApprovalAction({ ...item, title: why, why: null })).toBe(expected);
          expect(cleanNotificationApprovalTitle(item.title, why)).toBe(expected);
          expect(approvalLeadRest(item, expected)).toBeNull();
        }
      }
    }
  }
});

test("2d02bd61a2 bfc2c4b195: the card, lead and notification agree on capitalization and remove invalid text", () => {
  for (const bad of ["", "\0", "\ud800", "\udc00"]) {
    for (const intro of ["", "Run bash code to ", "Rodar código bash para "]) {
      const why = `${intro}export${bad} the files. For tomorrow${bad}.`;
      const title = "Export the files";
      expect(approvalLead({ why })).toEqual({ title, rest: "For tomorrow." });
      expect(approvalLeadRest({ why }, title)).toBe("For tomorrow.");
      expect(cleanNotificationApprovalTitle("Run python code", why)).toBe(title);
      expect(cleanNotificationApprovalTitle(`Export${bad} the files`, null)).toBe(title);
    }
  }
});
