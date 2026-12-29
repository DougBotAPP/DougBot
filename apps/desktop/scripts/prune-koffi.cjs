// electron-builder afterPack hook: prunes non-target koffi native binaries and dead C/C++ build sources
// from app.asar.unpacked so each OS/arch installer only ships the native binding it can actually load.
const fs = require("node:fs");
const path = require("node:path");

/** Maps electron-builder Arch enum values (or string names) to koffi package architecture suffixes. */
function targetArches(arch) {
  if (arch === 0 || arch === "ia32") return ["ia32"];
  if (arch === 1 || arch === "x64") return ["x64"];
  if (arch === 2 || arch === "armv7l" || arch === "arm") return ["arm"];
  if (arch === 3 || arch === "arm64") return ["arm64"];
  if (arch === 4 || arch === "universal") return ["arm64", "x64"];
  return null;
}

/** Maps electron-builder electronPlatformName to koffi package platform prefix. */
function targetPlatform(electronPlatformName) {
  if (electronPlatformName === "darwin" || electronPlatformName === "mas") return "darwin";
  if (electronPlatformName === "win32") return "win32";
  if (electronPlatformName === "linux") return "linux";
  return null;
}

function resolveUnpackedNodeModules(context) {
  const { appOutDir, electronPlatformName, packager } = context;
  if (electronPlatformName === "darwin" || electronPlatformName === "mas") {
    const product = packager?.appInfo?.productFilename;
    if (product) {
      const direct = path.join(
        appOutDir,
        `${product}.app`,
        "Contents",
        "Resources",
        "app.asar.unpacked",
        "node_modules",
      );
      if (fs.existsSync(direct)) return direct;
    }
    if (fs.existsSync(appOutDir)) {
      for (const entry of fs.readdirSync(appOutDir)) {
        if (!entry.endsWith(".app")) continue;
        const candidate = path.join(appOutDir, entry, "Contents", "Resources", "app.asar.unpacked", "node_modules");
        if (fs.existsSync(candidate)) return candidate;
      }
    }
    return null;
  }
  const candidate = path.join(appOutDir, "resources", "app.asar.unpacked", "node_modules");
  return fs.existsSync(candidate) ? candidate : null;
}

const DEAD_KOFFI_PATHS = [
  "lib",
  "vendor",
  "doc",
  path.join("src", "koffi", "src", "abi"),
  path.join("src", "koffi", "CMakeLists.txt"),
  "cnoke.cjs",
  "CHANGELOG.md",
  "index.d.ts",
];

const DEAD_SRC_EXTENSIONS = /\.(?:cc|hh|inc|def|S|asm)$/;

function pruneKoffiUnpacked(nodeModulesDir, platform, arches) {
  const removed = [];
  const keepKoromix = new Set(arches.map((a) => `koffi-${platform}-${a}`));
  const koromixDir = path.join(nodeModulesDir, "@koromix");
  if (fs.existsSync(koromixDir)) {
    for (const entry of fs.readdirSync(koromixDir)) {
      if (!entry.startsWith("koffi-") || keepKoromix.has(entry)) continue;
      const full = path.join(koromixDir, entry);
      fs.rmSync(full, { recursive: true, force: true });
      removed.push(`@koromix/${entry}`);
    }
  }
  const koffiDir = path.join(nodeModulesDir, "koffi");
  if (fs.existsSync(koffiDir)) {
    for (const rel of DEAD_KOFFI_PATHS) {
      const full = path.join(koffiDir, rel);
      if (fs.existsSync(full)) {
        fs.rmSync(full, { recursive: true, force: true });
        removed.push(`koffi/${rel}`);
      }
    }
    // Keep runtime JS modules inside src/koffi/src (static.cjs, static.js); prune only native C/C++/asm sources.
    const koffiSrcDir = path.join(koffiDir, "src", "koffi", "src");
    if (fs.existsSync(koffiSrcDir)) {
      for (const entry of fs.readdirSync(koffiSrcDir)) {
        if (!DEAD_SRC_EXTENSIONS.test(entry)) continue;
        fs.rmSync(path.join(koffiSrcDir, entry), { force: true });
        removed.push(`koffi/src/koffi/src/${entry}`);
      }
    }
    const buildDir = path.join(koffiDir, "build", "koffi");
    if (fs.existsSync(buildDir)) {
      const keepBuild = new Set(arches.map((a) => `${platform}_${a}`));
      for (const entry of fs.readdirSync(buildDir)) {
        if (keepBuild.has(entry)) continue;
        const full = path.join(buildDir, entry);
        fs.rmSync(full, { recursive: true, force: true });
        removed.push(`koffi/build/koffi/${entry}`);
      }
    }
  }
  return removed;
}

async function afterPack(context) {
  const platform = targetPlatform(context?.electronPlatformName);
  const arches = targetArches(context?.arch);
  if (!platform || !arches) return [];
  const nodeModulesDir = resolveUnpackedNodeModules(context);
  if (!nodeModulesDir) return [];
  return pruneKoffiUnpacked(nodeModulesDir, platform, arches);
}

module.exports = afterPack;
module.exports.pruneKoffiUnpacked = pruneKoffiUnpacked;
module.exports.targetPlatform = targetPlatform;
module.exports.targetArches = targetArches;
