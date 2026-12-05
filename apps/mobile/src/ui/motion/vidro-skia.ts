import { Skia } from "@shopify/react-native-skia";

type RuntimeEffect = ReturnType<typeof Skia.RuntimeEffect.Make>;

const effectCache = new Map<string, RuntimeEffect>();

/**
 * Lazily compiles and caches a Skia RuntimeEffect by key once per process.
 * Returns null if compilation is unsupported or fails so UI callers degrade cleanly.
 */
export function getVidroEffect(key: string, source: string): RuntimeEffect {
  if (effectCache.has(key)) return effectCache.get(key) ?? null;
  let compiled: RuntimeEffect = null;
  try {
    compiled = Skia.RuntimeEffect.Make(source);
  } catch {
    compiled = null;
  }
  effectCache.set(key, compiled);
  return compiled;
}
