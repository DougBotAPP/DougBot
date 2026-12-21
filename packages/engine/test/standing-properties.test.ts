import { expect, test } from "bun:test";
import { chapterText } from "../src/doug-central-briefing";
import {
  closedRefusal,
  readRefusal,
  STANDING_NOTICES,
  STANDING_STATES,
  workRefusal,
  workspaceStatus,
} from "../src/standing";

// 57b753d074, 0fcf746861, 164c553be0: a deletion permits reading, but a simultaneous suspension always wins.
test("every status Doug shows agrees with the three workspace gates, with either notice and with or without deletion", () => {
  expect(workspaceStatus(undefined)).toBe("active");
  for (const state of STANDING_STATES)
    for (const notice of STANDING_NOTICES)
      for (const deletionDueAt of [null, new Date(0), new Date(8640000000000000)]) {
        const input = { state, notice, deletionDueAt, reason: null };
        const standing = workspaceStatus(input);
        expect(standing === "suspended").toBe(!!readRefusal(input));
        expect(standing === "suspended" || standing === "deleting").toBe(!!closedRefusal(input));
        expect(standing !== "active").toBe(!!workRefusal(input));
        for (const lang of ["pt", "en"] as const) {
          const lastMessage = { id: "m", text: "private-message", at: new Date(0).toISOString(), fromDoug: true };
          const text = chapterText(
            lang,
            { name: "workspace", standing, state: "ok", lastMessage },
            {
              decisions: 0,
              inProgress: 0,
              done: 0,
              top: null,
            },
          );
          expect(text.includes(lastMessage.text)).toBe(!closedRefusal(input));
        }
      }
});
