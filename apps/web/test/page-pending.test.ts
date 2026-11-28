import { describe, expect, test } from "bun:test";
import { pendingShape } from "../src/components/PagePending";

describe("the skeleton a page change shows (PagePending)", () => {
  test("a conversation's for a channel, a DM or a thread, a page's for the rest of a workspace, none outside", () => {
    expect(pendingShape("/org/a1/c/b2")).toBe("channel");
    expect(pendingShape("/org/a1/dm/agent/b2")).toBe("dm-agent");
    expect(pendingShape("/org/a1/dm/person/b2")).toBe("dm-person");
    expect(pendingShape("/org/a1/threads/b2")).toBe("thread");
    expect(pendingShape("/org/a1/team")).toBe("page");
    expect(pendingShape("/org/a1")).toBe("page");
    expect(pendingShape("/org/a1/c/b2/files")).toBe("page");
    expect(pendingShape("/login")).toBe("none");
    expect(pendingShape("/")).toBe("none");
  });
});
