/**
 * Expo config plugin: the app's shortcuts on Android (a long press on its icon: Talk, Dictate), which the launcher,
 * Samsung's routines and key apps offer too. Their activity isn't exported (modules/talk-entry): the system opens it
 * for the app. A shortcuts file names the app's package, which each variant has its own, so it is written here; and
 * every launcher entry points at it, as any of the icons (./with-app-icons) may be the one on.
 * Listed before ./with-app-icons in app.config.ts: the last plugin's manifest change runs first.
 */
const fs = require("node:fs");
const path = require("node:path");
const { withAndroidManifest, withDangerousMod } = require("expo/config-plugins");

const LAUNCHER = "android.intent.category.LAUNCHER";
const META = "android.app.shortcuts";
const ACTIVITY = "app.dougbot.talkentry.TalkActivity";
const SHORTCUTS = [
  { id: "talk", icon: "mic", action: "app.dougbot.talkentry.VOICE" },
  { id: "dictate", icon: "pen", action: "app.dougbot.talkentry.DICTATE" },
];

const RESOURCE = "@xml/doug_talk_shortcuts";

function isLauncher(entry) {
  const filters = entry["intent-filter"];
  if (!filters) return false;
  for (let i = 0; i < filters.length; i++) {
    const categories = filters[i].category;
    if (!categories) continue;
    for (let j = 0; j < categories.length; j++) {
      if (categories[j].$?.["android:name"] === LAUNCHER) return true;
    }
  }
  return false;
}

function applyShortcutMeta(entry) {
  const existing = entry["meta-data"];
  if (!existing || existing.length === 0) {
    entry["meta-data"] = [{ $: { "android:name": META, "android:resource": RESOURCE } }];
    return;
  }
  if (
    existing.length === 1 &&
    existing[0].$?.["android:name"] === META &&
    existing[0].$?.["android:resource"] === RESOURCE
  ) {
    return;
  }
  const next = [];
  for (let i = 0; i < existing.length; i++) {
    const m = existing[i];
    if (m.$?.["android:name"] !== META) next.push(m);
  }
  next.push({ $: { "android:name": META, "android:resource": RESOURCE } });
  entry["meta-data"] = next;
}

/** The manifest with every launcher entry pointing at the shortcuts file. Run again, it gives the same. */
function launcherShortcuts(manifest) {
  const app = manifest.manifest.application?.[0];
  let matched = 0;
  const activities = app?.activity;
  if (activities) {
    for (let i = 0; i < activities.length; i++) {
      const entry = activities[i];
      if (!isLauncher(entry)) continue;
      matched++;
      applyShortcutMeta(entry);
    }
  }
  const aliases = app?.["activity-alias"];
  if (aliases) {
    for (let i = 0; i < aliases.length; i++) {
      const entry = aliases[i];
      if (!isLauncher(entry)) continue;
      matched++;
      applyShortcutMeta(entry);
    }
  }
  if (matched === 0) throw new Error("with-talk-entry: no launcher entry in AndroidManifest.xml");
  return manifest;
}

const shortcutsXml = (pkg) => `<?xml version="1.0" encoding="utf-8"?>
<shortcuts xmlns:android="http://schemas.android.com/apk/res/android">
${SHORTCUTS.map(
  ({ id, icon, action }) => `  <shortcut
      android:shortcutId="doug_${id}"
      android:enabled="true"
      android:icon="@drawable/doug_talk_shortcut_${icon}"
      android:shortcutShortLabel="@string/doug_talk_${id}"
      android:shortcutLongLabel="@string/doug_talk_${id}_long">
    <intent android:action="${action}" android:targetPackage="${pkg}" android:targetClass="${ACTIVITY}" />
  </shortcut>`,
).join("\n")}
</shortcuts>
`;

const withTalkEntry = (config) =>
  withDangerousMod(
    withAndroidManifest(config, (c) => {
      c.modResults = launcherShortcuts(c.modResults);
      return c;
    }),
    [
      "android",
      async (c) => {
        const dir = path.join(c.modRequest.platformProjectRoot, "app/src/main/res/xml");
        fs.mkdirSync(dir, { recursive: true });
        const file = path.join(dir, "doug_talk_shortcuts.xml");
        const xml = shortcutsXml(c.android.package);
        let existing = "";
        try {
          existing = fs.readFileSync(file, "utf8");
        } catch {
          // File does not exist yet.
        }
        if (existing !== xml) fs.writeFileSync(file, xml);
        return c;
      },
    ],
  );

module.exports = withTalkEntry;
module.exports.launcherShortcuts = launcherShortcuts;
module.exports.shortcutsXml = shortcutsXml;
