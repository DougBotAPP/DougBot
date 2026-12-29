import { expect, test } from "bun:test";
import { PLAN_USAGE_LIMITS, type PlanUsage, parsePlanUsage } from "@dougbot/adapters/machine-protocol";
import { modelQuota, planBinding, planState, planSummaryWindows, usageForModel } from "@dougbot/ui/plan-state";
import { ClaudeStreamParser } from "../../runner/brain";
import { antigravityUsage, resetFromWords, resetIso, withRateLimit } from "../../runner/plan-usage";

const now = Date.parse("2030-01-01T00:00:00Z");
const at = new Date(now).toISOString();
const hour = 3600000;
const read = (text: string) => antigravityUsage(text, "probe", now);
const report = (groups: unknown[]) =>
  JSON.stringify({ status: "SUCCESS", command: { name: "usage", data: { groups } } });
const formats = (names: string[], left: number) => [
  names.map((name) => `${name}\tWeekly Limit Remaining\t${left}%\t1970-01-01T00:00:00Z`).join("\n"),
  names.map((name) => `${name}\nWeekly Limit Used: ${100 - left}%`).join("\n"),
  report(names.map((name) => ({ name, buckets: [{ window: "weekly", remaining_fraction: left / 100 }] }))),
];

test("4550931ea3, 614a25775d — named Gemini windows survive any group order and the wire cap", () => {
  for (const size of [1, 2, 7, 8, 9, 13])
    for (let pos = 0; pos < size; pos++)
      for (const left of [0, 1, 77, 100]) {
        const names = Array.from({ length: size }, (_, i) => (i === pos ? "Gemini Models" : `Pool ${i}`));
        for (const text of formats(names, left)) {
          const usage = read(text);
          if (!usage) throw Error("missing reading");
          expect(usage?.windows.length).toBe(Math.min(size, PLAN_USAGE_LIMITS.windows));
          expect(usage?.windows.filter((w) => w.kind !== "other")).toEqual([
            { kind: "seven_day", usedPercent: 100 - left },
          ]);
          expect(parsePlanUsage(usage)).toEqual(usage);
        }
      }
});

test("ef8a1cb305 — model pool labels retain their duration through the wire even at the length limit", () => {
  for (const length of [1, 32, 36, 37, 40, 52])
    for (const duration of ["5h", "7d"]) {
      const name = "A".repeat(length);
      const w = parsePlanUsage(read(`${name}\t${duration === "5h" ? "Five Hour" : "Weekly"} Limit\t75%`))?.windows[0];
      if (!w) throw Error("missing quota");
      expect(w.label?.length).toBeLessThanOrEqual(PLAN_USAGE_LIMITS.label);
      expect(modelQuota(w)?.kind).toBe(duration === "5h" ? "five_hour" : "seven_day");
    }
});

test("a missing or disabled panel reading never borrows the next quota's percentage", () => {
  for (const missing of ["", " disabled", " unavailable"])
    for (const other of ["0%", "39%", "100%"]) {
      const text = `Gemini Models\nWeekly Limit${missing}\nFive Hour Limit Used: ${other}`;
      expect(read(text)?.windows).toEqual([{ kind: "five_hour", usedPercent: Number.parseInt(other, 10) }]);
    }
});

test("a reset outside the Date range cannot throw or discard a valid percentage", () => {
  for (const bad of [0, -1, Number.MAX_VALUE, 8640000000000001, Infinity, NaN, "1970-01-01T00:00:00Z", "0"]) {
    expect(resetIso(bad)).toBeUndefined();
    expect(
      withRateLimit(undefined, { rateLimitType: "five_hour", utilization: 0.5, resetsAt: bad }, now)?.windows,
    ).toEqual([{ kind: "five_hour", usedPercent: 50 }]);
  }
  for (const word of ["minutes", "hours", "days"])
    expect(resetFromWords(`resets in ${"9".repeat(90)} ${word}`, now)).toBeUndefined();
});

test("a five-hour model pool with no reset never pauses work beyond its own lifetime", () => {
  for (const [suffix, life] of [
    ["5h", 5 * hour],
    ["7d", 7 * 24 * hour],
  ] as const)
    for (const model of ["gpt-5", "claude-opus"]) {
      for (const age of [0, life - 1, life, life + 1])
        for (const reset of [undefined, now + age - 1, now + age + 1]) {
          const usage = {
            at,
            windows: [
              { kind: "five_hour", usedPercent: 83, resetsAt: new Date(now + age + hour).toISOString() },
              {
                kind: "other",
                label: `Claude and GPT models · ${suffix}`,
                usedPercent: 100,
                resetsAt: reset === undefined ? undefined : new Date(reset).toISOString(),
              },
            ],
          };
          const expected = (reset === undefined ? age < life : now + age < reset) ? 100 : undefined;
          expect(planBinding(usage, { model, now: now + age })?.used).toBe(expected);
          const scoped = usageForModel(usage, "antigravity", model);
          expect(planBinding(scoped, { model, now: now + age })?.used).toBe(expected);
          expect(planState(usage, now + age).used).toBe(83);
        }
    }
});

