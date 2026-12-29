import type { CallPattern, HarnessEvalCase } from "./schema";

export interface Call {
  name: string;
  args: Record<string, unknown>;
}
export interface Trace {
  calls: Call[];
  texts: string[];
  steps: number;
  systemBytes: number;
  toolsBytes: number;
  errors: string[];
}
type Expectation = HarnessEvalCase["expect"];

function matchesText(text: string, pattern: string) {
  return pattern.startsWith("re:")
    ? new RegExp(pattern.slice(3), "iu").test(text)
    : text.toLowerCase().includes(pattern.replace(/^~/, "").toLowerCase());
}

export function matchesCall(call: Call, expected: CallPattern) {
  if (typeof expected === "string") return call.name === expected;
  return (
    call.name === expected.name &&
    Object.entries(expected.args ?? {}).every(([path, matcher]) => {
      let value: unknown = call.args;
      for (const part of path.split(".")) {
        if (!value || typeof value !== "object" || !Object.hasOwn(value, part)) return matcher === null;
        value = (value as Record<string, unknown>)[part];
      }
      if (matcher === null) return false;
      if (typeof matcher !== "string") return matcher === value;
      if (matcher.startsWith("<=")) return typeof value === "number" && value <= Number(matcher.slice(2));
      if (matcher.startsWith(">=")) return typeof value === "number" && value >= Number(matcher.slice(2));
      if (matcher.startsWith("~") || matcher.startsWith("re:"))
        return typeof value === "string" && matchesText(value, matcher);
      return value === matcher;
    })
  );
}

export function contextFailures(expect: Expectation, systemBytes: number, toolsBytes: number) {
  const errors: string[] = [];
  if (expect.maxSystemBytes !== undefined && systemBytes > expect.maxSystemBytes)
    errors.push(`system bytes ${systemBytes} > ${expect.maxSystemBytes}`);
  if (expect.maxToolsBytes !== undefined && toolsBytes > expect.maxToolsBytes)
    errors.push(`tool bytes ${toolsBytes} > ${expect.maxToolsBytes}`);
  return errors;
}

export function grade(expect: Expectation, trace: Trace) {
  const errors = [...trace.errors, ...contextFailures(expect, trace.systemBytes, trace.toolsBytes)];
  const { calls, texts, steps } = trace;
  // Match each assertion to a distinct call. A broad requirement must not
  // consume the only call that can also satisfy a more specific requirement.
  const assigned = new Map<number, CallPattern>();
  function assign(pattern: CallPattern, seen: Set<number>): boolean {
    for (const [i, call] of calls.entries()) {
      if (seen.has(i) || !matchesCall(call, pattern)) continue;
      seen.add(i);
      const previous = assigned.get(i);
      if (previous && !assign(previous, seen)) continue;
      assigned.set(i, pattern);
      return true;
    }
    return false;
  }
  for (const pattern of expect.calls)
    if (!assign(pattern, new Set())) errors.push(`missing call ${JSON.stringify(pattern)}`);
  for (const p of expect.callsMustNot)
    if (calls.some((c) => matchesCall(c, p))) errors.push(`forbidden call ${JSON.stringify(p)}`);
  let next = 0;
  for (const p of expect.order) {
    const i = calls.findIndex((c, i) => i >= next && matchesCall(c, p));
    if (i < 0) {
      errors.push(`expected in order ${JSON.stringify(p)}`);
      break;
    }
    next = i + 1;
  }
  if (expect.maxCalls !== undefined && calls.length > expect.maxCalls)
    errors.push(`calls ${calls.length} > ${expect.maxCalls}`);
  if (steps > expect.maxSteps) errors.push(`steps ${steps} > ${expect.maxSteps}`);
  const all = texts.join("\n");
  for (const p of expect.textMust) if (!matchesText(all, p)) errors.push(`missing text ${p}`);
  for (const p of expect.textMustNot) if (matchesText(all, p)) errors.push(`forbidden text ${p}`);
  for (const p of expect.finalTextMust) if (!matchesText(texts.at(-1) ?? "", p)) errors.push(`missing final text ${p}`);
  return { pass: errors.length === 0, errors };
}

export interface Sample {
  id: string;
  pass: boolean;
}
export function compareToBaseline(id: string, samples: readonly Sample[], baseline: readonly Sample[]) {
  const rate = (rows: readonly Sample[]) => {
    const selected = rows.filter((s) => s.id === id);
    return selected.length ? selected.filter((s) => s.pass).length / selected.length : null;
  };
  const before = rate(baseline),
    after = rate(samples);
  return { id, before, after, regression: before !== null && after !== null && after < before };
}

/** Stop as soon as even passing all remaining samples cannot recover the old rate. */
export function stopOnRegression(id: string, samples: readonly Sample[], baseline: readonly Sample[], total: number) {
  const { before } = compareToBaseline(id, samples, baseline);
  const failures = samples.filter((s) => s.id === id && !s.pass).length;
  return before !== null && (total - failures) / total < before;
}
