type Tree = Record<string, unknown>;

const isTree = (v: unknown): v is Tree => typeof v === "object" && v !== null && !Array.isArray(v);

export type DeepMerge<A, B> = A extends object
  ? B extends object
    ? {
        [K in keyof A | keyof B]: K extends keyof B
          ? K extends keyof A
            ? DeepMerge<A[K], B[K]>
            : B[K]
          : K extends keyof A
            ? A[K]
            : never;
      }
    : B
  : B;

/**
 * Deep merge of string trees: `b` wins on the same leaf, nested objects merge (a language over English). Arrays and
 * functions are leaves.
 */
export function deepMerge<T extends object>(a: T, b: object): T {
  const out: Tree = { ...(a as Tree) };
  for (const [k, v] of Object.entries(b)) {
    const prev = out[k];
    out[k] = isTree(v) && isTree(prev) ? deepMerge(prev, v) : v;
  }
  return out as T;
}

/** Recursive merge combining split boot and rest translation trees with intersected result types. */
export function mergeLocaleTrees<A extends object, B extends object>(a: A, b: B): DeepMerge<A, B> {
  return deepMerge(a as unknown as Tree, b) as unknown as DeepMerge<A, B>;
}

const PLURAL_SUFFIX = /_(?:zero|one|two|few|many|other)$/;

/**
 * Partitions a locale tree against a boot `shape` (`enBoot`): `"boot"` keeps keys in `shape` plus sibling plural
 * forms of boot leaves (e.g., `_few`/`_many` in Slavic locales), and `"rest"` keeps the disjoint complement so
 * `deepMerge(boot, rest)` matches `source`.
 */
export function sliceLocaleTree<T extends object>(source: T, shape: object, part: "boot" | "rest"): T {
  const src = source as Tree;
  const shp = shape as Tree;
  let bootPluralBases: Set<string> | null = null;
  for (const [k, v] of Object.entries(shp)) {
    if (!isTree(v)) {
      const m = PLURAL_SUFFIX.exec(k);
      if (m) {
        bootPluralBases ??= new Set();
        bootPluralBases.add(k.slice(0, -m[0].length));
      }
    }
  }
  const out: Tree = {};
  for (const [k, v] of Object.entries(src)) {
    const hasShape = Object.hasOwn(shp, k);
    const shapeVal = hasShape ? shp[k] : undefined;
    if (isTree(v)) {
      if (isTree(shapeVal)) {
        const sub = sliceLocaleTree(v, shapeVal, part);
        if (Object.keys(sub).length > 0) out[k] = sub;
      } else if ((part === "boot") === hasShape) {
        out[k] = v;
      }
    } else {
      const m = PLURAL_SUFFIX.exec(k);
      const inBoot = hasShape || Boolean(m && bootPluralBases?.has(k.slice(0, -m[0].length)));
      if ((part === "boot") === inBoot) out[k] = v;
    }
  }
  return out as T;
}
