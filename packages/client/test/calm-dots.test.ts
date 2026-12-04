import { describe, expect, test } from "bun:test";
import type { WorkView } from "../src/api/types";
import { workKeepsBusy } from "../src/lib/long-work";

// Calm chat's dots hop only while a long work is at work this very moment (docs/adr/doug-0046 addendum 2026-12-04).
const work = (status: WorkView["status"], state: WorkView["state"]) => ({ status, state }) as WorkView;

describe("calm chat's dots for a long work", () => {
  test("hop while it works", () => {
    expect(workKeepsBusy(work("live", "working"))).toBe(true);
  });
  test("rest while it waits, is in line or ended", () => {
    for (const state of ["queued", "waiting_approval", "waiting_input", "paused", "waiting_computer", null] as const)
      expect(workKeepsBusy(work("live", state))).toBe(false);
    expect(workKeepsBusy(work("queued", "queued"))).toBe(false);
    expect(workKeepsBusy(work("done", null))).toBe(false);
  });
});
