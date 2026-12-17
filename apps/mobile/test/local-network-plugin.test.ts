import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// The config plugin is plain CommonJS (expo prebuild loads it); only its pure part is tested here.
const { withoutDevLauncherKeys, LOCAL_NETWORK_USE } = require("../plugins/with-local-network") as {
  withoutDevLauncherKeys: (plist: Record<string, unknown>, variant: string) => Record<string, unknown>;
  LOCAL_NETWORK_USE: string;
};

const LAUNCHER = {
  NSBonjourServices: ["_expo._tcp"],
  NSLocalNetworkUsageDescription:
    "Expo Dev Launcher uses the local network to discover and connect to development servers.",
  NSCameraUsageDescription: "camera",
};

describe("local network keys (Expo Dev Launcher leftovers)", () => {
  for (const variant of ["production", "preview"]) {
    test(`${variant}: no Bonjour services and our own text`, () => {
      const out = withoutDevLauncherKeys(LAUNCHER, variant);
      expect(out.NSBonjourServices).toBeUndefined();
      expect(out.NSLocalNetworkUsageDescription).toBe(LOCAL_NETWORK_USE);
      expect(JSON.stringify(out)).not.toContain("Expo Dev Launcher");
      expect(out.NSCameraUsageDescription).toBe("camera");
    });
  }

  test("development keeps what the launcher made", () => {
    expect(withoutDevLauncherKeys(LAUNCHER, "development")).toEqual(LAUNCHER);
  });

  test("the input is not changed", () => {
    withoutDevLauncherKeys(LAUNCHER, "production");
    expect(LAUNCHER.NSBonjourServices).toEqual(["_expo._tcp"]);
  });

  test("every language says it in its own words, and none mentions the launcher", () => {
    const dir = join(import.meta.dir, "../assets/locales");
    const en = JSON.parse(readFileSync(join(dir, "en.json"), "utf8")).ios.NSLocalNetworkUsageDescription;
    expect(en).toBe(LOCAL_NETWORK_USE);
    const files = readdirSync(dir).filter((f) => f.endsWith(".json"));
    expect(files).toHaveLength(14);
    for (const f of files) {
      const text = JSON.parse(readFileSync(join(dir, f), "utf8")).ios.NSLocalNetworkUsageDescription as string;
      expect(text?.length).toBeGreaterThan(10);
      expect(text).not.toContain("Expo");
      if (f !== "en.json") expect(text).not.toBe(en);
    }
  });

  test("the app config uses the plugin, keeps SecureStore off Face ID, and configures local authentication", () => {
    const config = readFileSync(join(import.meta.dir, "../app.config.ts"), "utf8");
    expect(config).toContain("./plugins/with-local-network");
    expect(config).toContain("faceIDPermission: false");
    expect(config).toContain('"expo-local-authentication"');
    const dir = join(import.meta.dir, "../assets/locales");
    const en = JSON.parse(readFileSync(join(dir, "en.json"), "utf8")).ios.NSFaceIDUsageDescription as string;
    expect(en).toBe("To unlock DougBot with Face ID.");
    for (const f of readdirSync(dir).filter((name) => name.endsWith(".json"))) {
      const text = JSON.parse(readFileSync(join(dir, f), "utf8")).ios.NSFaceIDUsageDescription as string;
      expect(text?.length).toBeGreaterThan(8);
      if (f !== "en.json") expect(text).not.toBe(en);
    }
  });
});
