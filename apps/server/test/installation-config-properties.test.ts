import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, testConfig } from "@dougbot/config";
import { NATIVE_PORTS, nativeEnv, nativeFiles } from "../src/native";
import { landingPageOn } from "../src/routes/app/companies";
import { installMode } from "../src/telemetry";

async function nativeSettings(saved: string, env: NodeJS.ProcessEnv) {
  const dir = mkdtempSync(join(tmpdir(), "native-settings-"));
  try {
    writeFileSync(nativeFiles(dir).env, `DOUGBOT_SECRET=${"f".repeat(48)}\n${saved}`);
    const status = await nativeEnv(dir, env, { exists: () => false });
    return { status, config: loadConfig(env) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// 3ebbb2cf3b. The native executable reports its installation even from a container.
test("native installations keep their mode independently of the container detector", async () => {
  for (const mode of [undefined, "", "native", "desktop", "docker"] as const) {
    const { config } = await nativeSettings("", { INSTALL_MODE: mode });
    for (const container of [false, true]) expect(installMode(config, container)).toBe(mode || "native");
  }
});

test("native startup and parsed config agree on the port and public address despite blank settings", async () => {
  for (const saved of ["", "PORT=4321\n", "PORT=\nPUBLIC_URL=\n"])
    for (const port of [undefined, "", "4333"])
      for (const url of [undefined, "", "https://example.org"]) {
        const { status, config } = await nativeSettings(saved, { PORT: port, PUBLIC_URL: url });
        const expected = Number(port || (saved.includes("4321") ? 4321 : NATIVE_PORTS.first));
        const address = url || `http://127.0.0.1:${expected}`;
        expect(status).toEqual({ port: expected, publicUrl: address });
        expect([config.PORT, config.PUBLIC_URL]).toEqual([expected, address]);
      }
});

test("landing page follows an explicit setting first and otherwise only the relay role", () => {
  for (const host of ["dougbot.app", "app.agentes.chat", "example.org"])
    for (const relay of [true, false])
      for (const page of ["", "on", "off"]) {
        const config = testConfig({
          PUBLIC_URL: `https://${host}`,
          GOOGLE_RELAY_SERVE: String(relay),
          LANDING_PAGE: page,
        });
        expect(landingPageOn(config)).toBe(page ? page === "on" : relay);
      }
});
