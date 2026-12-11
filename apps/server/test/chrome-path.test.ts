import { expect, test } from "bun:test";
import { FIRECRAWL_CHROMIUM_WRAPPER, findChromeExecutable } from "../src/chrome-path";

/** The Chrome the server's browsers start, on every system the server runs on (`chrome-path.ts`). */

/** A machine with only `files` on disk and `programs` on the PATH. */
const machine = (files: string[], programs: Record<string, string> = {}) => ({
  exists: (file: string) => files.includes(file),
  which: (name: string) => programs[name] ?? null,
});

const MAC_CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

test("macOS: the installed apps in order, the person's own Applications, then the runner's Chrome for Testing", () => {
  const on = (files: string[]) =>
    findChromeExecutable({ platform: "darwin", env: {}, homeDir: "/Users/ana", ...machine(files) });
  expect(on([MAC_CHROME, "/Applications/Chromium.app/Contents/MacOS/Chromium"])).toBe(MAC_CHROME);
  expect(on(["/Users/ana/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"])).toBe(
    "/Users/ana/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  );
  expect(on(["/Applications/Brave Browser.app/Contents/MacOS/Brave Browser"])).toBe(
    "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
  );
  expect(on(["/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"])).toBe(
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  );
  const testing =
    "/Users/ana/.dougbot-runner/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing";
  expect(on([testing])).toBe(testing);
  const older =
    "/Users/ana/.agentes-runner/chrome/chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing";
  expect(on([older])).toBe(older);
  expect(on([])).toBeNull();
});

test("Windows: Chrome in Program Files, x86 and the person's own, Edge, Chromium, Brave, then the PATH", () => {
  const env = {
    PROGRAMFILES: "C:\\Program Files",
    "PROGRAMFILES(X86)": "C:\\Program Files (x86)",
    LOCALAPPDATA: "C:\\Users\\ana\\AppData\\Local",
  };
  const on = (files: string[], programs: Record<string, string> = {}) =>
    findChromeExecutable({ platform: "win32", env, homeDir: "C:\\Users\\ana", ...machine(files, programs) });
  const chrome = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
  const x86 = "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe";
  const own = "C:\\Users\\ana\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe";
  const edge = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
  const brave = "C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe";
  expect(on([x86, chrome])).toBe(chrome);
  expect(on([own, x86])).toBe(x86);
  expect(on([edge, own])).toBe(own);
  expect(on([brave, edge])).toBe(edge);
  expect(on(["C:\\Users\\ana\\AppData\\Local\\Chromium\\Application\\chrome.exe"])).toBe(
    "C:\\Users\\ana\\AppData\\Local\\Chromium\\Application\\chrome.exe",
  );
  expect(on([brave])).toBe(brave);
  expect(on([], { "msedge.exe": "D:\\edge\\msedge.exe" })).toBe("D:\\edge\\msedge.exe");
  expect(on([])).toBeNull();
  // Windows names the folders `ProgramFiles` too.
  expect(
    findChromeExecutable({ platform: "win32", env: { ProgramFiles: "C:\\Program Files" }, ...machine([chrome]) }),
  ).toBe(chrome);
});

test("Linux: the PATH's Chrome, Chromium, Edge or Brave, then the distribution's own places", () => {
  const on = (files: string[], programs: Record<string, string> = {}) =>
    findChromeExecutable({ platform: "linux", env: {}, homeDir: "/home/ana", ...machine(files, programs) });
  expect(on([], { chromium: "/usr/lib/chromium", "google-chrome": "/opt/google/chrome" })).toBe("/opt/google/chrome");
  expect(on([], { "brave-browser": "/usr/bin/brave-browser" })).toBe("/usr/bin/brave-browser");
  expect(on(["/usr/bin/chromium"])).toBe("/usr/bin/chromium");
  expect(on([])).toBeNull();
});

test("the operator's path first, then Firecrawl Local's own, then the Doug's browser's", () => {
  const env = { FIRECRAWL_CHROME_PATH: "/opt/fc-chrome", AGENT_BROWSER_EXECUTABLE_PATH: "/opt/ab-chrome" };
  const all = machine(["/opt/set", "/opt/fc-chrome", FIRECRAWL_CHROMIUM_WRAPPER, "/opt/ab-chrome", MAC_CHROME]);
  const find = (o: Parameters<typeof findChromeExecutable>[0]) =>
    findChromeExecutable({ platform: "darwin", env, homeDir: "/Users/ana", ...all, ...o });
  expect(find({ override: "/opt/set", preferFirecrawlWrapper: true })).toBe("/opt/set");
  expect(find({ override: "/nowhere", preferFirecrawlWrapper: true })).toBe("/opt/fc-chrome");
  expect(find({ preferFirecrawlWrapper: true, env: { AGENT_BROWSER_EXECUTABLE_PATH: "/opt/ab-chrome" } })).toBe(
    FIRECRAWL_CHROMIUM_WRAPPER,
  );
  // Firecrawl's own aren't the Doug's browser's.
  expect(find({})).toBe("/opt/ab-chrome");
  expect(find({ env: { AGENT_BROWSER_EXECUTABLE_PATH: "/nowhere" } })).toBe(MAC_CHROME);
});
