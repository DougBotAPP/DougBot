const { withAppBuildGradle } = require("expo/config-plugins");

const TASKS = `
def firebaseAapt2 = androidComponents.sdkComponents.aapt2
[assembleRelease: 'apk/release/app-release.apk', bundleRelease: 'bundle/release/app-release.aab'].each { buildTask, artifact ->
    tasks.register(buildTask + 'WithFirebase', Exec) {
        dependsOn(buildTask)
        commandLine 'node', '../../scripts/android-firebase.js', 'build/outputs/' + artifact, firebaseAapt2.get().executable.get().asFile
    }
}
`;

module.exports = (config) =>
  withAppBuildGradle(config, (cfg) => {
    if (cfg.modResults.language !== "groovy") throw new Error("with-android-firebase: expected a Groovy build.gradle");
    if (!cfg.modResults.contents.includes(TASKS)) cfg.modResults.contents += TASKS;
    return cfg;
  });
