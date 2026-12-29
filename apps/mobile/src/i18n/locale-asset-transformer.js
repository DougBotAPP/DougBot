/**
 * Metro transformer wrapper that keeps the 12 non-default locale JSON files out of the JavaScript bundle and
 * Hermes `.hbc` bytecode by emitting them as raw UTF-8 Expo static assets (`js/module/asset`), while leaving
 * every other `.json` file (such as `package.json` or inline data) on Metro's standard JSON module path.
 *
 * `en` and `pt-BR` stay TypeScript modules in the bundle so default locales load synchronously with zero I/O.
 */
const path = require("node:path");

const LOCALE_ASSET_CODES = ["es", "fr", "de", "it", "nl", "ja", "ko", "zh-Hans", "id", "tr", "pl", "ru"];

const LOCALE_ASSET_RE = new RegExp(
  `(?:^|/)(?:packages/i18n/src|apps/mobile/src/i18n|apps/mobile/src/features/i18n|src/i18n|src/features/i18n)/locales/(?:${LOCALE_ASSET_CODES.join("|")})\\.json$`,
);

/** Returns true only for the 36 non-default locale JSON files shipped as offline static assets. */
function isLocaleAssetFile(filename) {
  if (typeof filename !== "string") return false;
  return LOCALE_ASSET_RE.test(filename.replace(/\\/g, "/"));
}

/**
 * Resolves a Metro dev-server `/assets/...` or `/assets?unstable_path=...` URL to a local file path ONLY when
 * it targets one of the 36 non-default locale JSONs inside `workspaceRoot`. Returns `null` for everything else,
 * preventing any path traversal and keeping `json` out of Metro's global `assetExts`.
 */
function resolveLocaleAssetRequest(requestUrl, projectRoot, workspaceRoot) {
  if (typeof requestUrl !== "string" || !requestUrl.startsWith("/assets")) return null;
  let urlObj;
  try {
    urlObj = new URL(requestUrl, "resolve://");
  } catch {
    return null;
  }
  const decodedPath = urlObj.pathname
    .split("/")
    .map((segment) => {
      try {
        return decodeURIComponent(segment);
      } catch {
        return segment;
      }
    })
    .join("/");
  let assetPath = decodedPath.match(/^\/assets\/(.+)$/)?.[1] ?? null;
  if (!assetPath) {
    const unstable = urlObj.searchParams.get("unstable_path");
    if (unstable) assetPath = unstable.split("?")[0] ?? null;
  }
  if (!assetPath) return null;
  const normalizedWorkspace = path.resolve(workspaceRoot);
  const candidate = path.resolve(projectRoot, assetPath);
  if (candidate !== normalizedWorkspace && !candidate.startsWith(`${normalizedWorkspace}${path.sep}`)) return null;
  const rel = path.relative(normalizedWorkspace, candidate);
  return isLocaleAssetFile(rel) ? candidate : null;
}

let cachedExpoWorkers = null;
function loadExpoWorkers() {
  if (cachedExpoWorkers) return cachedExpoWorkers;
  const expoMetroConfigDir = path.dirname(require.resolve("expo/metro-config"));
  const defaultWorkerPath = require.resolve("@expo/metro-config/build/transform-worker/transform-worker", {
    paths: [expoMetroConfigDir],
  });
  const assetTransformerPath = path.join(path.dirname(defaultWorkerPath), "asset-transformer");
  cachedExpoWorkers = {
    defaultWorker: require(defaultWorkerPath),
    assetTransformer: require(assetTransformerPath),
  };
  return cachedExpoWorkers;
}

async function transform(config, projectRoot, filename, data, options) {
  const { defaultWorker, assetTransformer } = loadExpoWorkers();
  if (!isLocaleAssetFile(filename)) {
    return defaultWorker.transform(config, projectRoot, filename, data, options);
  }
  const assetArgs = {
    filename,
    options: {
      platform: options.platform,
      customTransformOptions: options.customTransformOptions,
      projectRoot,
      publicPath: config.publicPath,
    },
  };
  const { code, reactClientReference } = await assetTransformer.transformToSource(
    assetArgs,
    config.assetRegistryPath,
    config.assetPlugins,
  );
  // Delegate to Expo's standard JS transform using a `.js` suffix so `metro-transform-worker` compiles the
  // tiny `registerAsset(...)` wrapper instead of taking its `.json` branch, then tag the output as an asset
  // module so Expo's `getAssets()` exports and hashes the raw UTF-8 `.json` file automatically.
  const transformed = await defaultWorker.transform(config, projectRoot, `${filename}.js`, Buffer.from(code, "utf8"), {
    ...options,
    type: "module",
  });
  for (const out of transformed.output) {
    if (out.type === "js/module") {
      out.type = "js/module/asset";
      if (reactClientReference) {
        out.data = { ...out.data, reactClientReference };
      }
    }
  }
  return transformed;
}

function getCacheKey(config) {
  const { defaultWorker } = loadExpoWorkers();
  return `${defaultWorker.getCacheKey(config)}:locale-asset-v1`;
}

module.exports = {
  LOCALE_ASSET_CODES,
  isLocaleAssetFile,
  resolveLocaleAssetRequest,
  transform,
  getCacheKey,
  get InvalidRequireCallError() {
    return loadExpoWorkers().defaultWorker.InvalidRequireCallError;
  },
  get applyImportSupport() {
    return loadExpoWorkers().defaultWorker.applyImportSupport;
  },
  get collectDependenciesForShaking() {
    return loadExpoWorkers().defaultWorker.collectDependenciesForShaking;
  },
  get minifyCode() {
    return loadExpoWorkers().defaultWorker.minifyCode;
  },
};
