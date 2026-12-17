import { describe, expect, test } from "bun:test";
import type { ServerUpdate } from "../src/api/types";
import { canOneClickServerUpdate, isServerUpdateBusy, resolveServerUpdatePhase } from "../src/lib/server-outdated";

const OLD = "1111111aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const NEW = "2222222bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

const makeUpdate = (over: Partial<ServerUpdate> = {}): ServerUpdate => ({
  current: OLD,
  latest: NEW,
  available: true,
  behind: 3,
  changes: ["Fix server update flow"],
  updater: true,
  state: "idle",
  since: null,
  ...over,
});

describe("canOneClickServerUpdate", () => {
  test("true when updater is live and an update is available or active/failed", () => {
    expect(canOneClickServerUpdate(makeUpdate())).toBe(true);
    expect(canOneClickServerUpdate(makeUpdate({ available: false, state: "requested" }))).toBe(true);
    expect(canOneClickServerUpdate(makeUpdate({ available: false, state: "updating" }))).toBe(true);
    expect(canOneClickServerUpdate(makeUpdate({ available: false, state: "failed" }))).toBe(true);
  });

  test("false when updater is missing, null, or already done with nothing newer", () => {
    expect(canOneClickServerUpdate(null)).toBe(false);
    expect(canOneClickServerUpdate(undefined)).toBe(false);
    expect(canOneClickServerUpdate(makeUpdate({ updater: false }))).toBe(false);
    expect(canOneClickServerUpdate(makeUpdate({ available: false, state: "idle" }))).toBe(false);
    expect(canOneClickServerUpdate(makeUpdate({ available: false, state: "done" }))).toBe(false);
  });
});

describe("isServerUpdateBusy", () => {
  test("only requested and updating count as busy", () => {
    expect(isServerUpdateBusy(makeUpdate({ state: "requested" }))).toBe(true);
    expect(isServerUpdateBusy(makeUpdate({ state: "updating" }))).toBe(true);
    expect(isServerUpdateBusy(makeUpdate({ state: "idle" }))).toBe(false);
    expect(isServerUpdateBusy(makeUpdate({ state: "done" }))).toBe(false);
    expect(isServerUpdateBusy(makeUpdate({ state: "failed" }))).toBe(false);
    expect(isServerUpdateBusy(null)).toBe(false);
  });
});

describe("resolveServerUpdatePhase", () => {
  test("tracks idle -> requested -> updating -> reconnecting -> done across container restart", () => {
    expect(resolveServerUpdatePhase({ update: makeUpdate(), watching: false, pollError: false })).toBe("idle");

    expect(
      resolveServerUpdatePhase({ update: makeUpdate(), watching: false, pollError: false, requestPending: true }),
    ).toBe("requested");

    expect(
      resolveServerUpdatePhase({
        update: makeUpdate({ state: "requested" }),
        watching: true,
        startedFromCommit: OLD,
        pollError: false,
      }),
    ).toBe("requested");

    expect(
      resolveServerUpdatePhase({
        update: makeUpdate({ state: "updating" }),
        watching: true,
        startedFromCommit: OLD,
        pollError: false,
      }),
    ).toBe("updating");

    // Container stops to swap image: temporary poll error becomes reconnecting, never failed.
    expect(
      resolveServerUpdatePhase({
        update: makeUpdate({ state: "updating" }),
        watching: true,
        startedFromCommit: OLD,
        pollError: true,
      }),
    ).toBe("reconnecting");

    // Updated container comes back up healthy with state "done".
    expect(
      resolveServerUpdatePhase({
        update: makeUpdate({ current: NEW, latest: NEW, available: false, state: "done" }),
        watching: true,
        startedFromCommit: OLD,
        pollError: false,
      }),
    ).toBe("done");
  });

  test("recognizes completion when commit changes and available becomes false even if state aged to idle", () => {
    expect(
      resolveServerUpdatePhase({
        update: makeUpdate({ current: NEW, latest: NEW, available: false, state: "idle" }),
        watching: true,
        startedFromCommit: OLD,
        pollError: false,
      }),
    ).toBe("done");
  });

  test("does not show stale done on a fresh session that was not watching an update", () => {
    expect(
      resolveServerUpdatePhase({
        update: makeUpdate({ current: NEW, latest: NEW, available: false, state: "done" }),
        watching: false,
        pollError: false,
      }),
    ).toBe("idle");
  });

  test("reports failed on updater rollback or failed update request", () => {
    expect(
      resolveServerUpdatePhase({
        update: makeUpdate({ state: "failed" }),
        watching: true,
        startedFromCommit: OLD,
        pollError: false,
      }),
    ).toBe("failed");

    expect(
      resolveServerUpdatePhase({
        update: makeUpdate({ state: "idle" }),
        watching: false,
        pollError: false,
        requestError: true,
      }),
    ).toBe("failed");
  });
});
