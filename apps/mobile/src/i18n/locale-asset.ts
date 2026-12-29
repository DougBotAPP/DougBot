import type { LocaleStrings } from "@dougbot/i18n/plurals";

/**
 * What `require(".../locales/<code>.json")` yields:
 * - Bun unit tests: the parsed JSON object directly.
 * - Metro native builds (iOS/Android): a numeric Metro asset ID registered via `AssetRegistry`.
 * - Metro web builds (harness / export): a URL string or virtual asset descriptor `{ uri }`.
 */
export type LocaleAssetModule = LocaleStrings | number | string | { uri: string };

export interface LocaleAssetRuntime {
  fromModule(id: number): { localUri: string | null; uri: string; downloadAsync(): Promise<unknown> };
  readFileSync(uri: string): string;
  readFile(uri: string): Promise<string>;
  fetch: typeof fetch;
}

function isVirtualAsset(value: unknown): value is { uri: string } {
  return typeof value === "object" && value !== null && typeof (value as { uri?: unknown }).uri === "string";
}

/** True when `value` is already a parsed translation tree rather than a Metro asset handle. */
export function isLocaleStrings(value: unknown): value is LocaleStrings {
  return typeof value === "object" && value !== null && !isVirtualAsset(value);
}

function defaultNativeRuntime(): LocaleAssetRuntime {
  // Loaded lazily inside the numeric Metro asset branch so Bun unit tests (which receive parsed JSON objects)
  // never execute React Native / Expo native module imports.
  const { Asset } = require("expo-asset") as {
    Asset: {
      fromModule(id: number): { localUri: string | null; uri: string; downloadAsync(): Promise<unknown> };
    };
  };
  const { File } = require("expo-file-system") as {
    File: new (uri: string) => { text(): Promise<string>; textSync(): string };
  };
  return {
    fromModule: (id) => Asset.fromModule(id),
    readFileSync: (uri) => new File(uri).textSync(),
    readFile: (uri) => new File(uri).text(),
    fetch,
  };
}

/**
 * Synchronously reads a locale asset when it is already an in-memory object (Bun tests / inline TS locales) or
 * already unpacked to a local `file://` URI on disk (`expo-updates` / embedded iOS asset). Returns `null` when
 * async asset unpacking (`downloadAsync`) or web `fetch()` is required.
 */
export function readLocaleAssetSync(
  mod: LocaleAssetModule,
  runtime?: Partial<LocaleAssetRuntime>,
): LocaleStrings | null {
  if (isLocaleStrings(mod)) return mod;
  if (typeof mod === "number") {
    try {
      const fromModule = runtime?.fromModule ?? defaultNativeRuntime().fromModule;
      const readFileSync = runtime?.readFileSync ?? defaultNativeRuntime().readFileSync;
      const asset = fromModule(mod);
      if (asset.localUri?.startsWith("file://")) {
        return JSON.parse(readFileSync(asset.localUri)) as LocaleStrings;
      }
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Reads and parses a raw UTF-8 locale JSON asset off-bundle: 100% offline on iOS/Android via `expo-asset` +
 * `expo-file-system`, via `fetch()` on web, and direct passthrough in Bun tests.
 */
export async function readLocaleAsset(
  mod: LocaleAssetModule,
  runtime?: Partial<LocaleAssetRuntime>,
): Promise<LocaleStrings> {
  if (typeof mod === "number") {
    const rt: LocaleAssetRuntime =
      runtime?.fromModule && runtime.readFile
        ? {
            fromModule: runtime.fromModule,
            readFileSync: runtime.readFileSync ?? (() => ""),
            readFile: runtime.readFile,
            fetch: runtime.fetch ?? fetch,
          }
        : { ...defaultNativeRuntime(), ...runtime };
    const asset = rt.fromModule(mod);
    if (!asset.localUri) await asset.downloadAsync();
    const uri = asset.localUri ?? asset.uri;
    if (uri.startsWith("file://")) {
      return JSON.parse(await rt.readFile(uri)) as LocaleStrings;
    }
    const res = await rt.fetch(uri);
    if (!res.ok) throw new Error(`Failed to load locale asset (${res.status})`);
    return (await res.json()) as LocaleStrings;
  }
  if (typeof mod === "string" || isVirtualAsset(mod)) {
    const uri = typeof mod === "string" ? mod : mod.uri;
    const doFetch = runtime?.fetch ?? fetch;
    const res = await doFetch(uri);
    if (!res.ok) throw new Error(`Failed to load locale asset (${res.status})`);
    return (await res.json()) as LocaleStrings;
  }
  return mod;
}

export type LocaleResourceBundle = Record<string, Record<string, unknown>>;

/**
 * Race-safe locale switcher: tracks the latest requested locale with a monotonic sequence counter so an older
 * slow async asset load can still cache its bundle without overriding a newer locale choice.
 */
export function createLocaleSwitcher<Code extends string>(deps: {
  hasBundle(code: Code): boolean;
  addBundle(code: Code, bundle: LocaleResourceBundle): void;
  changeLanguage(code: Code): Promise<unknown>;
  loadSync(code: Code): LocaleResourceBundle | null;
  loadAsync(code: Code): Promise<LocaleResourceBundle>;
}): (code: Code) => Promise<void> {
  let seq = 0;
  return (code: Code) => {
    const ticket = ++seq;
    if (deps.hasBundle(code)) {
      return deps.changeLanguage(code).then(() => undefined);
    }
    const sync = deps.loadSync(code);
    if (sync) {
      deps.addBundle(code, sync);
      return deps.changeLanguage(code).then(() => undefined);
    }
    return deps
      .loadAsync(code)
      .then((bundle) => {
        deps.addBundle(code, bundle);
        if (ticket === seq) return deps.changeLanguage(code).then(() => undefined);
      })
      .catch(() => undefined);
  };
}
