import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "../..");
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");

describe("impact blocks on the phone (ADR 0113)", () => {
  const parts = read("src/features/blocks/ImpactParts.tsx");
  const spec = read("src/features/blocks/SpecBlock.tsx");

  test("the spec block draws the three parts", () => {
    for (const [type, part] of [
      ["impact_review", "ImpactReviewPart"],
      ["art_xray", "ArtXrayPart"],
      ["version_restore", "VersionRestorePart"],
    ])
      expect(spec).toMatch(new RegExp(`case "${type}":\\s*return <${part} `));
  });

  test("the words sent are the web's, never written again here", () => {
    for (const fn of ["dominoSay", "dominoConfirm", "xraySay", "restoreSay"]) expect(parts).toContain(`${fn}(t, p)`);
    expect(parts).toContain('from "@dougbot/client/lib/impact-review"');
  });

  test("nothing is said before a second press confirms it", () => {
    const foot = parts.slice(parts.indexOf("function Foot"), parts.indexOf("export function ImpactReviewPart"));
    expect(foot).toContain("setAsking(true)");
    expect(foot.indexOf("copy.say(")).toBeGreaterThan(foot.indexOf("impactReview.confirm"));
  });

  test("evidence opens through the chat's own message and file references", () => {
    expect(parts).toContain("<MessageRefText");
    expect(parts).toContain("<FileRefText");
  });
});
