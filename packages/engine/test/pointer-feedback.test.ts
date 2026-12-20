import { expect, test } from "bun:test";
import { pointerFeedback } from "../src/pointer-feedback";

test("a quiet call needs both elapsed time and several clicks before an aside", () => {
  let t = 0;
  const voice = pointerFeedback(true, () => t);
  for (let i = 0; i < 20; i++) expect(voice.result("click")).toBeUndefined();
  t = 45000;
  expect(voice.result("hover")).toBeUndefined();
  expect(voice.result("click")).toContain("Cliquei.");
  t += 60000;
  for (let i = 0; i < 3; i++) expect(voice.result("click")).toBeUndefined();
  voice.quiet();
  expect(voice.result("click")).toBeUndefined();
  t += 45000;
  for (let i = 0; i < 2; i++) expect(voice.result("click")).toBeUndefined();
  expect(voice.result("click")).toBe("Pronto, cliquei.");
});
test("an unconfirmed action can be reported immediately, without repeated warnings", () => {
  let t = 0;
  const voice = pointerFeedback(false, () => t);
  expect(voice.result("failed")).toContain("couldn't confirm");
  t += 14999;
  expect(voice.result("failed")).toBeUndefined();
  expect(voice.result("unknown")).toBeUndefined();
  t++;
  expect(voice.result("failed")).toContain("couldn't confirm");
});
