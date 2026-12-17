import { expect, test } from "bun:test";
import { shiftClock } from "../src/lib/notice-gate";

test("the quiet hours' clock goes round midnight both ways", () => {
  expect(shiftClock("22:00", 30)).toBe("22:30");
  expect(shiftClock("23:30", 60)).toBe("00:30");
  expect(shiftClock("00:15", -30)).toBe("23:45");
  expect(shiftClock("nonsense", 30)).toBe("00:30");
});
