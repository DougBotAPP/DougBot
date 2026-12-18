import { expect, test } from "bun:test";
import { noticeUncertainLine, shiftClock } from "../src/lib/notice-gate";

test("the quiet hours' clock goes round midnight both ways", () => {
  expect(shiftClock("22:00", 30)).toBe("22:30");
  expect(shiftClock("23:30", 60)).toBe("00:30");
  expect(shiftClock("00:15", -30)).toBe("23:45");
  expect(shiftClock("nonsense", 30)).toBe("00:30");
});

test("the uncertain line shows only on a message the server marked", () => {
  const t = ((key: string) => key) as unknown as Parameters<typeof noticeUncertainLine>[0];
  expect(noticeUncertainLine(t, { noticeUncertain: true })).toBe("noticePrefs.uncertain");
  expect(noticeUncertainLine(t, { noticeUncertain: "yes" })).toBeNull();
  expect(noticeUncertainLine(t, null)).toBeNull();
});
