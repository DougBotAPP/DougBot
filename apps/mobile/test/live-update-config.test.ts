import { expect, test } from "bun:test";
import eas from "../eas.json";
import fingerprint from "../fingerprint.config.js";
import { updateProfile } from "../scripts/eas-profile";

// docs/adr/doug-0247-updates-over-the-air.md
test("every profile people install from has a channel, and the two Android apps never share one", () => {
  expect(eas.build.production.channel).toBe("production");
  expect(updateProfile("carplay", "ios").channel).toBe("production");
  expect(eas.build.apk.channel).toBe("apk");
  expect(eas.build.preview.channel).toBe("preview");
});

test("an update is made with its build's own variables", () => {
  const ios = updateProfile("production", "ios").env;
  expect(ios).toMatchObject({ APP_VARIANT: "production", DOUGBOT_APPLE_TARGETS: "1" });
  expect(ios.EXPO_PUBLIC_API_URL).toBe("https://dougbot.app");
  expect(ios.EXPO_PUBLIC_STORE).toBeUndefined();
  expect(updateProfile("production", "android").env.EXPO_PUBLIC_STORE).toBe("play");
  expect(updateProfile("carplay", "ios").env).toMatchObject({ DOUGBOT_APPLE_TARGETS: "1", DOUGBOT_CARPLAY: "1" });
  expect(updateProfile("apk", "android").env.DOUGBOT_APK_UPDATER).toBe("1");
});

test("the fingerprint leaves out the Apple team and nothing else of the config", () => {
  const source = { type: "contents", id: "expoConfig" } as const;
  const config = { ios: { appleTeamId: "TEAM", bundleIdentifier: "app.dougbot" }, scheme: "dougbot" };
  const out = fingerprint.fileHookTransform?.(source, JSON.stringify(config), true, "utf8");
  expect(JSON.parse(String(out))).toEqual({ ios: { bundleIdentifier: "app.dougbot" }, scheme: "dougbot" });
  expect(fingerprint.extraSources?.map((s) => "filePath" in s && s.filePath)).toEqual([
    "targets",
    "plugins",
    "../../patches",
  ]);
});
