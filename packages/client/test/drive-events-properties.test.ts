import { expect, jest, test } from "bun:test";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { keys } from "../src/api/keys";
import type { ChannelEvent } from "../src/api/types";
import { LiveQueryClient } from "../src/lib/live-query-client";
import { applyConversationEvent, applyWorkspaceEvent } from "../src/realtime/machines";

const changed = (id: string, type = "artifact.updated") =>
  ({ type, channelId: "c", artifact: { id } }) as unknown as ChannelEvent;
const lists = (org: string) => [
  keys.artifactList(org, { q: "x" }),
  keys.driveFolders(org),
  [...keys.artifacts(org), "trash"],
  keys.artifactWeek(org, "agents", "UTC"),
  keys.artifactWeek(org, "people", "Asia/Tokyo"),
];
const details = (org: string, id: string) => [
  keys.artifact(org, id),
  keys.artifact(org, id, 2),
  keys.artifactVersions(org, id),
  keys.artifactBlob(org, id, 2),
  keys.deliveryApprovals(org, id),
];

test("314b35c6b1: Drive totals, folders and lists follow every event without touching another workspace", () => {
  for (const type of ["artifacts.changed", "artifact.created", "artifact.updated", "artifact.deleted"]) {
    const qc = new QueryClient();
    const affected = [...lists("o"), ...(type === "artifacts.changed" ? [] : details("o", "a"))];
    const untouched = [
      ...lists("other"),
      ...details("other", "a"),
      ...details("o", "other"),
      ...(type === "artifacts.changed" ? details("o", "a") : []),
    ];
    for (const key of [...affected, ...untouched]) qc.setQueryData(key, []);
    if (type === "artifacts.changed") applyWorkspaceEvent(qc, "o", { type });
    else
      applyConversationEvent(
        qc,
        "o",
        type === "artifact.deleted"
          ? ({ type, channelId: "c", artifactId: "a" } as unknown as ChannelEvent)
          : changed("a", type),
      );
    for (const key of affected) expect(qc.getQueryState(key)?.isInvalidated).toBe(true);
    for (const key of untouched) expect(qc.getQueryState(key)?.isInvalidated).toBe(false);
    qc.clear();
  }
});

test("8795afbc84: file changes only search the Drive index", () => {
  const qc = new LiveQueryClient();
  const cache = qc.getQueryCache();
  const all = cache.getAll.bind(cache);
  let scans = 0;
  for (const id of ["a", "b", "c"]) {
    qc.setQueryData(keys.artifact("o", id), true);
    qc.setQueryData(keys.messages("o", id), []);
  }
  cache.getAll = () => {
    scans++;
    return all();
  };
  try {
    applyConversationEvent(qc, "o", changed("b"));
    expect(scans).toBe(0);
    for (const id of ["a", "b", "c"]) expect(qc.getQueryState(keys.artifact("o", id))?.isInvalidated).toBe(id === "b");
  } finally {
    qc.clear();
  }
});

test("2bd296343e: one leading and one trailing list read preserve the union of changed files", () => {
  jest.useFakeTimers();
  const clients = Array.from({ length: 8 }, (_, i) => (i % 4 < 2 ? new QueryClient() : new LiveQueryClient()));
  const stop: (() => void)[] = [];
  try {
    const checks = clients.map((qc, i) => {
      const org = i % 2 ? "o" : "team";
      const key = keys.artifactList(org, { kind: "file" });
      let reads = 0;
      qc.setQueryData(key, []);
      stop.push(
        new QueryObserver(qc, {
          queryKey: key,
          staleTime: Infinity,
          queryFn: () => {
            reads++;
            return [];
          },
        }).subscribe(() => {}),
      );
      const ids = Array.from({ length: i + 2 }, (_, j) => `file-${i}-${j}`);
      for (const id of [...ids, "skip"]) for (const item of details(org, id)) qc.setQueryData(item, []);
      const first = i % 2 ? "list" : ids[0];
      for (const id of [first, ...ids, ...ids.slice().reverse(), "list"]) {
        if (!id) throw new Error("Missing file");
        if (id === "list") applyWorkspaceEvent(qc, org, { type: "artifacts.changed" });
        else applyConversationEvent(qc, org, changed(id));
      }
      expect(reads).toBe(1);
      return () => {
        expect(reads).toBe(2);
        for (const id of [...ids, "skip"])
          for (const item of details(org, id)) expect(qc.getQueryState(item)?.isInvalidated).toBe(id !== "skip");
      };
    });
    jest.advanceTimersByTime(500);
    for (const check of checks) check();
  } finally {
    jest.useRealTimers();
    for (const unsubscribe of stop) unsubscribe();
    for (const qc of clients) qc.clear();
  }
});
