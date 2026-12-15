import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launchEnv } from "../../electron/main/local-server";
import {
  agentBrowserBinary,
  configurePaths,
  firecrawlLocalBinary,
  whatsappLocalBinary,
} from "../../electron/main/paths";

/** The server here's environment: the app's programs first and named, and nothing of the app's own beyond the system's. */

let resources = "";
let bin = "";
beforeEach(() => {
  resources = mkdtempSync(join(tmpdir(), "dougbot-launch-"));
  bin = join(resources, "bin");
  mkdirSync(bin);
});
afterEach(() => {
  configurePaths(null);
  rmSync(resources, { recursive: true, force: true });
});

const ship = (...names: string[]) => {
  for (const name of names) writeFileSync(join(bin, name), "");
};

describe("the programs the app carries", () => {
  test("agent-browser, firecrawl-local and dougbot-whatsapp, with .exe on Windows, only when the build has them", () => {
    configurePaths({ home: "/Users/ana", platform: "darwin", env: {}, resources });
    expect(agentBrowserBinary()).toBeNull();
    expect(firecrawlLocalBinary()).toBeNull();
    expect(whatsappLocalBinary()).toBeNull();
    ship("agent-browser", "firecrawl-local", "dougbot-whatsapp", "agent-browser.exe", "dougbot-whatsapp.exe");
    expect(agentBrowserBinary()).toBe(join(bin, "agent-browser"));
    expect(firecrawlLocalBinary()).toBe(join(bin, "firecrawl-local"));
    expect(whatsappLocalBinary()).toBe(join(bin, "dougbot-whatsapp"));
    configurePaths({ home: "C:\\Users\\ana", platform: "win32", env: {}, resources });
    expect(agentBrowserBinary()).toBe(join(bin, "agent-browser.exe"));
    expect(firecrawlLocalBinary()).toBeNull();
    expect(whatsappLocalBinary()).toBe(join(bin, "dougbot-whatsapp.exe"));
  });
});

describe("launchEnv", () => {
  test("a Mac: the app's bin/ and Homebrew's first on the PATH, the programs named, nothing else of the app's", () => {
    configurePaths({ home: "/Users/ana", platform: "darwin", env: {}, resources });
    ship("agent-browser", "firecrawl-local", "dougbot-whatsapp");
    const env = launchEnv({
      PATH: "/usr/bin:/usr/local/bin",
      HOME: "/Users/ana",
      DOUGBOT_SECRET: "must-not-leak",
      ANTHROPIC_API_KEY: "sk-secret",
    });
    expect(env).toEqual({
      BUN_BE_BUN: "1",
      HOME: "/Users/ana",
      PATH: `${bin}:/opt/homebrew/bin:/usr/local/bin:/usr/bin`,
      SERVER_BROWSER_BIN: join(bin, "agent-browser"),
      FIRECRAWL_LOCAL_BIN: join(bin, "firecrawl-local"),
      WHATSAPP_LOCAL_BIN: join(bin, "dougbot-whatsapp"),
    });
  });

  test("Linux: the app's bin/ first, and no program named that the build doesn't carry", () => {
    configurePaths({ home: "/home/ana", platform: "linux", env: {}, resources });
    const env = launchEnv({ PATH: "/usr/bin", HOME: "/home/ana" });
    expect(env).toEqual({ BUN_BE_BUN: "1", HOME: "/home/ana", PATH: `${bin}:/usr/bin` });
  });

  test("Windows: `;` between folders, `Path` read as PATH, the system's own variables, the browser in Windows' temp", () => {
    configurePaths({ home: "C:\\Users\\ana", platform: "win32", env: {}, resources });
    ship("agent-browser.exe", "dougbot-whatsapp.exe");
    const env = launchEnv({
      Path: "C:\\Windows\\system32;C:\\Windows",
      SystemRoot: "C:\\Windows",
      USERPROFILE: "C:\\Users\\ana",
      TEMP: "C:\\Users\\ana\\AppData\\Local\\Temp",
      DOUGBOT_SECRET: "must-not-leak",
    });
    expect(env).toEqual({
      BUN_BE_BUN: "1",
      PATH: `${bin};C:\\Windows\\system32;C:\\Windows`,
      SystemRoot: "C:\\Windows",
      USERPROFILE: "C:\\Users\\ana",
      TEMP: "C:\\Users\\ana\\AppData\\Local\\Temp",
      SERVER_BROWSER_BIN: join(bin, "agent-browser.exe"),
      WHATSAPP_LOCAL_BIN: join(bin, "dougbot-whatsapp.exe"),
      SERVER_BROWSER_DIR: join(tmpdir(), "dougbot-browser"),
    });
  });
});
