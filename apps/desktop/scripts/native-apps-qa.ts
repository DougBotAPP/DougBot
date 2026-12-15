import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const [bin, rounds = "10", ...extra] = process.argv.slice(2);
const wayland = process.platform === "linux" && extra.length === 1 && extra[0] === "--wayland";
if (!bin || !/^(?:[1-9]\d?|100)$/.test(rounds) || (extra.length && !wayland)) {
  throw new Error("usage: bun apps/desktop/scripts/native-apps-qa.ts <sidecar directory> [rounds: 1-100] [--wayland]");
}
const linux = process.platform === "linux";
if (!linux && process.platform !== "win32" && process.platform !== "darwin") throw new Error("Unsupported platform");

const home = mkdtempSync(join(tmpdir(), "native-apps-qa-"));
try {
  const worker = join(import.meta.dir, "native-apps-qa/run.ts");
  const command = [process.execPath, "--no-env-file", "--install=disable", worker, resolve(bin), rounds];
  if (wayland) {
    const weston = Bun.which("weston");
    if (!weston) throw new Error("Wayland QA requires Weston");
    command.push(weston);
    command.unshift("dbus-run-session", "--");
  } else if (linux) command.unshift("xvfb-run", "-a", "dbus-run-session", "--");
  const result = Bun.spawnSync(command, {
    cwd: home,
    env: linux
      ? {
          PATH: "/usr/bin:/bin",
          LANG: "C.UTF-8",
          HOME: home,
          TMPDIR: home,
          XDG_RUNTIME_DIR: home,
          GDK_BACKEND: wayland ? "wayland" : "x11",
          ...(wayland ? { WAYLAND_DISPLAY: "doug-qa", XDG_SESSION_TYPE: "wayland" } : {}),
          NO_AT_BRIDGE: "0",
        }
      : process.env,
    stdout: "inherit",
    stderr: "inherit",
  });
  if (!result.success) process.exitCode = result.exitCode || 1;
} finally {
  rmSync(home, { recursive: true, force: true, maxRetries: 3 });
}
