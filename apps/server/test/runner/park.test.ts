import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import path from "node:path";
import { writeConfig } from "../../runner/config";
import { RunnerDaemon } from "../../runner/daemon";
import { bootId } from "../../runner/lock";
import { ackPark, askPark, PARK_FILE, parkDone, takePark } from "../../runner/park";
import { removeDirs, tempDir, waitFor } from "./helpers";

/** An operator's park: idle desktops parked, idle browsers eased and idle CLIs closed, asked in a file and answered in another. */

const dirs: string[] = [];
const daemons: RunnerDaemon[] = [];
afterEach(async () => {
  for (const d of daemons.splice(0)) await d.stop();
  removeDirs(dirs);
});

test("a park is taken once, only in the boot it was asked in, and answered with what was done", () => {
  const home = tempDir();
  dirs.push(home);
  const ask = askPark(home);
  expect(parkDone(home, ask.id)).toBeNull();
  expect(takePark(home)).toEqual({ id: ask.id, boot: bootId() });
  // Taken: a runner started later never parks for it.
  expect(existsSync(path.join(home, PARK_FILE))).toBe(false);
  expect(takePark(home)).toBeNull();
  ackPark(home, { id: ask.id, desktops: 2, browsers: 1, clis: 3 });
  expect(parkDone(home, ask.id)).toEqual({ id: ask.id, desktops: 2, browsers: 1, clis: 3 });
  // Older acks without `clis` still parse cleanly.
  ackPark(home, { id: ask.id, desktops: 2, browsers: 1 });
  expect(parkDone(home, ask.id)).toEqual({ id: ask.id, desktops: 2, browsers: 1 });
  expect(parkDone(home, "another")).toBeNull();
  // Asked in another boot: void, and gone.
  askPark(home);
  expect(takePark(home, "another-boot")).toBeNull();
  expect(existsSync(path.join(home, PARK_FILE))).toBe(false);
});

test("daemon checkPark releases idle CLIs alongside idle desktops and browsers", async () => {
  const home = tempDir("park-home-");
  const ws = tempDir("park-ws-");
  dirs.push(home, ws);
  writeConfig(
    {
      server: "https://agentes.test",
      machineId: "m1",
      name: "box",
      token: "agm_machine_token_never_shown_123456",
      workspace: ws,
      exec: false,
      access: { folders: [], tools: { claude: false, codex: false, commands: false } },
    },
    home,
  );
  const daemon = new RunnerDaemon({
    home,
    mode: "start",
    log: () => {},
    watch: false,
    caffeinate: false,
    phones: false,
    memoryPressure: false,
    executors: () => ({}),
    toolchains: () => undefined,
    dial: () => ({ send() {}, close() {} }),
  });
  daemons.push(daemon);
  daemon.start();
  await waitFor(() => Boolean((daemon as unknown as { session: unknown }).session));
  const internal = daemon as unknown as {
    session: { releaseAllIdleClis: () => Promise<number>; easeIdleBrowsers: () => Promise<number> };
    checkPark: () => void;
  };
  let closedClis = 0;
  internal.session.releaseAllIdleClis = async () => {
    closedClis += 2;
    return 2;
  };
  internal.session.easeIdleBrowsers = async () => 1;

  const ask = askPark(home);
  internal.checkPark();
  await waitFor(() => parkDone(home, ask.id) !== null);
  expect(closedClis).toBe(2);
  expect(parkDone(home, ask.id)).toEqual({ id: ask.id, desktops: 0, browsers: 1, clis: 2 });
});
