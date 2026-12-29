import { expect, test } from "bun:test";
import { LOCALE_CODES } from "@dougbot/i18n/locale";
import { array, bool, forAll, pick, record } from "@dougbot/ui/testing/property";
import type { TFunction } from "i18next";
import { currentSend } from "../src/lib/central-command";
import { activityView } from "../src/lib/central-triage";
import type { DougCentralActivity, DougCentralDecision } from "../src/lib/doug-central";
import {
  delegateGroups,
  delegationError,
  dueText,
  heroIndex,
  stepDecision,
  stillSelected,
} from "../src/lib/doug-central-view";
import { namesText } from "../src/lib/format";

const id = pick(["a", "b", "c", "constructor", "__proto__"]);
const ids = array(id);
const t = ((key: string, params?: { date?: string; time?: string; names?: string[]; count?: number }) =>
  params?.names?.join("|") ??
  params?.time ??
  params?.date ??
  (params?.count === undefined ? key : `+${params.count}`)) as unknown as TFunction;

test("recipient refresh is an ordered, idempotent intersection that preserves retry identity", () => {
  forAll(record({ picked: ids, open: ids, after: ids }), ({ picked, open, after }) => {
    const draft = { body: "words", clientId: "retry", picked: [...picked], route: null };
    const available = open.map((orgId) => ({ orgId }));
    const first = currentSend(draft, available);
    const expected = picked.filter((v, i) => picked.indexOf(v) === i && open.includes(v));
    expect(first).toEqual({ ...draft, picked: expected });
    expect(currentSend(first, available)).toBe(first);
    expect(
      currentSend(
        first,
        after.map((orgId) => ({ orgId })),
      )?.picked,
    ).toEqual(expected.filter((v) => after.includes(v)));
    expect(draft.picked).toEqual(picked);
  });
});

test("delegation keeps only eligible keys and groups in decision order using the first workspace match", () => {
  forAll(
    record({ tasks: array(record({ orgId: id, allowed: bool, selected: bool })), orgs: ids }),
    ({ tasks, orgs }) => {
      const decisions = tasks.map(
        ({ orgId, allowed }, i) =>
          ({ key: String(i), orgId, actions: allowed ? ["delegate"] : [] }) as DougCentralDecision,
      );
      const selected = new Set(["gone", ...decisions.filter((_, i) => tasks[i]?.selected).map((d) => d.key)]);
      const expected = decisions.filter((_, i) => tasks[i]?.allowed && tasks[i]?.selected);
      expect([...stillSelected(selected, decisions)]).toEqual(expected.map((d) => d.key));
      const spaces = orgs.map((orgId, i) => ({ orgId, name: String(i), color: "green" as const }));
      const allowed = tasks.filter((d) => d.allowed);
      expect(delegateGroups(decisions, spaces)).toEqual(
        [...new Set(allowed.map((d) => d.orgId))].map((orgId) => {
          const first = spaces.find((w) => w.orgId === orgId);
          return {
            orgId,
            name: first?.name ?? "",
            color: first?.color ?? null,
            count: allowed.filter((d) => d.orgId === orgId).length,
          };
        }),
      );
    },
  );
});

test("queue moves are periodic and reversible, including negative wraps", () => {
  expect(stepDecision([], 0, 1)).toBeNull();
  for (let n = 1; n <= 40; n++) {
    const ds = Array.from({ length: n }, (_, i) => ({ key: String(i) }));
    for (let i = 0; i < n; i++)
      for (const step of [-n - 1, -1, 0, 1, n + 1]) {
        const next = stepDecision(ds, i, step);
        expect(next).toBe(stepDecision(ds, i, step + 3 * n));
        expect(stepDecision(ds, heroIndex(ds, next?.key ?? null), -step)).toBe(ds[i] ?? null);
      }
  }
});

test("delegation limits are inclusive and count trimmed UTF-16 units", () => {
  for (const size of [49, 50, 51])
    for (const groups of [19, 20, 21])
      for (const length of [1999, 2000, 2001]) {
        const words = `  ${"😀".repeat(999)}${"x".repeat(length - 1998)}\n`;
        expect(delegationError(t, size, groups, words) === null).toBe(size <= 50 && groups <= 20 && length <= 2000);
      }
});

test("deadline labels agree with native locale clocks and change at the exact urgency boundaries", () => {
  const now = new Date("2026-03-08T06:00:00Z");
  for (const locale of LOCALE_CODES) {
    for (const ms of [-1, 0, 7200000, 7200001, 86400000, 86400001]) {
      const at = new Date(+now + ms);
      const urgency = ms < 0 ? "overdue" : ms <= 7200000 ? "soon" : ms <= 86400000 ? "today" : "later";
      const text =
        ms < 0
          ? "dougCentral.triage.due.overdue"
          : new Intl.DateTimeFormat(
              locale,
              ms > 86400000 ? { day: "numeric", month: "short" } : { hour: "numeric", minute: "2-digit" },
            ).format(at);
      expect(dueText(t, locale, at.toISOString(), now)).toEqual({ urgency, text });
    }
    for (const invalid of [null, "", "invalid"]) expect(dueText(t, locale, invalid, now)).toBeNull();
  }
});

test("activity sorts by absolute instant, keeping equal instants stable and hidden counts separate", () => {
  const stamps = array(pick(["2026-01-02T03:00:00+03:00", "2026-01-02T00:00:00Z", "2026-01-01T22:00:00-03:00"]));
  forAll(array(stamps), (lists) => {
    const workspaces: DougCentralActivity["workspaces"] = lists.map((list, i) => {
      const tasks = list.map((at, j) => ({
        at,
        orgId: String(i),
        agent: null,
        label: null,
        status: "done",
        routine: null,
        background: false,
        betweenAgents: false,
        channelId: "c",
        threadId: null,
        tool: null,
        runId: `${i}-${j}`,
      }));
      return {
        orgId: String(i),
        state: "ok",
        standing: "active",
        inProgress: tasks,
        done: tasks.toReversed(),
        hidden: i % 3,
      };
    });
    const data = { workspaces, generatedAt: "2026-01-03T00:00:00Z" };
    for (const tab of ["done", "inProgress"] as const) {
      const { rows, hidden } = activityView(data, tab, []);
      const input = workspaces.flatMap((w) => w[tab]);
      expect(rows.map((r) => r.task)).toEqual(input.toSorted((a, b) => +new Date(b.at) - +new Date(a.at)));
      expect(hidden).toEqual(tab === "done" ? [] : workspaces.filter((w) => w.hidden > 0));
    }
  });
});

// c37e0050ad. The third argument caps visible names even if only part of the list was fetched.
test("list limits and totals are independent", () => {
  for (let n = 0; n <= 8; n++)
    for (const max of [2, 3, 4])
      for (const total of [n, n + 1, n + 5]) {
        const names = Array.from({ length: n }, (_, i) => String(i));
        const rest = total - Math.min(max, n);
        const expected = names.filter((_, i) => i < max);
        if (rest) expected.push(`+${rest}`);
        expect(namesText(t, names, max, total)).toBe(expected.join("|"));
        if (n === total) expect(namesText(t, names, max)).toBe(expected.join("|"));
      }
});
