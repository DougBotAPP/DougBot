import { expect, test } from "bun:test";
import { join } from "node:path";
import { Glob } from "bun";

const SRC = join(import.meta.dir, "../src");
/** What a button opens in the desktop app. The rest of `thisMac` is the page's own news to it, with nobody waiting. */
const OPENS =
  "openPrefs|showRequests|openMicrophoneSettings|openLocalNetworkSettings|revealFiles|otherServer|addWorkspace|openServer";
const SILENT = new RegExp(`thisMac\\s*\\.(?:${OPENS})\\([^()]*\\)\\s*\\.catch\\(\\(\\) => \\{\\}\\)`);

test("a button that opens something of the desktop app's never swallows its refusal (useAskApp)", async () => {
  expect(SILENT.test('void thisMac.openPrefs("servers").catch(() => {})')).toBe(true);
  const silent: string[] = [];
  for await (const file of new Glob("**/*.{ts,tsx}").scan(SRC))
    if (SILENT.test(await Bun.file(join(SRC, file)).text())) silent.push(file);
  expect(silent).toEqual([]);
});
