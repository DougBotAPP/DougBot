import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { AppNotification } from "@dougbot/client";
import { pushToRead, readTappedPush } from "../../src/features/push/open-read";
import { readPushData } from "../../src/lib/push-payload";

/** A tapped push is the person opening that notification (docs/adr/doug-0204-notice-gatekeeper.md §5). */
describe("a tapped push reads its notification", () => {
  const data = readPushData({ orgId: "org-1", kind: "proposal_waiting", notificationId: "n-1", user: "u-1" });

  test("by its id, as the web does, and the inbox learns it", async () => {
    const reads: [string, string, boolean][] = [];
    const cached: [string, string][] = [];
    await readTappedPush(
      async (orgId, id, read) => {
        reads.push([orgId, id, read]);
        return { id, kind: "proposal_waiting" } as AppNotification;
      },
      data,
      (orgId, n) => cached.push([orgId, n.id]),
    );
    expect(reads).toEqual([["org-1", "n-1", true]]);
    expect(cached).toEqual([["org-1", "n-1"]]);
  });

  test("nothing to read without a workspace or a notification; a failed read is quiet", async () => {
    expect(pushToRead(readPushData({ kind: "dm", notificationId: "n-1" }))).toBeNull();
    expect(pushToRead(readPushData({ orgId: "org-1", kind: "dm" }))).toBeNull();
    let cached = 0;
    await readTappedPush(
      () => Promise.reject(new Error("gone")),
      data,
      () => cached++,
    );
    expect(cached).toBe(0);
  });

  test("the app's tap handler reads it before it opens the screen", () => {
    const src = readFileSync(join(import.meta.dir, "../../src/providers/push.tsx"), "utf8");
    const tap = src.slice(
      src.indexOf("const open = (response"),
      src.indexOf("addNotificationResponseReceivedListener"),
    );
    expect(tap).toContain("readTappedPush(");
    expect(tap.indexOf("readTappedPush(")).toBeLessThan(tap.indexOf("router.push"));
    // A live block's button is no tap: it returns before.
    expect(tap.indexOf("isBlockPress")).toBeLessThan(tap.indexOf("readTappedPush("));
  });
});
