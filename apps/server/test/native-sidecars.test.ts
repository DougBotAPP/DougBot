import { expect, test } from "bun:test";
import { nativeSidecars } from "../src/native";

test("only the embedded desktop server offers local app opt-in by default and respects a disabled server", () => {
  for (const platform of ["darwin", "win32", "linux"] as const) {
    for (const mode of ["desktop", "native", undefined]) {
      const env: NodeJS.ProcessEnv = { INSTALL_MODE: mode };
      nativeSidecars(env, { platform, exists: () => false });
      expect(env.PERSON_APPS_ENABLED).toBe(mode === "desktop" ? "true" : undefined);
      env.PERSON_APPS_ENABLED = "false";
      nativeSidecars(env, { platform, exists: () => false });
      expect(env.PERSON_APPS_ENABLED).toBe("false");
    }
  }
});

/** What native mode turns on by itself, and the programs a package or the desktop app carries beside the server. */

test("Firecrawl Local on unless said otherwise; the browser's folder in Windows' own temporary one", () => {
  const env: NodeJS.ProcessEnv = { PATH: "/usr/bin" };
  nativeSidecars(env, { platform: "linux", execPath: "/x/bun", argv1: undefined, exists: () => false });
  expect(env).toEqual({ PATH: "/usr/bin", FIRECRAWL_LOCAL: "on" });
  const kept: NodeJS.ProcessEnv = { FIRECRAWL_LOCAL: "off" };
  nativeSidecars(kept, { platform: "linux", execPath: "/x/bun", argv1: undefined, exists: () => false });
  expect(kept.FIRECRAWL_LOCAL).toBe("off");
  const win: NodeJS.ProcessEnv = {};
  nativeSidecars(win, {
    platform: "win32",
    execPath: "C:\\bun\\bun.exe",
    argv1: undefined,
    exists: () => false,
    tmp: "C:\\Users\\ana\\AppData\\Local\\Temp",
  });
  expect(win.SERVER_BROWSER_DIR).toBe("C:\\Users\\ana\\AppData\\Local\\Temp\\dougbot-browser");
});

test("a package's bin/ goes first on the PATH and names each program found there", () => {
  const files = ["/opt/d/bin/agent-browser", "/opt/d/bin/firecrawl-local", "/opt/d/bin/ffmpeg"];
  const env: NodeJS.ProcessEnv = { PATH: "/usr/bin:/bin" };
  nativeSidecars(env, {
    platform: "linux",
    execPath: "/opt/d/runtime/bun",
    argv1: "/opt/d/server/native.js",
    exists: (f) => files.includes(f),
  });
  expect(env).toMatchObject({
    PATH: "/opt/d/bin:/usr/bin:/bin",
    SERVER_BROWSER_BIN: "/opt/d/bin/agent-browser",
    FIRECRAWL_LOCAL_BIN: "/opt/d/bin/firecrawl-local",
    FFMPEG_PATH: "/opt/d/bin/ffmpeg",
  });
  // A second call adds nothing, and what was set wins.
  const set: NodeJS.ProcessEnv = { PATH: "/opt/d/bin:/usr/bin", SERVER_BROWSER_BIN: "/mine/agent-browser" };
  nativeSidecars(set, {
    platform: "linux",
    execPath: "/opt/d/runtime/bun",
    argv1: undefined,
    exists: (f) => files.includes(f),
  });
  expect(set.PATH).toBe("/opt/d/bin:/usr/bin");
  expect(set.SERVER_BROWSER_BIN).toBe("/mine/agent-browser");
});

test("the desktop app's server on Windows: its runner's own folder, `.exe` names, and Windows' `Path`", () => {
  const bin = "C:\\Program Files\\DougBot\\resources\\bin";
  const env: NodeJS.ProcessEnv = { Path: "C:\\Windows" };
  nativeSidecars(env, {
    platform: "win32",
    execPath: `${bin}\\agentes-runner.exe`,
    argv1: "C:\\Users\\ana\\.dougbot\\app\\1\\server\\native.js",
    exists: (f) => f === `${bin}\\agent-browser.exe`,
    tmp: "C:\\Temp",
  });
  expect(env.Path).toBe(`${bin};C:\\Windows`);
  expect(env.SERVER_BROWSER_BIN).toBe(`${bin}\\agent-browser.exe`);
  expect(env.FIRECRAWL_LOCAL_BIN).toBeUndefined();
});
