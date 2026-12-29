import { expect, test } from "bun:test";
import { createFinishTracker } from "../src/lib/bot-state";
import { clearDraft, onDraftFor, setDraftFor } from "../src/lib/drafts";
import { createSignal, keyedListeners } from "../src/lib/keyed-listeners";

test("only subscribers of the finished agent and global readers are notified, even with repeated stops", () => {
  for (const size of [2, 17, 1000]) {
    const tracker = createFinishTracker();
    const notices: number[] = [];
    const stops = Array.from({ length: size }, (_, i) => tracker.subscribe(() => notices.push(i), String(i)));
    const global = tracker.subscribe(() => notices.push(-1));
    try {
      for (const agent of [0, size - 1]) {
        notices.length = 0;
        tracker.markFinished(String(agent));
        expect(notices.toSorted((a, b) => a - b)).toEqual([-1, agent]);
        stops[agent]?.();
        stops[agent]?.();
        notices.length = 0;
        tracker.markFinished(String(agent));
        expect(notices).toEqual([-1]);
      }
    } finally {
      for (const stop of stops) stop();
      global();
      tracker.reset();
    }
  }
});

test("reset inside a notification cancels the just scheduled expiry", async () => {
  const tracker = createFinishTracker(1);
  const ids = ["a", "b", "c"];
  let received = 0;
  const stop = tracker.subscribe(() => {
    received++;
    if (received % 2 === 1) tracker.reset();
  });
  try {
    for (const id of ids) tracker.markFinished(id);
    expect(received).toBe(2 * ids.length);
    await Bun.sleep(55);
    expect(received).toBe(2 * ids.length);
  } finally {
    stop();
    tracker.reset();
  }
});

test("draft subscriptions have independent lifetimes even when a callback or key is reused", () => {
  for (const key of ["a", "b", ""]) {
    let seen = 0;
    const watch = () => {
      seen++;
    };
    const remove = onDraftFor(key, watch);
    const other = onDraftFor(key, watch);
    remove();
    setDraftFor(key, "x");
    expect(seen).toBe(1);
    other();
    const last = onDraftFor(key, watch);
    remove();
    other();
    setDraftFor(key, "y");
    expect(seen).toBe(2);
    last();
    clearDraft(key);
  }
});

test("the first listener sees a synchronous source and late callbacks cannot reach a new owner of the same key", () => {
  for (const key of ["", "one", "two"]) {
    const bus = keyedListeners<string>();
    const callbacks: (() => void)[] = [];
    let calls = 0;
    let releases = 0;
    bus.attach((_, emit) => {
      callbacks.push(emit);
      emit();
      return () => {
        releases++;
      };
    });
    const stop = bus.subscribe(key, () => {
      calls++;
    });
    expect(calls).toBe(1);
    stop();
    const leave = bus.subscribe(key, () => {
      calls++;
    });
    callbacks[0]?.();
    expect(calls).toBe(2);
    leave();
    expect(releases).toBe(2);
  }
});

test("canceling the last reader during attachment releases that connection and fences late signals", () => {
  for (const keep of [false, true]) {
    const bus = keyedListeners<string>();
    let releases = 0;
    let late = () => {};
    let calls = 0;
    const stop = bus.subscribe("k", () => {
      calls++;
      if (!keep) stop();
    });
    bus.attach((_, emit) => {
      late = emit;
      emit();
      return () => {
        releases++;
      };
    });
    expect(releases).toBe(keep ? 0 : 1);
    bus.attach(undefined);
    expect(releases).toBe(1);
    late();
    expect(calls).toBe(1);
    stop();
  }
});

test("each reader owns one release, and notifications keep the store's live or snapshot semantics", () => {
  for (const snapshot of [true, false]) {
    const source = createSignal();
    const seen: string[] = [];
    let drop = () => {};
    const add = () => {
      seen.push("add");
      drop();
      source.subscribe(later);
    };
    const later = () => seen.push("later");
    const one = source.subscribe(add);
    const two = source.subscribe(add);
    drop = source.subscribe(() => seen.push("drop"));
    one();
    one();
    if (snapshot) source.notifySnapshot();
    else source.notify();
    expect(seen).toEqual(["add", snapshot ? "drop" : "later"]);
    two();
    two();
    expect(source.size).toBe(1);
    seen.length = 0;
    source.notify();
    expect(seen).toEqual(["later"]);
  }
});

test("replacing a connection inside its own callback cannot leak the old connection or revive it", () => {
  const bus = keyedListeners<string>();
  const incoming: (() => void)[] = [];
  const released: number[] = [];
  const source = (i: number) => (_: string, read: () => void) => {
    incoming.push(read);
    read();
    return () => {
      released.push(i);
    };
  };
  let calls = 0;
  const stop = bus.subscribe("one", () => {
    calls++;
    if (calls === 1) bus.attach(source(2));
  });
  bus.attach(source(1));
  expect(calls).toBe(2);
  expect(released).toEqual([1]);
  for (const fn of incoming) fn();
  expect(calls).toBe(3);
  stop();
  stop();
  expect(released).toEqual([1, 2]);
  expect(bus.size).toBe(0);
});
