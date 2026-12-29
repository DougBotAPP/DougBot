import { expect, test } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import { previewIssues, previewPages, writeIssues } from "../src/api/issue-cache";
import { keys } from "../src/api/keys";
import type { Actor, Issue, IssueActivity, TeamAgenda } from "../src/api/types";
import { applyIssueActivityEvent, startAgentOnTask } from "../src/api/work-queries";
import { LiveQueryClient } from "../src/lib/live-query-client";

import { movedInAgenda } from "../src/lib/team-agenda";

const clients = [QueryClient, LiveQueryClient];
const task = (n: number, project: string | null = null) =>
  ({ id: String(n), number: n, title: "before", status: "todo", project: project ? { id: project } : null }) as Issue;

test("bfdb5d5ff6 one batch writes each affected page once and preserves the freshness of unrelated details", () => {
  for (const Client of clients)
    for (const n of [1, 2, 12, 50]) {
      const qc = new Client();
      const rows = Array.from({ length: n + 1 }, (_, i) => task(i));
      const key = keys.issueList("o", "");
      qc.setQueryData(key, rows);
      for (const row of rows) qc.setQueryData(keys.issue("o", row.number), { ...row, subIssues: [] });
      const quiet = keys.issue("o", n);
      void qc.invalidateQueries({ queryKey: quiet, refetchType: "none" });
      const old = qc.getQueryState(quiet);
      let writes = 0;
      const stop = qc.getQueryCache().subscribe((e) => {
        if (e.type === "updated") writes++;
      });
      try {
        writeIssues(
          qc,
          "o",
          rows.slice(0, n).map((t) => ({ ...t, title: "after" })),
        );
        expect(qc.getQueryState(quiet)).toBe(old);
        expect(writes).toBe(n + 1);
        expect(qc.getQueryData<Issue[]>(key)?.map((t) => t.title)).toEqual([...Array(n).fill("after"), "before"]);
        for (const row of rows.slice(0, n))
          expect(qc.getQueryData(keys.issue("o", row.number))).toEqual({ ...row, title: "after", subIssues: [] });
      } finally {
        stop();
        qc.clear();
      }
    }
});

test("9f80342aa8 replaying comments preserves stale activity, and only the task of an event needs new details", () => {
  for (const Client of clients)
    for (const count of [1, 3, 7])
      for (const channelId of ["channel", undefined]) {
        const qc = new Client();
        try {
          const k = keys.issueActivity("o", "1");
          qc.setQueryData(k, []);
          for (const n of [1, 2]) qc.setQueryData(keys.issue("o", n), task(n));
          const events = Array.from({ length: count }, (_, i) => ({
            type: "issue.comment",
            issueId: "1",
            channelId,
            activity: { id: String(i), kind: "comment" },
          }));
          for (const e of events) expect(applyIssueActivityEvent(qc, "o", "1", e)).toBe(true);
          void qc.invalidateQueries({ queryKey: k, refetchType: "none" });
          const state = qc.getQueryState(k);
          for (const e of events.toReversed()) {
            expect(applyIssueActivityEvent(qc, "o", "2", e)).toBe(false);
            applyIssueActivityEvent(qc, "o", "1", e);
          }
          expect(qc.getQueryState(k)).toBe(state);
          expect(qc.getQueryData<IssueActivity[]>(k)?.map((a) => a.id)).toEqual(events.map((e) => e.activity.id));
          expect(qc.getQueryState(keys.issue("o", 1))?.isInvalidated).toBe(false);
          const event = { ...events[0], type: "issue.comment", activity: { id: "event", kind: "event" } };
          applyIssueActivityEvent(qc, "o", "1", event);
          for (const n of [1, 2]) expect(qc.getQueryState(keys.issue("o", n))?.isInvalidated).toBe(n === 1);
        } finally {
          qc.clear();
        }
      }
});

