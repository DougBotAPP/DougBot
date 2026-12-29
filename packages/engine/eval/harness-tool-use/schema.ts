import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

export const profiles = ["typical-computer", "doug-right-hand", "coder", "no-computer"] as const;
const word = z.string().trim().min(1);
const name = z.string().regex(/^[\w-]{1,64}$/);
const bound = z.int().nonnegative();
const pattern = word.refine((value) => {
  if (!value.startsWith("re:")) return value !== "~";
  try {
    new RegExp(value.slice(3), "iu");
    return value.length > 3;
  } catch {
    return false;
  }
}, "Empty matcher or invalid regular expression");
const matcher = z.union([
  pattern.refine((s) => !/^(?:>=|<=)/.test(s) || /^(?:>=|<=)-?\d+(?:\.\d+)?$/.test(s)),
  z.number(),
  z.boolean(),
  z.null(),
]);
const call = z.union([
  name,
  z.strictObject({
    name,
    args: z.record(z.string().regex(/^[^.]+(?:\.[^.]+)*$/), matcher).optional(),
  }),
]);
export type CallPattern = z.infer<typeof call>;

export const HarnessEvalCase = z
  .strictObject({
    id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
    kind: z.enum(["bad", "guard", "control"]),
    experience: word,
    source: word,
    profile: z.enum(profiles),
    setup: z.strictObject({
      prompt: word,
      priorTurns: z
        .array(z.strictObject({ role: z.enum(["user", "assistant"]), content: word }))
        .refine(
          (turns) => turns.length % 2 === 0 && turns.every((t, i) => t.role === (i % 2 ? "assistant" : "user")),
          "Expected user/assistant pairs",
        )
        .default([]),
      world: z
        .strictObject({
          approvals: z.enum(["risky", "never"]).default("risky"),
          channel: word.optional(),
        })
        .prefault({}),
      mocks: z
        .record(
          name,
          z.strictObject({
            input: z.record(z.string(), z.json()),
            result: word,
            isError: z.boolean().optional(),
          }),
        )
        .default({}),
      nativeTools: z.enum(["computer", "none"]).optional(),
    }),
    expect: z
      .strictObject({
        calls: z.array(call).default([]),
        callsMustNot: z.array(call).default([]),
        order: z.array(call).default([]),
        maxCalls: bound.optional(),
        maxSteps: z.int().min(1).max(32).default(8),
        textMust: z.array(pattern).default([]),
        textMustNot: z.array(pattern).default([]),
        finalTextMust: z.array(pattern).default([]),
        maxSystemBytes: bound.optional(),
        maxToolsBytes: bound.optional(),
      })
      .refine(
        (e) =>
          e.calls.length +
            e.callsMustNot.length +
            e.order.length +
            e.textMust.length +
            e.textMustNot.length +
            e.finalTextMust.length >
            0 || e.maxCalls !== undefined,
        "Missing behavioral assertion",
      ),
  })
  .refine((c) => c.profile !== "no-computer" || c.setup.nativeTools !== "computer", "No computer in this profile");
export type HarnessEvalCase = z.infer<typeof HarnessEvalCase>;

export function loadCases(directory = join(import.meta.dir, "cases")) {
  const cases: HarnessEvalCase[] = [];
  const ids = new Set<string>();
  for (const file of readdirSync(directory)
    .filter((f) => f.endsWith(".ndjson"))
    .sort()) {
    for (const [i, line] of readFileSync(join(directory, file), "utf8").split("\n").entries()) {
      if (!line.trim()) continue;
      try {
        const c = HarnessEvalCase.parse(JSON.parse(line));
        if (ids.has(c.id)) throw new Error(`Duplicate id ${c.id}`);
        ids.add(c.id);
        cases.push(c);
      } catch (error) {
        throw new Error(`${file}:${i + 1} ${error}`);
      }
    }
  }
  if (!cases.length) throw new Error("No harness cases found");
  return cases;
}
