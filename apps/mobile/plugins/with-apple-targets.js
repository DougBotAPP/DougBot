/**
 * Expo config plugin: applies only the named `@bacons/apple-targets` folders in order through a single base-mod
 * registration. Calling `@bacons/apple-targets` more than once fails Expo's mod compiler (`INVALID_MOD_ORDER`) because
 * each run installs a duplicate `xcodeProjectBeta2` base-mod provider, and reversing the registration order makes
 * Expo's LIFO mod chain create `watch` before `watch-widget` embeds inside it.
 */
const fs = require("node:fs");
const path = require("node:path");

const TARGET_CONFIG_FILES = ["expo-target.config.js", "expo-target.config.json"];

let appleTargetsModules = null;

function loadAppleTargetsModules() {
  if (appleTargetsModules) return appleTargetsModules;
  const { withXcodeProjectBetaBaseMod } = require("@bacons/apple-targets/build/with-bacons-xcode");
  const { withPodTargetExtension } = require("@bacons/apple-targets/build/with-pod-target-extension");
  const withWidgetModule = require("@bacons/apple-targets/build/with-widget");
  appleTargetsModules = {
    withXcodeProjectBetaBaseMod,
    withPodTargetExtension,
    withWidget: withWidgetModule.default || withWidgetModule,
  };
  return appleTargetsModules;
}

function resolveTargetConfig(targetDir) {
  for (let i = 0; i < TARGET_CONFIG_FILES.length; i++) {
    const full = path.join(targetDir, TARGET_CONFIG_FILES[i]);
    if (fs.existsSync(full)) return full;
  }
  throw new Error(`[with-apple-targets] Missing expo-target.config.{js,json} in ${targetDir}`);
}

function withAppleTargets(config, props = {}) {
  const targets = Array.isArray(props.targets) ? props.targets : [];
  if (targets.length === 0) return config;

  const { withWidget, withPodTargetExtension, withXcodeProjectBetaBaseMod } = loadAppleTargetsModules();
  const root = props.root ?? "./targets";
  const projectRoot = config._internal?.projectRoot ?? process.cwd();
  const targetsRoot = path.join(projectRoot, root);
  if (!config.ios?.bundleIdentifier) {
    config.ios = { ...config.ios, bundleIdentifier: `com.example.${config.slug}` };
  }
  const appleTeamId = props.appleTeamId ?? config.ios?.appleTeamId;
  const resolvedConfigs = new Map();

  // `@expo/config-plugins` runs chained `withMod` actions LIFO, so reverse registration executes `targets` in order.
  for (let i = targets.length - 1; i >= 0; i--) {
    const name = targets[i];
    const targetDir = path.join(targetsRoot, name);
    let configPath = resolvedConfigs.get(targetDir);
    if (!configPath) {
      configPath = resolveTargetConfig(targetDir);
      resolvedConfigs.set(targetDir, configPath);
    }
    const loaded = require(configPath);
    const evaluated = typeof loaded === "function" ? loaded(config) : loaded;
    if (!evaluated || typeof evaluated !== "object" || !evaluated.type) {
      throw new Error(`[with-apple-targets] Invalid target config in ${configPath}`);
    }
    config = withWidget(config, {
      appleTeamId,
      ...evaluated,
      directory: path.relative(projectRoot, targetDir),
      configPath,
    });
  }

  config = withPodTargetExtension(config);
  config = withXcodeProjectBetaBaseMod(config);
  return config;
}

module.exports = withAppleTargets;
module.exports.resolveTargetConfig = resolveTargetConfig;