test("8b88406aa0 — a turn without its own utilization updates both unified windows and keeps probe-only readings", () => {
  for (const five of [0, 0.5, 1, 87])
    for (const week of [0, 0.2, 1, 95])
      for (const key of ["seven_day", "seven_day_overage_included"]) {
        const prev: PlanUsage = {
          source: "probe",
          at,
          windows: [
            { kind: "other", label: "Fable", usedPercent: 34 },
            { kind: "five_hour", usedPercent: 2 },
            { kind: "seven_day", usedPercent: 6 },
          ],
        };
        const info = {
          status: "allowed",
          unifiedWindows: { five_hour: { utilization: five }, [key]: { utilization: week } },
        };
        const next = withRateLimit(prev, info, now);
        expect(next?.windows).toEqual([
          { kind: "other", label: "Fable", usedPercent: 34 },
          { kind: "five_hour", usedPercent: five <= 1 ? five * 100 : five },
          { kind: "seven_day", usedPercent: week <= 1 ? week * 100 : week },
        ]);
        expect(withRateLimit(next ?? undefined, info, now)).toEqual(next);
      }
});

test("6a12dd4f36, d035999cfc — session occupancy includes cached reads and writes exactly once per call", () => {
  const parser = new ClaudeStreamParser();
  for (const input of [0, 27, 60000])
    for (const read of [0, 15000, 80000])
      for (const write of [0, 1, 48000]) {
        parser.beginTurn();
        const usage = { input_tokens: input, cache_read_input_tokens: read, cache_creation_input_tokens: write };
        for (const [id, u] of [
          ["first", usage],
          ["first", usage],
          ["last", { input_tokens: 20 }],
        ] as const)
          parser.push(
            JSON.stringify({ type: "assistant", parent_tool_use_id: null, message: { id, content: [], usage: u } }),
          );
        const result = parser.push(
          JSON.stringify({
            type: "result",
            subtype: "success",
            is_error: false,
            result: "ok",
            usage: { ...usage, output_tokens: 1 },
          }),
        );
        expect(result.events.find((e) => e.type === "usage")).toMatchObject({
          maxUncached: Math.max(input, 20),
          maxContext: Math.max(input + read + write, 20),
          lastContextTokens: 20,
        });
      }
});

test("the two account quotas keep their relative positions among the first six model quotas", () => {
  for (let first = 0; first < 11; first++)
    for (let second = first + 1; second < 12; second++) {
      const rows = Array.from({ length: 12 }, (_, i) => ({
        name: i === first || i === second ? "Gemini Models" : `Other ${i}`,
        window: i === first ? "5h" : "weekly",
        i,
      }));
      const expected = rows
        .filter((r) => r.name !== "Gemini Models")
        .slice(0, 6)
        .map((r) => r.i)
        .concat(first, second)
        .sort((a, b) => a - b);
      const usage = read(
        report(rows.map(({ name, window, i }) => ({ name, buckets: [{ window, remaining_fraction: 1 - i / 100 }] }))),
      );
      expect(usage?.windows.map((w) => w.usedPercent)).toEqual(expected);
    }
});

test("model labels can be reused across changing percentages, reset times and returned group edits", () => {
  const w = { kind: "other", label: "Claude and GPT models · 5h", usedPercent: 100 };
  const result = modelQuota(w);
  if (!result) throw new Error("group");
  result.kind = "seven_day";
  for (let i = 0; i < 270; i++) {
    w.label = `Group ${i} · 7d`;
    expect(modelQuota(w)?.group).toBe(`Group ${i}`);
  }
  w.label = "Claude and GPT models · 5h";
  for (const usedPercent of [99, 0, 81, 1]) {
    w.usedPercent = usedPercent;
    expect(modelQuota(w)?.kind).toBe("five_hour");
    expect(planBinding({ at, windows: [w] }, { now, model: "gpt-5" })?.used).toBe(usedPercent);
  }
});

test("a summary expires weekly variants together while preserving unknown provider windows", () => {
  for (const kind of [
    "constructor",
    "toString",
    "__proto__",
    "future",
    "seven_day",
    "seven_day_future",
    "seven_day_sonnet",
  ])
    for (const age of [1, 168 * hour - 1, 168 * hour, 169 * hour]) {
      const windows = [{ kind, usedPercent: 99 }];
      expect(planSummaryWindows({ at, windows }, now + age).length).toBe(
        kind.startsWith("seven_day") && age >= 168 * hour ? 0 : 1,
      );
    }
});
