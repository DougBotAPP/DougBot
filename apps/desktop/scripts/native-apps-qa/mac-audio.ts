import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { requestedMacDestination } from "@dougbot/adapters/requested-site";
import { app } from "electron";
import { startMacVoice } from "../../electron/main/mac-voice";
import { configurePaths } from "../../electron/main/paths";
import { openLocalDestination } from "../../electron/main/pointer-site";

// Only open a browser on the disposable hosted Mac. The two mono s16le
// fixtures are synthetic eSpeak NG pt-br (m1 at 165 wpm, f3 at 125 wpm).
assert(
  process.platform === "darwin" &&
    process.env.GITHUB_ACTIONS === "true" &&
    process.env.RUNNER_ENVIRONMENT === "github-hosted",
);
assert(process.argv[2]);
configurePaths({ resources: resolve(process.argv[2]) });
async function checkMacAudio() {
  await app.whenReady();
  try {
    const worker = startMacVoice(true, true);
    assert(worker && (await worker.started));
    for (const name of ["negative", "open-youtube"]) {
      const audio = readFileSync(`scripts/native-apps-qa/audio/${name}.pcm`);
      const data = Buffer.concat([Buffer.alloc(9600), audio, Buffer.alloc(48000 * 8)]);
      const started = performance.now();
      let heard = "";
      for (let i = 0; i + 960 <= data.length; i += 960) {
        await wait(Math.max(0, started + i / 48 - performance.now()));
        const result = worker.frame(data.subarray(i, i + 960).toString("base64"));
        assert(result);
        if (result === true || result.kind === "partial") continue;
        heard = result.text;
        break;
      }
      console.log("Mac offline command", name, heard);
      assert(heard);
      if (name === "negative") {
        assert.equal(requestedMacDestination(heard), undefined);
        continue;
      }
      assert.equal(requestedMacDestination(heard), "https://youtube.com/");
      assert(await openLocalDestination(heard, true, () => true));
      execFileSync(
        "xcrun",
        [
          "swift",
          "-e",
          `
import AppKit
let browser = NSWorkspace.shared.urlForApplication(toOpen: URL(string:"https://youtube.com/")!)!
for _ in 0..<100 {
    if NSWorkspace.shared.runningApplications.contains(where: { $0.bundleURL == browser }) {
        print("Browser running:", browser.lastPathComponent)
        exit(0)
    }
    RunLoop.current.run(until: Date().addingTimeInterval(0.1))
}
exit(1)
`,
        ],
        { stdio: "inherit", timeout: 60000 },
      );
    }
    worker.close();
    app.exit(0);
  } catch (error) {
    console.error(error);
    app.exit(1);
  }
}
void checkMacAudio().catch((error) => {
  console.error(error);
  app.exit(1);
});
