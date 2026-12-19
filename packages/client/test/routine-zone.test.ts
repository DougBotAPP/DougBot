import { expect, test } from "bun:test";
import { nextLabel, routineZone } from "../src/lib/format";

test("a routine's next run is said on its own clock, as its rule is", () => {
  const at = "2026-12-21T12:00:00.000Z";
  const zone = routineZone({ type: "schedule", timezone: "America/Sao_Paulo" });
  expect(nextLabel("pt-BR", at, zone)).toContain("09:00");
  expect(nextLabel("pt-BR", at, routineZone({ type: "once", timezone: "Asia/Tokyo" }))).toContain("21:00");
  expect(routineZone({ type: "email" })).toBeUndefined();
});
