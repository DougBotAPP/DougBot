import { expect, test } from "bun:test";
import { forAll, int, record } from "@dougbot/ui/testing/property";
import type { TFunction } from "i18next";
import { dueState } from "../src/kanban/lib";
import { connectRoutineInput, connectRoutineMade, connectRoutineRules, todayYmd } from "../src/lib/connect-routines";
import { reminderDay } from "../src/lib/jev-courtesy";

test("the reminder, rule start and board deadline share local calendar dates across month boundaries", () => {
  forAll(
    record({ year: int(1, 9998), month: int(0, 11), day: int(1, 28), hour: int(0, 23), delta: int(-3, 4) }),
    ({ year, month, day, hour, delta }) => {
      const now = new Date(0);
      now.setFullYear(year, month, day);
      now.setHours(hour, 0, 0, 0);
      const date = (n: number) => {
        const utc = new Date(0);
        utc.setUTCFullYear(year, month, day + n);
        return utc.toISOString().slice(0, 10);
      };
      expect(reminderDay(now)).toBe(date(0));
      expect(todayYmd(now)).toBe(date(0));
      expect(dueState(date(delta), false, now)).toBe(delta < 0 ? "late" : delta <= 1 ? "soon" : "later");
      expect(dueState(date(delta), true, now)).toBe("later");
      expect(dueState(null, false, now)).toBeNull();
    },
    { runs: 1000 },
  );
});

// 1346479d80. A local check doesn't stand in for the AI review requested at connection time.
test("only the same review with AI enabled or legacy defaults satisfies a new review", () => {
  const t = ((key: string) => key) as unknown as TFunction;
  const routine = { template: "review", apps: [] } as const;
  for (const rule of connectRoutineRules(routine)) {
    for (const reviewId of ["review-1", "review-2"]) {
      const input = connectRoutineInput(t, routine, {
        rule,
        timezone: "UTC",
        agentId: "a",
        reviewId,
        today: "2026-11-30",
      });
      expect(input.reviewAi).toBe(true);
      for (const reviewAi of [true, false, undefined])
        for (const id of [reviewId, "unrelated"]) {
          expect(connectRoutineMade(t, routine, [{ name: "renamed", reviewId: id, reviewAi }], reviewId)).toBe(
            id === reviewId && reviewAi !== false,
          );
        }
    }
  }
});