test("the ordered response agrees with sequential project moves and search membership for every subset", () => {
  const all = Array.from({ length: 6 }, (_, i) => task(i, ["a", "b", null][i % 3]));
  for (const Client of clients)
    for (let mask = 0; mask < 64; mask++) {
      const qc = new Client();
      const changes = all
        .filter((t) => mask & (1 << t.number))
        .map((t) => ({ ...task(t.number, ["b", null, "a"][t.number % 3]), title: "after" }));
      if (mask & 1) changes.reverse();
      const checks = [];
      try {
        for (const org of ["o", "other"])
          for (const project of ["", "none", "a", "b"])
            for (const search of ["", "word"]) {
              const key = keys.issueList(org, search, project);
              const accepts = (t: Issue) => !project || project === (t.project?.id ?? "none");
              const list = all.filter((t) => accepts(t) && t.number < 4);
              qc.setQueryData(key, list);
              const expected = list.slice();
              if (org === "o")
                for (const row of changes) {
                  const at = expected.findIndex((t) => t.id === row.id);
                  if (at >= 0) {
                    if (search || accepts(row)) expected[at] = row;
                    else expected.splice(at, 1);
                  } else if (!search && accepts(row)) expected.unshift(row);
                }
              checks.push({ key, expected });
            }
        writeIssues(qc, "o", changes);
        for (const { key, expected } of checks) expect(qc.getQueryData(key)).toEqual(expected);
        expect(qc.getQueryState(keys.issue("o", 0))).toBeUndefined();
      } finally {
        qc.clear();
      }
    }
});

test("ac4bede1aa bfdb5d5ff6 a refusal restores exactly the pages still owned by the preview", async () => {
  for (const Client of clients)
    for (const scope of ["list", "one", "both"] as const)
      for (const later of ["none", "replaced", "updated", "same", "removed"]) {
        const qc = new Client();
        const list = keys.issueList("o", "");
        const detail = keys.issue("o", 1);
        const quiet = keys.issue("o", 2);
        const data = [task(0), task(1), task(2)];
        qc.setQueryData(list, data);
        qc.setQueryData(detail, data[1]);
        qc.setQueryData(quiet, data[2]);
        const old = qc.getQueryState(quiet);
        try {
          const undo = await previewIssues(qc, "o", scope, (row) =>
            row.id !== "1" ? row : scope === "list" ? undefined : { ...row, title: "preview" },
          );
          expect(qc.getQueryData<Issue[]>(list)?.map((t) => t.title)).toEqual(
            scope === "list" ? ["before", "before"] : ["before", scope === "both" ? "preview" : "before", "before"],
          );
          expect(qc.getQueryData<Issue>(detail)?.title).toBe(scope === "list" ? "before" : "preview");
          const newer = { ...task(1), title: "confirmed" };
          if (later === "replaced" || later === "removed")
            qc.removeQueries({
              queryKey: keys.issues("o"),
              predicate: (q) => q.queryKey === list || q.queryKey === detail,
            });
          if (later === "updated" || later === "replaced") {
            qc.setQueryData(list, [newer]);
            qc.setQueryData(detail, newer);
          }
          if (later === "same") {
            qc.setQueryData(list, qc.getQueryData(list));
            qc.setQueryData(detail, qc.getQueryData(detail));
          }
          const current = [qc.getQueryData(list), qc.getQueryData(detail)];
          undo();
          expect(qc.getQueryState(quiet)).toBe(old);
          expect([qc.getQueryData(list), qc.getQueryData(detail)]).toEqual(
            later === "none" ? [data, data[1]] : current,
          );
          for (const [key, section] of [
            [list, "list"],
            [detail, "one"],
          ] as const) {
            if (later === "removed") expect(qc.getQueryState(key)).toBeUndefined();
            else
              expect(qc.getQueryState(key)?.isInvalidated).toBe(
                (scope === "both" || scope === section) && (later === "updated" || later === "same"),
              );
          }
        } finally {
          qc.clear();
        }
      }
});

test("separately hashed pages keep their own rows and a removed page is never recreated", () => {
  for (const Client of clients)
    for (const remove of [false, true]) {
      const qc = new Client(),
        cache = qc.getQueryCache();
      const [a, b] = ["a", "b"].map((hash, i) =>
        cache.build(qc, {
          queryKey: keys.issueList("o", ""),
          queryKeyHashFn: () => hash,
          initialData: [task(0), task(i + 1)],
        }),
      );
      if (!a || !b) throw Error("missing queries");
      const stop = cache.subscribe((e) => {
        if (remove && e.type === "updated" && e.query === a) cache.remove(b);
      });
      try {
        const changed = { ...task(0), title: "after" };
        writeIssues(qc, "o", [changed]);
        expect(a.state.data).toEqual([changed, task(1)]);
        expect(cache.get("b")?.state.data).toEqual(remove ? undefined : [changed, task(2)]);
        expect(qc.getQueryState(keys.issueList("o", ""))).toBeUndefined();
      } finally {
        stop();
        qc.clear();
      }
    }
});

