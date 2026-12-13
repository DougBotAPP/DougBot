import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const screen = readFileSync(join(import.meta.dir, "../../src/features/portal/CardScreen.tsx"), "utf8");

// ADR 9001, addendum 2026-12-10: the phone's card asks where the web's does, in the card's thread in its client's group.
describe("Pedir ao Doug on the phone's card", () => {
  test("opens the card's thread with the agent named in its field", () => {
    expect(screen).toContain("<AskAboutCard card={card} />");
    expect(screen).toContain("usePortalCardThread(orgId)");
    expect(screen).toContain("requestComposerText(thread.channelId, `@");
    expect(screen).toContain("router.push(chatHref(thread.channelId, thread.rootId))");
  });

  test("a client with no group asks in the agent's DM, as before", () => {
    expect(screen).toContain("if (!thread) return void toDm();");
    expect(screen).toContain('t("portal.detail.askDraft"');
  });
});
