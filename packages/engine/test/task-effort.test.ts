import { expect, test } from "bun:test";
import { pinnedPlanChoice } from "../src/auto-model";
import { isSmallTalk } from "../src/quick-ack";

const read = (path: string) => Bun.file(new URL(`../../../${path}`, import.meta.url)).text();

test("documented conversation and database restore instructions keep one model tier at different efforts", async () => {
  const pace = await read("docs/adr/doug-0037-conversation-pace.md");
  const hosting = await read("SELF_HOSTING.md");
  const contributing = await read("CONTRIBUTING.md");
  const greeting = pace.match(/DM "([^"]+)"/)?.[1];
  const restore = hosting.match(/^.*db restore .+$/m)?.[0];
  const check = contributing.match(/^CI does not start.+$/m)?.[0];
  if (!greeting || !restore || !check) throw new Error("Missing documented request");
  const choices = [greeting, check, restore].map((message) =>
    pinnedPlanChoice("claude_code", false, { message, light: isSmallTalk(message) }),
  );
  expect(choices.map((c) => c.effort)).toEqual(["low", "medium", "high"]);
  expect(new Set(choices.map((c) => c.tier))).toEqual(new Set(["large"]));
  expect(choices[2]?.reason).not.toContain(restore);
  expect(pinnedPlanChoice("claude_code", true, { message: restore })).toMatchObject({
    tier: "medium",
    effort: "medium",
  });
});