test("88b12b7cfe a failed start keeps the chosen agent first and reports the original reason", async () => {
  const agent: Actor = { type: "agent", id: "a" };
  const others: Actor[] = [
    { type: "person", id: "a" },
    { type: "agent", id: "b" },
  ];
  for (const assignees of [[], [agent], others, [agent, ...others, agent]])
    for (const mode of ["success", "assigned", "refused", "throw"]) {
      const failure = new Error("cannot start"),
        saved = task(1);
      const calls: unknown[] = [];
      const result = startAgentOnTask(
        {
          askAgent: async (...args) => {
            calls.push(args);
            if (mode !== "success") throw failure;
            return saved;
          },
          update: (...args) => {
            calls.push(args);
            if (mode === "throw") throw Error("update");
            return mode === "refused" ? Promise.reject(Error("refused")) : Promise.resolve(saved);
          },
        },
        "o",
        { issueId: "1", agentId: "a", assignees },
      );
      const expected: unknown[] = [["o", "1", "a"]];
      if (mode === "success") expect(await result).toBe(saved);
      else {
        expect(await result.catch((e) => e)).toBe(failure);
        expected.push(["o", "1", { assignees: [agent, ...(assignees.includes(others[0] as Actor) ? others : [])] }]);
      }
      expect(calls).toEqual(expected);
    }
});

test("an optimistic edit and its rollback never mark an old response as freshly fetched", async () => {
  for (const Client of clients)
    for (const stale of ["before", "during", "never"]) {
      const qc = new Client();
      const key = keys.issue("o", 1);
      const mark = () => qc.invalidateQueries({ queryKey: key, refetchType: "none" });
      try {
        qc.setQueryData(key, task(1), { updatedAt: 123 });
        if (stale === "before") await mark();
        const undo = await previewIssues(qc, "o", "one", (row) => ({ ...row, title: "preview" }));
        expect(qc.getQueryState(key)?.isInvalidated).toBe(stale === "before");
        expect(qc.getQueryState(key)?.dataUpdatedAt).toBe(123);
        if (stale === "during") await mark();
        undo();
        expect(qc.getQueryState(key)?.isInvalidated).toBe(stale !== "never");
        expect(qc.getQueryState(key)?.dataUpdatedAt).toBe(123);
        expect(qc.getQueryData(key)).toEqual(task(1));
      } finally {
        qc.clear();
      }
    }
});

test("906b1cf95e a rejected agenda move cannot overwrite an intervening response", async () => {
  const assignee = { type: "person", id: "p" } as const;
  const page = {
    from: "2026-01-01",
    to: "2026-01-07",
    tasks: ["a", "b", "c"].map((id) => ({ id, assignee })),
  } as TeamAgenda;
  for (const Client of clients)
    for (const afterId of [null, "a", "b"])
      for (const later of [false, true]) {
        const qc = new Client();
        const key = keys.teamAgenda("o", page.from, 7);
        try {
          qc.setQueryData(key, page);
          const undo = await previewPages<TeamAgenda>(qc, [{ queryKey: key }], (agenda) => ({
            ...agenda,
            tasks: movedInAgenda(agenda.tasks, { taskId: "c", assignee, afterId }),
          }));
          expect(qc.getQueryData<TeamAgenda>(key)?.tasks.map((row) => row.id)).toEqual(
            afterId === "a" ? ["a", "c", "b"] : afterId ? ["a", "b", "c"] : ["c", "a", "b"],
          );
          const fresh = { ...page, tasks: page.tasks.slice(1) };
          if (later) qc.setQueryData(key, fresh);
          undo();
          expect(qc.getQueryData(key)).toEqual(later ? fresh : page);
        } finally {
          qc.clear();
        }
      }
});
