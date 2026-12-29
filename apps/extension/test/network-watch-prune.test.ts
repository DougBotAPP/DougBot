import { expect, test } from "bun:test";
import { createNetworkWatch } from "../src/network-watch";

test("monotonic front-pruning bounds retained entries across long sessions while preserving recent pending counts", () => {
  const watch = createNetworkWatch();
  let t = 1_000_000;
  // Simulate 2,000 leaked SSE / aborted / memory-cached requests over ~3.3 hours (1 every 6s).
  for (let i = 0; i < 2_000; i++) {
    t += 6_000;
    watch.event(1, "Network.requestWillBeSent", { requestId: `r${i}`, type: "Fetch" }, t);
  }
  // Only the final 2 requests started within the last 10 seconds before `t`.
  expect(watch.pending(1, t - 10_000)).toBe(2);
  // Stale requests older than 60s before `t` were pruned rather than retained indefinitely.
  expect(watch.pending(1, 0)).toBeLessThanOrEqual(32);

  // Finishing remaining recent requests cleans up the tab cleanly.
  for (let i = 1_968; i < 2_000; i++) {
    watch.event(1, "Network.loadingFinished", { requestId: `r${i}` }, t + 10);
  }
  expect(watch.pending(1, 0)).toBe(0);
});
