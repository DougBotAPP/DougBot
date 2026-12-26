const path = require("node:path");

/**
 * What makes two builds the same to an update over the air (docs/adr/doug-0247-updates-over-the-air.md): everything
 * native, and nothing that only differs between the machine that publishes and the one that built. Read by
 * `runtimeVersion: { policy: "fingerprint" }` in both places, so the two must come to the same number.
 */

// Firebase's client file is a secret file of the build's environment: only the build has it, at a path of its own.
const firebase = process.env.GOOGLE_SERVICES_JSON;

/** @type {import('expo/fingerprint').Config} */
module.exports = {
  sourceSkips: [
    // The store's version and build numbers: the same native code under a new number takes the same updates.
    "ExpoConfigVersions",
    "ExpoConfigRuntimeVersionIfString",
    "PackageJsonScriptsAll",
    "GitIgnore",
    "EasJson",
    "Easignore",
    "AutolinkingConfigPaths",
  ],
  // Native code the config alone doesn't name: the widgets' and the watch's Swift, what our plugins copy into the
  // projects, and the patches on native packages, which live at the repository's root.
  extraSources: ["targets", "plugins", "../../patches"].map((filePath) => ({
    type: "dir",
    filePath,
    reasons: ["dougbot-native"],
  })),
  ignorePaths: [
    // Prebuild writes the widgets' colors again from their expo-target.config, which is counted.
    "targets/*/Assets.xcassets/*.colorset/**/*",
    ...(firebase ? [path.relative(__dirname, path.resolve(__dirname, firebase))] : []),
  ],
  // The Apple team is given by whoever builds (`APPLE_TEAM_ID`) and changes nothing the JavaScript can call.
  fileHookTransform: (source, chunk) => {
    if (source.type !== "contents" || source.id !== "expoConfig" || !chunk) return chunk;
    const config = JSON.parse(chunk.toString());
    delete config.ios?.appleTeamId;
    return JSON.stringify(config);
  },
};
