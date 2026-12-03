/**
 * Expo config plugin: the App Intents "Falar com o agente" and "Ditar para o agente" in the app's own target
 * (docs/adr/doug-0126-talk-from-the-button.md). Apple reads the intents' and App Shortcuts' metadata from the app's
 * binary, and a static pod's is not extracted, so the Swift can't be an Expo module's. With or without the widget
 * extension (`DOUGBOT_APPLE_TARGETS`): the Action Button, Siri and Shortcuts need none.
 * - The intents and their strings come from targets/live-activity, whose extension compiles the same files.
 * - AppShortcuts.xcstrings (Siri's phrases, every language) and the provider are the app's alone.
 */
const fs = require("node:fs");
const path = require("node:path");
const { IOSConfig, withDangerousMod, withXcodeProject } = require("expo/config-plugins");

const SOURCES = [
  "targets/live-activity/DougTalkIntents.swift",
  "targets/live-activity/DougCallIntents.swift",
  "plugins/talk-shortcuts/DougTalkShortcuts.swift",
];
const STRINGS = ["targets/live-activity/DougTalk.xcstrings", "plugins/talk-shortcuts/AppShortcuts.xcstrings"];
const CATALOG = "text.json.xcstrings";

function withTalkShortcuts(config) {
  const copied = withDangerousMod(config, [
    "ios",
    async (c) => {
      const { projectRoot, platformProjectRoot, projectName } = c.modRequest;
      for (const file of [...SOURCES, ...STRINGS])
        fs.copyFileSync(path.join(projectRoot, file), path.join(platformProjectRoot, projectName, path.basename(file)));
      return c;
    },
  ]);
  return withXcodeProject(copied, (c) => {
    const project = c.modResults;
    const { projectName, projectRoot } = c.modRequest;
    const { addBuildSourceFileToGroup, addResourceFileToGroup } = IOSConfig.XcodeUtils;
    const at = (file) => `${projectName}/${path.basename(file)}`;
    for (const file of SOURCES)
      addBuildSourceFileToGroup({ filepath: at(file), groupName: projectName, project, verbose: false });
    for (const file of STRINGS)
      addResourceFileToGroup({
        filepath: at(file),
        groupName: projectName,
        project,
        isBuildFile: true,
        verbose: false,
      });
    // The library doesn't know string catalogs: as "unknown" Xcode would copy them instead of compiling them.
    const names = new Set(STRINGS.map((file) => path.basename(file)));
    const refs = project.pbxFileReferenceSection();
    for (const ref of Object.values(refs)) {
      if (typeof ref !== "object" || !names.has(path.basename(String(ref.path ?? "").replace(/"/g, "")))) continue;
      ref.lastKnownFileType = CATALOG;
      delete ref.explicitFileType;
    }
    for (const language of languagesOf(projectRoot)) project.addKnownRegion(language);
    return c;
  });
}

/** The languages the strings are in. */
function languagesOf(projectRoot) {
  const catalog = JSON.parse(fs.readFileSync(path.join(projectRoot, STRINGS[0]), "utf8"));
  const [first] = Object.values(catalog.strings);
  return Object.keys(first.localizations);
}

module.exports = withTalkShortcuts;
module.exports.SOURCES = SOURCES;
module.exports.STRINGS = STRINGS;
