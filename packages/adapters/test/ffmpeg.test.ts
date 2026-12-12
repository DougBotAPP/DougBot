import { expect, test } from "bun:test";
import { exeName, findFfmpeg, findSidecar, sidecarDirs } from "../src/ffmpeg";

/** ffmpeg and the other programs the server runs beside itself, on every system it runs on (`ffmpeg.ts`). */

const machine = (files: string[], programs: Record<string, string> = {}) => ({
  exists: (file: string) => files.includes(file),
  which: (name: string) => programs[name] ?? null,
});

test("a bundled program is looked for beside the running program, in a bin/ by it, and one up", () => {
  expect(sidecarDirs({ platform: "linux", execPath: "/opt/d/runtime/bun", argv1: "/opt/d/server/native.js" })).toEqual([
    "/opt/d/runtime",
    "/opt/d/runtime/bin",
    "/opt/d/bin",
    "/opt/d/server",
    "/opt/d/server/bin",
  ]);
  expect(exeName("ffmpeg", "win32")).toBe("ffmpeg.exe");
  expect(exeName("ffmpeg.exe", "win32")).toBe("ffmpeg.exe");
  expect(exeName("ffmpeg", "darwin")).toBe("ffmpeg");
  expect(
    findSidecar("agent-browser", {
      platform: "win32",
      execPath: "C:\\App\\resources\\bin\\agentes-runner.exe",
      argv1: undefined,
      exists: (f) => f === "C:\\App\\resources\\bin\\agent-browser.exe",
    }),
  ).toBe("C:\\App\\resources\\bin\\agent-browser.exe");
});

test("FFMPEG_PATH first, then the PATH, a bundled copy, then where each system installs it", () => {
  const linux = { platform: "linux" as const, execPath: "/opt/d/runtime/bun", argv1: undefined };
  expect(findFfmpeg({ ...linux, env: { FFMPEG_PATH: "/x/ffmpeg" }, ...machine(["/x/ffmpeg"], { ffmpeg: "/y" }) })).toBe(
    "/x/ffmpeg",
  );
  expect(findFfmpeg({ ...linux, env: { FFMPEG_PATH: "/gone" }, ...machine([], { ffmpeg: "/usr/bin/ffmpeg" }) })).toBe(
    "/usr/bin/ffmpeg",
  );
  expect(findFfmpeg({ ...linux, env: {}, ...machine(["/opt/d/bin/ffmpeg", "/usr/bin/ffmpeg"]) })).toBe(
    "/opt/d/bin/ffmpeg",
  );
  expect(findFfmpeg({ ...linux, env: {}, ...machine(["/usr/bin/ffmpeg"]) })).toBe("/usr/bin/ffmpeg");
  expect(findFfmpeg({ ...linux, env: {}, ...machine([]) })).toBeNull();

  // An app opened from the Finder has no shell's PATH: Homebrew's places.
  const mac = {
    platform: "darwin" as const,
    execPath: "/Applications/D.app/Contents/Resources/bin/r",
    argv1: undefined,
  };
  expect(findFfmpeg({ ...mac, env: {}, ...machine(["/usr/local/bin/ffmpeg", "/opt/homebrew/bin/ffmpeg"]) })).toBe(
    "/opt/homebrew/bin/ffmpeg",
  );
  expect(findFfmpeg({ ...mac, env: {}, ...machine(["/usr/local/bin/ffmpeg"]) })).toBe("/usr/local/bin/ffmpeg");

  const win = { platform: "win32" as const, execPath: "C:\\bun\\bun.exe", argv1: undefined };
  const env = { PROGRAMDATA: "C:\\ProgramData", LOCALAPPDATA: "C:\\Users\\ana\\AppData\\Local" };
  expect(findFfmpeg({ ...win, env, ...machine([], { "ffmpeg.exe": "C:\\tools\\ffmpeg.exe" }) })).toBe(
    "C:\\tools\\ffmpeg.exe",
  );
  expect(findFfmpeg({ ...win, env, ...machine(["C:\\ProgramData\\chocolatey\\bin\\ffmpeg.exe"]) })).toBe(
    "C:\\ProgramData\\chocolatey\\bin\\ffmpeg.exe",
  );
  const winget = "C:\\Users\\ana\\AppData\\Local\\Microsoft\\WinGet\\Links\\ffmpeg.exe";
  expect(findFfmpeg({ ...win, env, ...machine([winget]) })).toBe(winget);
  expect(findFfmpeg({ ...win, env: {}, ...machine([winget]) })).toBeNull();
});
