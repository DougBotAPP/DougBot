import { expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import type { Peer } from "@dougbot/live/awareness";
import { array, forAll, int, pick, tuple } from "@dougbot/ui/testing/property";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import {
  composerRequestFor,
  currentComposerRequest,
  requestComposerText,
  takeComposerRequest,
} from "../../src/features/chat/composer-request";
import { followingIn, setFollowing, useFollowedPeer } from "../../src/features/live-files/shared/follow";
import { revealOnOpen, takeReveal, useRevealFor } from "../../src/features/live-files/talk/store";
import { handShare, takeShareHandoff, useShareHandoff } from "../../src/features/share/handoff";
import { channelHandoff } from "../../src/features/shared/handoff";
import { keyedValue } from "../../src/features/shared/keyed-value";

test("a stale acknowledgement cannot take a newer request under clock collisions or rollback", () => {
  const now = Date.now;
  try {
    const start = now();
    let tick = start;
    Date.now = () => tick;
    forAll(tuple(int(0, 8), pick(["a", "b"]), pick(["", "a", "same"])), ([rollback, id, text]) => {
      requestComposerText("a", text);
      const older = currentComposerRequest();
      if (!older) throw Error("no pending request");
      tick -= rollback;
      requestComposerText(id, text, { threadId: "target" });
      const newer = currentComposerRequest();
      if (!newer) throw Error("missing second request");
      expect(newer.at).toBeGreaterThan(older.at);
      expect(takeComposerRequest(older.at)).toBe(false);
      expect(currentComposerRequest()).toBe(newer);
      expect(composerRequestFor(newer, id, "other")).toBeNull();
      expect(composerRequestFor(newer, id, "target")).toBe(newer);
      expect(takeComposerRequest(newer.at)).toBe(true);
      expect(takeComposerRequest(newer.at)).toBe(false);
    });
  } finally {
    Date.now = now;
    const left = currentComposerRequest();
    if (left) takeComposerRequest(left.at);
  }
});

test("replacements and duplicate acknowledgements agree with one pending destination", () => {
  forAll(array(tuple(pick(["a", "b", "a:b"]), pick(["write", "old", "take"])), { max: 45 }), (steps) => {
    const pending = channelHandoff<{ channelId: string }>();
    let channel: string | null = null;
    let last = -1,
      previous = -1;
    for (const [id, action] of steps) {
      if (action === "write") {
        pending.put({ channelId: id });
        channel = id;
        previous = last;
        last = pending.current()?.at ?? -1;
        expect(last).toBeGreaterThan(previous);
      } else {
        const take = action === "take";
        expect(pending.take(take ? last : previous)).toBe(take && channel !== null);
        if (take) channel = null;
      }
      expect(pending.current()?.channelId ?? null).toBe(channel);
    }
  });
});

test("two structurally equal snapshots are separate requests, and a replacement on another key is independent", () => {
  forAll(array(pick(["f", "f:1", "1", "__proto__"]), { max: 20 }), (keys) => {
    const values = keyedValue<{ n: number }>();
    const seen = new Map<string, { n: number }>();
    for (const key of keys) {
      const old = { n: 0 },
        fresh = { n: 0 };
      values.set(key, old);
      values.set(key, fresh);
      expect(values.take(key, old)).toBe(false);
      seen.set(key, fresh);
    }
    for (const [key, value] of seen) {
      expect(values.get(key)).toBe(value);
      expect(values.take(key, value)).toBe(true);
      expect(values.take(key, value)).toBe(false);
    }
  });
});

test("a delayed reveal cannot clear a later tap and sharing switches destinations exactly once", async () => {
  const root = createRoot(document.createElement("div"));
  const view: {
    waiting: ReturnType<typeof useRevealFor>;
    a: ReturnType<typeof useShareHandoff>;
    b: ReturnType<typeof useShareHandoff>;
  } = { waiting: null, a: null, b: null };
  function Probe() {
    view.waiting = useRevealFor("f");
    view.a = useShareHandoff("a");
    view.b = useShareHandoff("b");
    return null;
  }
  try {
    await act(async () => root.render(createElement(Probe)));
    for (const id of ["a", "b"] as const) {
      await act(async () => {
        revealOnOpen("f", { label: "one", slide: "s1" }, "first");
        handShare({ channelId: "a", text: "first", files: [] });
      });
      const first = view.waiting;
      const share = view.a;
      if (!first || !share) throw Error("missing handoff");
      await act(async () => {
        revealOnOpen("f", { label: "two", slide: "s2" }, "second");
        handShare({ channelId: id, text: "second", files: [] });
        expect(takeReveal("f", first)).toBe(false);
        expect(takeShareHandoff(share.at)).toBe(false);
      });
      expect(view.waiting?.messageId).toBe("second");
      expect(view[id]?.text).toBe("second");
      expect(view[id === "a" ? "b" : "a"]).toBeNull();
      await act(async () => {
        if (view.waiting) expect(takeReveal("f", view.waiting)).toBe(true);
        expect(takeShareHandoff(view[id]?.at ?? -1)).toBe(true);
      });
      expect(view.waiting).toBeNull();
      expect(view[id]).toBeNull();
    }
  } finally {
    await act(async () => root.unmount());
  }
});

test("following id zero survives reconnect, self is excluded, stale stop cannot cancel a different peer", async () => {
  const root = createRoot(document.createElement("div"));
  const peers = [
    { clientId: 0, self: false },
    { clientId: 1, self: false },
    { clientId: 2, self: true },
  ] as Peer[];
  let view: ReturnType<typeof useFollowedPeer>;
  const current = () => view;
  function Probe({ live }: { live: boolean }) {
    view = useFollowedPeer("file", peers, live);
    return null;
  }
  try {
    setFollowing("file", 0);
    await act(async () => root.render(createElement(Probe, { live: false })));
    expect(current().followed?.clientId).toBe(0);
    const stop = current().stopFollowing;
    await act(async () => setFollowing("file", 1));
    await act(async () => stop());
    expect(followingIn("file")).toBe(1);
    for (const id of [2, 3]) {
      await act(async () => root.render(createElement(Probe, { live: false })));
      await act(async () => setFollowing("file", id));
      expect(current().followed).toBeNull();
      expect(followingIn("file")).toBe(id);
      await act(async () => root.render(createElement(Probe, { live: true })));
      expect(followingIn("file")).toBeNull();
    }
  } finally {
    await act(async () => root.unmount());
    setFollowing("file", null);
  }
});
