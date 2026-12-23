import { expect, test } from "bun:test";
import { QueryClient, type QueryKey } from "@tanstack/react-query";
import { invalidate, keys } from "../src/api/keys";
import { LiveQueryClient } from "../src/lib/live-query-client";

test("123d8373b4 5c09859715 2fce357144: each group refreshes only its own lists and dependent badges", () => {
  for (const Client of [QueryClient, LiveQueryClient]) {
    for (let mask = 0; mask < 16; mask++) {
      const qc = new Client();
      const groups = (org: string) =>
        [
          [keys.channels(org), keys.archivedChannels(org)],
          [keys.issues(org), keys.unreadTasks(org)],
          [keys.threads(org), keys.unreadThreads(org), keys.threadInfo(org, "one")],
          [keys.machines(org), keys.devices(org), keys.brainMachines(org)],
        ] as const;
      const local = groups("local");
      const others = [...groups("other").flat(), keys.tabLinkStatus("local"), keys.machineMcps("local", "pc")];
      for (const key of [...local.flat(), ...others]) qc.setQueryData(key, true);
      const selected = local.filter((_, i) => mask & (1 << i));
      const refresh = selected.map(([prefix]) => prefix);
      const order: QueryKey[] = [];
      const unsubscribe = qc.getQueryCache().subscribe((event) => {
        if (event.type === "updated" && event.action.type === "invalidate") order.push(event.query.queryKey);
      });
      try {
        invalidate(qc, ...refresh, ...refresh);
        expect(order).toEqual(selected.flat());
        for (const key of others) expect(qc.getQueryState(key)?.isInvalidated).toBe(false);
      } finally {
        unsubscribe();
        qc.clear();
      }
    }
  }
});

test("afb5fd2aa7: refreshing a DM tab or all tabs stays within the requested workspace and scope", () => {
  const ids = ["first", "second"];
  for (const org of ids) {
    const qc = new LiveQueryClient();
    const tabs = ids.flatMap((o) => ids.flatMap((user) => ids.map((dm) => keys.dmTabs(o, user, dm))));
    for (const prefix of [keys.dmTabs(org), ...tabs.filter((k) => k[1] === org)]) {
      for (const key of tabs) qc.setQueryData(key, true);
      invalidate(qc, prefix);
      for (const key of tabs) {
        expect(qc.getQueryState(key)?.isInvalidated).toBe(prefix.every((value, i) => key[i] === value));
      }
    }
    qc.clear();
  }
});
