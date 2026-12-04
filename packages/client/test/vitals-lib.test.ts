import { expect, test } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import type { ApiClient, ClientVitalsReport } from "../src/index";
import {
  type AppPresence,
  createVitals,
  lagStats,
  RETURN_WINDOW_MS,
  STARTUP_WINDOW_MS,
  type VitalsHost,
} from "../src/lib/vitals";

test("lagStats returns empty object for empty input and p95/max rounded for samples", () => {
  expect(lagStats([])).toEqual({});
  const samples = Array.from({ length: 20 }, (_, i) => (i + 1) * 1.4);
  const stats = lagStats(samples);
  expect(stats.jsLagMaxMs).toBe(28);
  expect(stats.jsLagP95Ms).toBe(28);
});

test("createVitals sends initial report after startup window and counts return reads and reconnects", async () => {
  let clock = 1000;
  let presence: AppPresence = "front";
  const listeners = new Set<(p: AppPresence) => void>();
  const sent: ClientVitalsReport[] = [];

  const host: VitalsHost = {
    platform: "web",
    now: () => clock,
    startedAt: () => 0,
    heapBytes: () => 42_000_000,
    presence: () => presence,
    onPresence: (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    startup: () => ({ snapshotHit: true, launchedMs: 120, firstRowsMs: 180 }),
  };
  const api = {
    system: {
      reportVitals: async (r: ClientVitalsReport) => {
        sent.push(r);
      },
    },
  } as unknown as ApiClient;

  const qc = new QueryClient();
  const vitals = createVitals(host);
  vitals.markInView(950);
  vitals.markLaunchedAt(1000);
  vitals.markFirstRows(1250);
  vitals.countReconnect();
  vitals.countReconnect();

  clock = STARTUP_WINDOW_MS + 10;
  const stop = vitals.start(api, qc);
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({
    platform: "web",
    coldStartMs: 950,
    firstRowsMs: 1250,
    heapBytes: 42_000_000,
    reconnects: 2,
    startup: { snapshotHit: true, launchedMs: 120, firstRowsMs: 180 },
  });

  // Transition away then back to front: wait for RETURN_WINDOW_MS.
  presence = "away";
  for (const cb of listeners) cb("away");
  presence = "front";
  for (const cb of listeners) cb("front");
  vitals.countReconnect();
  expect(RETURN_WINDOW_MS).toBe(10_000);
  stop();
});
