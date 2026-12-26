/**
 * Publishes the app's JavaScript over the air (docs/adr/doug-0247-updates-over-the-air.md) to the builds of one profile:
 *
 *   EXPO_TOKEN=… bun run update --profile production --platform ios --message "What changed" [--rollout 10] [--dry-run]
 *
 * It refuses what would reach nobody or shouldn't: work not in origin/main, a red build gate, and native changes, which
 * no build has yet and need a new one.
 */
import { spawnSync } from "node:child_process";
import path from "node:path";
import { parseArgs } from "node:util";
import { type UpdatePlatform, updateProfile } from "./eas-profile";

const EAS = "eas-cli@28.5.0";
const here = path.resolve(import.meta.dir, "..");
const { values } = parseArgs({
  options: {
    profile: { type: "string" },
    platform: { type: "string" },
    message: { type: "string" },
    rollout: { type: "string" },
    "dry-run": { type: "boolean" },
  },
});

function stop(why: string): never {
  console.error(`update: ${why}`);
  process.exit(1);
}

const { profile, message } = values;
const platform = values.platform as UpdatePlatform;
if (!profile || !message || !["ios", "android"].includes(platform)) {
  stop('usage: bun run update --profile <eas.json profile> --platform <ios|android> --message "…" [--rollout 1-100]');
}
const { channel, environment, env } = updateProfile(profile, platform);
if (!channel) stop(`the profile "${profile}" has no channel in eas.json: its builds take no updates.`);

function run(cmd: string[], show = false): string {
  const done = spawnSync(cmd[0] as string, cmd.slice(1), {
    cwd: here,
    env: { ...process.env, ...env, CI: "1" },
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", show ? "inherit" : "pipe", "inherit"],
  });
  if (done.status !== 0) stop(`"${cmd.slice(0, 4).join(" ")}" failed.`);
  return done.stdout ?? "";
}

if (!values["dry-run"]) {
  run(["git", "fetch", "-q", "origin", "main"]);
  if (run(["git", "status", "--porcelain"]).trim()) stop("there are changes not committed.");
  if (run(["git", "rev-list", "--count", "HEAD..origin/main"]).trim() !== "0") stop("behind origin/main.");
  if (run(["git", "rev-list", "--count", "origin/main..HEAD"]).trim() !== "0") stop("not merged into origin/main yet.");
}

const { runtimeVersion } = JSON.parse(run(["bunx", "expo-updates", "runtimeversion:resolve", "--platform", platform]));
const builds = JSON.parse(
  run([
    ...["bunx", EAS, "build:list", "--platform", platform, "--channel", channel, "--runtime-version", runtimeVersion],
    ...["--status", "finished", "--limit", "5", "--json", "--non-interactive"],
  ]),
) as { appVersion: string; appBuildVersion: string }[];
console.log(`update: ${platform}, channel ${channel}, native side ${runtimeVersion}`);
if (builds.length === 0) stop("no build has this native side: something native changed, so this needs a new build.");
console.log(`update: reaches ${builds.map((b) => `${b.appVersion} (${b.appBuildVersion})`).join(", ")}`);
if (values["dry-run"]) process.exit(0);

run(["bash", "scripts/build-gate.sh"], true);
run(
  [
    ...["bunx", EAS, "update", "--channel", channel, "--platform", platform, "--message", message],
    ...["--environment", environment ?? "preview", "--non-interactive"],
    ...(values.rollout ? ["--rollout-percentage", values.rollout] : []),
  ],
  true,
);
