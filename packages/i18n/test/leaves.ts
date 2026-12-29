import type { LocaleStrings } from "../src/plurals";

/** Every leaf key ("chat.work.steps_one") and its value. */
export function leaves(obj: LocaleStrings, prefix?: string): [string, string][];
export function leaves(obj: unknown, prefix?: string): [string, unknown][];
export function leaves(obj: unknown, prefix = "") {
  const result: [string, unknown][] = [];
  function visit(node: unknown, parent: string) {
    if (node === null || typeof node !== "object") result.push([parent, node]);
    else for (const [k, v] of Object.entries(node)) visit(v, parent ? `${parent}.${k}` : k);
  }
  visit(obj, prefix);
  return result;
}

export const leafKeys = (tree: object) => leaves(tree).map(([key]) => key);

/** Resolve a dotted key without treating a missing translation as English. */
export const at = (tree: unknown, key: string) =>
  key
    .split(".")
    .reduce<unknown>(
      (n, k) => (n && typeof n === "object" && Object.hasOwn(n, k) ? (n as Record<string, unknown>)[k] : undefined),
      tree,
    );
