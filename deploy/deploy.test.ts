import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const dir = mkdtempSync(join(tmpdir(), "dougbot-deploy-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** An executable stand-in on a PATH of its own. */
function stub(bin: string, name: string, script: string) {
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, name), script);
  chmodSync(join(bin, name), 0o755);
}

describe("desktop release from production", () => {
  const bin = join(dir, "release-bin");
  const commit = "1a2b3c4".padEnd(40, "f");
  beforeAll(() => {
    stub(
      bin,
      "curl",
      `#!/bin/bash\nprintf '{"status":"%s","version":"2026.12.14-%s","secondBrain":"%s"}' "$STATUS" "$SHORT" "$BRAIN"\n`,
    );
    stub(
      bin,
      "git",
      `#!/bin/bash
echo "git $*" >> "$CALLS"
case "$*" in
  *'rev-parse --verify refs/official/main') echo '${commit}' ;;
  *'rev-list -n 1 refs/official/tags/dougbot-desktop-v0.8.40') echo 'old' ;;
  *'merge-base --is-ancestor'*) exit 1 ;;
  *'diff --quiet'*) exit "$CHANGED" ;;
  *'rev-list --count'*) echo 1 ;;
  *'init -q --bare'*|*'fetch -q --no-tags'*|*'grep -q expected_sha:'*|*'log -1'*) exit 0 ;;
  *) exit 2 ;;
esac`,
    );
    stub(
      bin,
      "gh",
      `#!/bin/bash
echo "gh $*" >> "$CALLS"
case "$*" in
  'release list '*) printf '[{"tagName":"dougbot-desktop-v0.8.19"},{"tagName":"dougbot-desktop-v0.8.99","isDraft":true},{"tagName":"dougbot-desktop-v0.8.98","isPrerelease":true},{"tagName":"dougbot-desktop-v0.8.40","publishedAt":"%s"}]' "\${LAST_AT:-2026-01-01T00:00:00Z}" ;;
  'run list '*) echo "$ACTIVE" ;;
  'workflow run '*) exit 0 ;;
  *) exit 2 ;;
esac`,
    );
  });
  function run(env: Record<string, string> = {}) {
    const state = mkdtempSync(join(dir, "release-"));
    const calls = join(state, "calls");
    writeFileSync(calls, "");
    const result = Bun.spawnSync(["bash", join(root, "deploy/desktop/auto-release.sh")], {
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        STATE_DIR: state,
        CALLS: calls,
        BUILD_REPO: "obsolete/builds",
        STATUS: "ok",
        BRAIN: "qmd",
        SHORT: commit.slice(0, 7),
        ACTIVE: "0",
        CHANGED: "1",
        ...env,
      },
    });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString() + result.stdout.toString());
    const log = readFileSync(calls, "utf8");
    expect(log).not.toContain("obsolete/builds");
    expect(log).not.toContain(" push ");
    return log;
  }
  test("pins the deployed commit in one official dispatch, ignoring archived, draft and preview builds", () => {
    expect(run()).toContain(
      `gh workflow run desktop.yml -R DougBotAPP/DougBot --ref main -f release=auto -f platforms=all -f expected_sha=${commit}`,
    );
  });
  test("a site's numbered build label keeps the deployed revision and memory checks", () => {
    const SHORT = `${commit.slice(0, 7)}-site1`;
    expect(run({ SHORT })).toContain(`-f expected_sha=${commit}`);
    expect(run({ SHORT: `${commit.slice(0, 7)}-abcdef1` })).toContain(`-f expected_sha=${commit}`);
    expect(run({ SHORT: "14d2b84-site1" })).not.toContain("workflow run");
    expect(run({ SHORT, BRAIN: "portable" })).not.toContain("workflow run");
  });
  test("waits until the newest release is six hours old, unless MIN_HOURS says otherwise", () => {
    const hoursAgo = (h: number) => new Date(Date.now() - h * 60 * 60 * 1000 - 60_000).toISOString();
    expect(run({ LAST_AT: hoursAgo(5) })).not.toContain("workflow run");
    expect(run({ LAST_AT: hoursAgo(6) })).toContain(
      `gh workflow run desktop.yml -R DougBotAPP/DougBot --ref main -f release=auto -f platforms=all -f expected_sha=${commit}`,
    );
    expect(run({ LAST_AT: hoursAgo(1), MIN_HOURS: "0" })).toContain("workflow run desktop.yml");
  });
  test("a release date that can't be read never holds a release", () => {
    expect(run({ LAST_AT: "not-a-date" })).toContain("workflow run desktop.yml");
  });
  test("does not start while unhealthy, behind main, unchanged, already running or in dry-run mode", () => {
    for (const env of [
      { STATUS: "waiting" },
      { BRAIN: "portable" },
      { BRAIN: "unavailable" },
      { BRAIN: "" },
      { SHORT: "badcafe" },
      { CHANGED: "0" },
      { ACTIVE: "1" },
      { DRY_RUN: "1" },
    ]) {
      expect(run(env)).not.toContain("workflow run");
    }
  });
});

test("Windows signing accepts only the installers and feed checked by the Windows build", () => {
  type Job = { steps: { id?: string; run?: string; env?: { MANIFEST?: string } }[]; needs: string[] };
  const { jobs } = Bun.YAML.parse(readFileSync(join(root, ".github/workflows/desktop.yml"), "utf8")) as {
    jobs: Record<string, Job>;
  };
  const pack = jobs.windows.steps.find((step) => step.id === "package")?.run;
  const verify = jobs["windows-sign"].steps.find((step) => step.env?.MANIFEST)?.run;
  if (!pack || !verify) throw new Error("missing Windows packaging or verification step");
  for (const job of ["windows-bridge", "publish"]) expect(jobs[job].needs).toContain("windows-sign");

  const cwd = mkdtempSync(join(dir, "windows-sign-"));
  const version = "9.9.9";
  const release = join(cwd, "apps/desktop/release");
  const checker = "apps/desktop/scripts/check-feed.ts";
  mkdirSync(release, { recursive: true });
  mkdirSync(join(cwd, "apps/desktop/scripts"), { recursive: true });
  copyFileSync(join(root, checker), join(cwd, checker));
  const files = ["x64", "arm64"].map((arch) => {
    const url = `DougBot_${version}_${arch}-setup.exe`;
    writeFileSync(join(release, url), arch);
    writeFileSync(join(release, `${url}.blockmap`), "map");
    return { url, sha512: createHash("sha512").update(arch).digest("base64"), size: arch.length };
  });
  const feed = JSON.stringify({ version, files });
  writeFileSync(join(release, "latest.yml"), feed);
  const output = join(cwd, "output");
  const run = (script: string, manifest = "") =>
    Bun.spawnSync(["bash", "-eo", "pipefail", "-c", script], {
      cwd,
      env: { PATH: process.env.PATH, VERSION: version, GITHUB_OUTPUT: output, MANIFEST: manifest },
    }).exitCode;
  expect(run(pack)).toBe(0);
  const manifest = readFileSync(output, "utf8")
    .trim()
    .replace(/^manifest=/, "");
  expect(run(verify, manifest)).toBe(0);
  writeFileSync(join(cwd, "out/latest.yml"), `${feed}\n`);
  expect(run(verify, manifest)).not.toBe(0);
  writeFileSync(join(cwd, "out/latest.yml"), feed);
  for (const { url } of files) {
    const installer = join(cwd, "out", url);
    writeFileSync(installer, "changed");
    expect(run(verify, manifest)).not.toBe(0);
    copyFileSync(join(release, url), installer);
  }
});

describe("desktop bridge fixtures", () => {
  const bin = join(dir, "bridge-bin");
  beforeAll(() => {
    stub(bin, "curl", `#!/bin/bash\nif [[ $SITE == down ]]; then exit 22; fi\nprintf site > "\${!#}"\n`);
    stub(bin, "gh", `#!/bin/bash\n[[ $REPOSITORY == up ]] || exit 1\nprintf "%s" "$*" > "\${!#}"\n`);
  });

  for (const [platform, file] of [
    ["Windows", "DougBot_0.8.19_x64-setup.exe"],
    ["Linux", "DougBot_0.8.19_amd64.AppImage"],
  ] as const) {
    test(`${platform} prefers the site, falls back to the exact release and fails if both are down`, () => {
      const temp = mkdtempSync(join(dir, "bridge fixture "));
      const output = join(temp, "output");
      const installer = join(temp, file);
      const fetchFixture = (site: string, repository: string) => {
        writeFileSync(output, "");
        return Bun.spawnSync(["bash", join(root, "deploy/desktop/bridge-fixture.sh")], {
          env: {
            PATH: `${bin}:${process.env.PATH}`,
            SITE: site,
            REPOSITORY: repository,
            RUNNER_OS: platform,
            RUNNER_TEMP: temp,
            GITHUB_REPOSITORY: "owner/builds",
            GITHUB_OUTPUT: output,
          },
        }).exitCode;
      };
      expect(fetchFixture("up", "down")).toBe(0);
      expect(readFileSync(installer, "utf8")).toBe("site");
      expect(fetchFixture("down", "up")).toBe(0);
      expect(readFileSync(installer, "utf8")).toBe(
        `release download dougbot-desktop-v0.8.19 --repo owner/builds --pattern ${file} --clobber --output ${installer}`,
      );
      expect(readFileSync(output, "utf8")).toBe(`installer=${installer}\n`);
      expect(fetchFixture("down", "down")).not.toBe(0);
      expect(readFileSync(output, "utf8")).toBe("");
    });
  }
});

// deploy.sh itself, run against git repositories of its own and a stand-in for docker that records every call.
describe("deploy/deploy.sh", () => {
  const origin = join(dir, "origin.git");
  const bin = join(dir, "bin");
  const identity = {
    GIT_AUTHOR_NAME: "test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };
  const commits = { first: "", second: "", third: "" };
  let runs = 0;

  function git(cwd: string, ...args: string[]): string {
    const run = Bun.spawnSync(["git", ...args], { cwd, env: { ...process.env, ...identity } });
    if (run.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr.toString()}`);
    return run.stdout.toString().trim();
  }

  function commit(work: string, notes: string): string {
    writeFileSync(join(work, "notes"), notes);
    git(work, "add", "-A");
    git(work, "commit", "--quiet", "-m", notes);
    return git(work, "rev-parse", "HEAD");
  }

  beforeAll(() => {
    git(dir, "init", "--quiet", "--bare", "--initial-branch=main", origin);
    const work = join(dir, "work");
    git(dir, "clone", "--quiet", origin, work);
    mkdirSync(join(work, "deploy/speech"), { recursive: true });
    copyFileSync(join(root, "deploy/deploy.sh"), join(work, "deploy/deploy.sh"));
    writeFileSync(join(work, "deploy/speech/Dockerfile"), "FROM scratch\n");
    writeFileSync(join(work, ".gitignore"), ".env\n");
    commits.first = commit(work, "first");
    commits.second = commit(work, "second");
    // A later version whose compose file has a service the versions before it don't have.
    writeFileSync(join(work, "services"), "postgres\ndougbot\nnewcomer\nspeech\n");
    commits.third = commit(work, "third");
    git(work, "push", "--quiet", "origin", "HEAD:main");

    // `compose config` answers as for an .env with DOUGBOT_IMAGE=dougbot:current and no backup profile, or with the
    // services in the checkout's `services`, else the state's. Files in the state make the speech image's build, the
    // speech service's start or the app's health check fail.
    stub(
      bin,
      "docker",
      `#!/usr/bin/env bash
set -euo pipefail
state=$STUB_STATE
printf '%s\\n' "\${DOUGBOT_IMAGE:+DOUGBOT_IMAGE=$DOUGBOT_IMAGE }docker $*" >>"$state/calls"
id_of() { awk -v tag="$1" '$1 == tag { id = $2 } END { if (id == "") exit 1; print id }' "$state/tags"; }
tag() { { grep -v "^$1 " "$state/tags" || true; echo "$1 $2"; } >"$state/tags.new" && mv "$state/tags.new" "$state/tags"; }
case "$*" in
"compose config --images") echo pgvector/pgvector:0.8.7-pg18; sed -n 's/^DOUGBOT_IMAGE=//p' .env ;;
"compose config --services") cat services 2>/dev/null || cat "$state/services" 2>/dev/null || printf 'postgres\\ndougbot\\n' ;;
"image inspect --format {{index"*) cat "$state/speech-label" 2>/dev/null ;;
"image inspect --format "*) id_of "$5" ;;
"run --rm --network none --entrypoint cat dougbot:current "*) cat "$state/team" 2>/dev/null ;;
"build "*" -") cat >"$state/dockerfile" && tag dougbot:next sha256:versioned ;;
"build "*" deploy/speech") [[ ! -f $state/speech-fails ]] && echo "\${4#*=}" >"$state/speech-label" ;;
"compose up --detach speech"*) [[ ! -f $state/speech-down ]] ;;
"compose up --detach --wait "*) [[ ! -f $state/unhealthy ]] ;;
"build "*) { [[ ! -f .source-offer/commit.tar ]] || git get-tar-commit-id <.source-offer/commit.tar >"$state/exported"; } && tag dougbot:next sha256:new ;;
"tag "*) tag "$3" "$(id_of "$2" || echo "$2")" ;;
"compose exec -T postgres sh -c "*)
  left=$(cat "$state/dumping")
  if ((left > 0)); then echo $((left - 1)) >"$state/dumping" && echo 1; fi ;;
esac
`,
    );
    stub(bin, "sleep", `#!/bin/sh\necho "sleep $*" >>"$STUB_STATE/calls"\n`);
  });

  /**
   * A server's checkout at `at` with this .env, where `dougbot:current` is the image `sha256:old`, and the next
   * `dumping` looks at the database find a dump running.
   */
  function server(at: string, env: string, dumping = 0) {
    runs += 1;
    const path = join(dir, `server-${runs}`);
    const state = join(dir, `state-${runs}`);
    git(dir, "clone", "--quiet", origin, path);
    git(path, "checkout", "--quiet", "--detach", at);
    writeFileSync(join(path, ".env"), env);
    mkdirSync(state);
    writeFileSync(join(state, "tags"), "dougbot:current sha256:old\n");
    writeFileSync(join(state, "calls"), "");
    writeFileSync(join(state, "dumping"), String(dumping));
    return {
      state,
      head: () => git(path, "rev-parse", "HEAD"),
      deploy(args: string[]) {
        const run = Bun.spawnSync(["bash", join(path, "deploy/deploy.sh"), ...args], {
          cwd: dir,
          env: { PATH: `${bin}:${process.env.PATH}`, HOME: dir, STUB_STATE: state, ...identity },
        });
        const calls = readFileSync(join(state, "calls"), "utf8").split("\n").filter(Boolean);
        return { code: run.exitCode, out: `${run.stdout}${run.stderr}`, calls };
      },
    };
  }

  const cloud = [
    "DOUGBOT_IMAGE=dougbot:current",
    "RUN_MIGRATIONS_ON_BOOT=false",
    "MACHINE_PROVISIONING=external",
    "S3_ENDPOINT=https://account.r2.cloudflarestorage.com",
    'S3_BUCKET="dougbot-files"',
    "S3_ACCESS_KEY_ID=key",
    "S3_SECRET_ACCESS_KEY=secret",
  ];

  test("a server pinned to the previous local tag can update and keep its rollback image", () => {
    const at = server(commits.first, "DOUGBOT_IMAGE=agentes:current\nRUN_MIGRATIONS_ON_BOOT=false\n");
    writeFileSync(join(at.state, "tags"), "agentes:current sha256:old\n");
    const run = at.deploy([commits.second]);
    expect(run.code).toBe(0);
    expect(run.calls).toContain("docker tag dougbot:next agentes:current");
    expect(run.calls).toContain("docker tag sha256:old agentes:previous");
  });

  test("a Cloud server with its files' bucket: built, migrated before the switch, up with a wait past the image's start period", () => {
    const at = server(commits.first, `${cloud.join("\n")}\n`);
    const { code, out, calls } = at.deploy([commits.second]);
    expect({ code, out }).toMatchObject({ code: 0 });
    expect(at.head()).toBe(commits.second);
    expect(calls.join("\n")).not.toContain("agentes");
    // The image is told its commit and gets that commit's own export for the source offer (ADR doug-0125).
    expect(calls.find((call) => call.startsWith("docker build --tag dougbot:next "))).toContain(
      `DOUG_COMMIT=${commits.second} `,
    );
    expect(readFileSync(join(at.state, "exported"), "utf8").trim()).toBe(commits.second);
    const steps = [
      "docker build --tag dougbot:next --build-arg DOUG_COMMIT=",
      "DOUGBOT_IMAGE=dougbot:next docker compose run --rm dougbot migrate",
      "docker tag dougbot:next dougbot:current",
      "docker compose up --detach --wait --wait-timeout ",
    ].map((step) => calls.findIndex((call) => call.startsWith(step)));
    expect(steps.filter((index) => index < 0)).toEqual([]);
    expect(steps).toEqual([...steps].sort((a, b) => a - b));
    // A version that boots slowly but well is not rolled back: the wait outlasts the health check's start period.
    const wait = Number(/--wait-timeout (\d+)/.exec(calls[steps[3] ?? -1] ?? "")?.[1]);
    const startPeriod = Number(/--start-period=(\d+)s/.exec(readFileSync(join(root, "Dockerfile"), "utf8"))?.[1]);
    expect(startPeriod).toBeGreaterThan(0);
    expect(wait).toBeGreaterThan(startPeriod);
  });

  test("an image that went without the Doug team deploys, and the last lines say why", () => {
    const at = server(commits.first, `${cloud.join("\n")}\n`);
    writeFileSync(join(at.state, "team"), "WARNING: doug team: this image goes WITHOUT the Doug team: no texts\n");
    const { code, out } = at.deploy([commits.second]);
    expect(code).toBe(0);
    expect(out.trim().split("\n").at(-1)).toBe(
      "deploy: WARNING: doug team: this image goes WITHOUT the Doug team: no texts",
    );
  });

  test("a Cloud server without its files' bucket stops before anything is built: files would live on its disk alone", () => {
    for (const lacking of ["S3_BUCKET", "S3_SECRET_ACCESS_KEY"]) {
      const env = cloud.map((line) => (line.replace(/"/g, "").startsWith(`${lacking}=`) ? `${lacking}=` : line));
      const at = server(commits.first, `${env.join("\n")}\n`);
      const { code, out, calls } = at.deploy([commits.second]);
      expect(code).toBe(1);
      expect(out).toContain(`MACHINE_PROVISIONING=external, so files go to the S3_* bucket, and it lacks ${lacking}`);
      expect(out).toContain("Files already on this server's disk are not moved");
      expect(at.head()).toBe(commits.first);
      expect(calls.filter((call) => call.startsWith("docker build") || call.includes(" migrate"))).toEqual([]);
    }
    // A test server that keeps its files on its disk on purpose says so, and deploys without a bucket.
    const test = cloud.filter((line) => !line.startsWith("S3_")).concat("FILES_ON_DISK=accepted");
    expect(server(commits.first, `${test.join("\n")}\n`).deploy([commits.second]).code).toBe(0);
    // A self-hosted server keeps its files where it likes (FILES_DIR or Postgres).
    const selfHosted = server(commits.first, "DOUGBOT_IMAGE=dougbot:current\nRUN_MIGRATIONS_ON_BOOT=false\n");
    expect(selfHosted.deploy([commits.second]).code).toBe(0);
  });

  test("a version as the second argument goes into the image as APP_VERSION, through the commit's own script", () => {
    const env = "DOUGBOT_IMAGE=dougbot:current\nRUN_MIGRATIONS_ON_BOOT=false\n";
    const at = server(commits.first, env);
    const { code, out, calls } = at.deploy([commits.second, "2026.10.31.4"]);
    expect({ code, out }).toMatchObject({ code: 0 });
    expect(out).toContain("(2026.10.31.4) is live");
    const steps = [
      "docker build --tag dougbot:next --build-arg DOUG_COMMIT=",
      "docker build --quiet --tag dougbot:next -",
      "DOUGBOT_IMAGE=dougbot:next docker compose run --rm dougbot migrate",
    ].map((step) => calls.findIndex((call) => call.startsWith(step)));
    expect(steps.filter((index) => index < 0)).toEqual([]);
    expect(steps).toEqual([...steps].sort((a, b) => a - b));
    expect(readFileSync(join(at.state, "dockerfile"), "utf8")).toBe(
      "FROM dougbot:next\nENV APP_VERSION=2026.10.31.4\n",
    );

    // Without one, the image is the commit's build alone, as before.
    const plain = server(commits.first, env).deploy([commits.second]);
    expect(plain.code).toBe(0);
    expect(plain.calls.filter((call) => call.endsWith(" -"))).toEqual([]);

    const bad = server(commits.first, env);
    const refused = bad.deploy([commits.second, "1.0; rm -rf /"]);
    expect(refused.code).toBe(2);
    expect(refused.out).toContain("not a version");
    expect(refused.calls).toEqual([]);
  });

  test("the speech service never holds the app: built only when deploy/speech changed, started once the app is live, its failures only said", () => {
    const env =
      "DOUGBOT_IMAGE=dougbot:current\nRUN_MIGRATIONS_ON_BOOT=false\nDOUGBOT_SPEECH_IMAGE=dougbot-speech:current\n";
    const withSpeech = (...trouble: string[]) => {
      const at = server(commits.first, env);
      writeFileSync(join(at.state, "services"), "postgres\ndougbot\nspeech\n");
      for (const file of trouble) writeFileSync(join(at.state, file), "");
      return at;
    };
    const index = (calls: string[], start: string) => calls.findIndex((call) => call.startsWith(start));

    const at = withSpeech();
    const first = at.deploy([commits.second]);
    expect({ code: first.code, out: first.out }).toMatchObject({ code: 0 });
    const tree = git(join(dir, `server-${runs}`), "rev-parse", "HEAD:deploy/speech");
    const build = `docker build --quiet --label dougbot.speech=${tree} --tag dougbot-speech:current deploy/speech`;
    // The app's wait names its services, never speech, and the speech image builds only after the app is live.
    expect(first.calls).toContain("docker compose up --detach --wait --wait-timeout 150 postgres dougbot");
    expect(index(first.calls, build)).toBeGreaterThan(index(first.calls, "docker compose up --detach --wait"));
    expect(index(first.calls, "docker compose up --detach speech")).toBeGreaterThan(index(first.calls, build));
    expect(first.out).toContain("building the speech image");
    // The next deploy of the same folder finds its label and builds nothing.
    const again = at.deploy([commits.second]);
    expect(again.calls.filter((call) => call.endsWith(" deploy/speech"))).toHaveLength(1);

    for (const [trouble, said] of [
      ["speech-fails", "the speech image didn't build"],
      ["speech-down", "the speech service didn't start"],
    ]) {
      const run = withSpeech(trouble).deploy([commits.second]);
      expect({ code: run.code }).toEqual({ code: 0 });
      expect(run.out).toContain(said);
      expect(run.out).toContain("is live");
    }

    for (const services of ["speech-pointer", "speech speech-pointer"]) {
      const dedicated = withSpeech();
      writeFileSync(join(dedicated.state, "services"), `postgres\ndougbot\n${services.split(" ").join("\n")}\n`);
      const result = dedicated.deploy([commits.second]);
      expect(result.code).toBe(0);
      expect(result.calls).toContain("docker compose up --detach --wait --wait-timeout 150 postgres dougbot");
      expect(result.calls).toContain(`docker compose up --detach ${services}`);
      expect(result.calls.filter((call) => call === build)).toHaveLength(1);
    }

    // An app that doesn't get healthy goes back without speech, which is neither built nor started.
    const failed = withSpeech("unhealthy").deploy([commits.second]);
    expect(failed.code).toBe(1);
    expect(failed.calls.filter((call) => call.startsWith("docker compose up --detach --wait"))).toEqual([
      "docker compose up --detach --wait --wait-timeout 150 postgres dougbot",
      "docker compose up --detach --wait --wait-timeout 150 postgres dougbot",
    ]);
    expect(failed.calls.filter((call) => call.includes("speech"))).toEqual([]);
  });

  test("a rollback brings up the previous version's own services, never ones only the new compose file has", () => {
    const at = server(commits.second, "DOUGBOT_IMAGE=dougbot:current\nRUN_MIGRATIONS_ON_BOOT=false\n");
    writeFileSync(join(at.state, "unhealthy"), "");
    const run = at.deploy([commits.third]);
    expect(run.code).toBe(1);
    expect(at.head()).toBe(commits.second);
    expect(run.calls.filter((call) => call.startsWith("docker compose up --detach --wait"))).toEqual([
      "docker compose up --detach --wait --wait-timeout 150 postgres dougbot newcomer",
      "docker compose up --detach --wait --wait-timeout 150 postgres dougbot",
    ]);
  });

  test("a dump in progress holds every table: the migration waits for it to end, and one that outlasts the wait stops the deploy", () => {
    const env = "DOUGBOT_IMAGE=dougbot:current\nRUN_MIGRATIONS_ON_BOOT=false\n";
    const looks = (calls: string[]) =>
      calls.flatMap((call) =>
        call.startsWith("docker compose exec -T postgres sh -c") ? ["look"] : call.startsWith("sleep ") ? [call] : [],
      );

    const at = server(commits.first, env, 2);
    const { code, out, calls } = at.deploy([commits.second]);
    expect({ code, out }).toMatchObject({ code: 0 });
    const migrate = calls.findIndex((call) => call.includes(" migrate"));
    expect(calls.find((call) => call.startsWith("docker compose exec -T postgres"))).toContain(
      'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB"',
    );
    expect(looks(calls.slice(0, migrate))).toEqual(["look", "sleep 10", "look", "sleep 10", "look"]);
    expect(looks(calls.slice(migrate))).toEqual([]);

    const stuck = server(commits.first, env, 1000);
    const run = stuck.deploy([commits.second]);
    expect(run.code).toBe(1);
    expect(run.out).toContain("a dump of the database is still running after 5 minutes");
    expect(run.calls.filter((call) => call.includes(" migrate") || call.startsWith("docker tag"))).toEqual([]);
    expect(stuck.head()).toBe(commits.first);
  });
});

// The backup service's schedule, with stand-ins for the clock, the bucket and the wait: the stand-in for `sleep`
// writes down how long the service would wait for its next dump, then stops it.
describe("deploy/backup/backup.sh", () => {
  const bin = join(dir, "backup-bin");
  // Thursday 2026-10-29, 10:20 UTC.
  const now = Date.UTC(2026, 9, 29, 10, 20) / 1000;

  beforeAll(() => {
    copyFileSync(join(root, "deploy/backup/backup.sh"), join(dir, "backup.sh"));
    chmodSync(join(dir, "backup.sh"), 0o755);
    // A dump from a moment ago is in the bucket, so the service goes straight to its schedule.
    stub(
      bin,
      "rclone",
      `#!/bin/sh\necho "$*" >>"$STUB_STATE/rclone"\ncase "$*" in *lsf*) echo dougbot-20261029-100000.dump ;; esac\n`,
    );
    stub(bin, "date", `#!/bin/sh\ncase "$*" in *+%s*) echo "${now}" ;; *) exec /bin/date "$@" ;; esac\n`);
    stub(bin, "sleep", `#!/bin/sh\necho "$1" >"$STUB_STATE/sleep"\nkill -TERM "$PPID"\n`);
  });

  function schedule(hours?: string) {
    const state = mkdtempSync(join(dir, "backup-"));
    const run = Bun.spawnSync(["sh", join(dir, "backup.sh")], {
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        STUB_STATE: state,
        S3_BACKUP_BUCKET: "backups",
        ...(hours === undefined ? {} : { BACKUP_INTERVAL_HOURS: hours }),
      },
      timeout: 10_000,
    });
    return {
      err: run.stderr.toString(),
      maxAge: /--max-age (\S+)/.exec(readFileSync(join(state, "rclone"), "utf8"))?.[1],
      sleep: Number(readFileSync(join(state, "sleep"), "utf8")),
    };
  }

  test("a dump a day at 03:00 UTC by default; BACKUP_INTERVAL_HOURS dumps every that many hours from then", () => {
    // Until tomorrow 03:00; a dump younger than 26 hours at start counts.
    expect(schedule()).toMatchObject({ maxAge: "26h", sleep: 16 * 3600 + 40 * 60 });
    // Until 11:00.
    expect(schedule("1")).toMatchObject({ maxAge: "3h", sleep: 40 * 60 });
    // 03:00, 09:00, 15:00, 21:00: until 15:00.
    expect(schedule("6")).toMatchObject({ maxAge: "8h", sleep: 4 * 3600 + 40 * 60 });
  });

  test("an interval that isn't a whole number of hours says so and keeps a dump a day", () => {
    for (const hours of ["abc", "0", "1.5"]) {
      const run = schedule(hours);
      expect(run.err).toContain(`BACKUP_INTERVAL_HOURS=${hours} is not a whole number of hours`);
      expect(run).toMatchObject({ maxAge: "26h", sleep: 16 * 3600 + 40 * 60 });
    }
  });

  // One dump right away, with stand-ins for pg_dump, age and the bucket: what went up, and under which name.
  function once(recipient?: string) {
    const state = mkdtempSync(join(dir, "once-"));
    const own = join(dir, "once-bin");
    stub(
      own,
      "pg_dump",
      `#!/bin/sh\nfor a in "$@"; do case "$a" in --file=*) echo plain >"\${a#--file=}" ;; esac; done\n`,
    );
    stub(own, "age", `#!/bin/sh\nprintf '%s' "$*" >"$STUB_STATE/age"\n{ echo encrypted; cat; }\n`);
    // The WhatsApp gateway's databases, listed with psql since the backup takes them too: none here.
    stub(own, "psql", "#!/bin/sh\nexit 0\n");
    stub(
      own,
      "rclone",
      `#!/bin/sh\nprintf '%s\\n' "$*" >>"$STUB_STATE/rclone"\ncase "$1" in copyto) cat "$2" >"$STUB_STATE/uploaded" ;; esac\n`,
    );
    const run = Bun.spawnSync(["sh", join(dir, "backup.sh"), "now"], {
      env: {
        PATH: `${own}:${process.env.PATH}`,
        STUB_STATE: state,
        DATABASE_URL: "postgres://test",
        S3_BACKUP_BUCKET: "backups",
        ...(recipient === undefined ? {} : { BACKUP_AGE_RECIPIENT: recipient }),
      },
      timeout: 10_000,
    });
    const read = (name: string) => (existsSync(join(state, name)) ? readFileSync(join(state, name), "utf8") : "");
    const calls = read("rclone").split("\n").filter(Boolean);
    return {
      code: run.exitCode,
      out: run.stdout.toString(),
      age: read("age"),
      uploaded: read("uploaded"),
      copyto: calls.find((call) => call.startsWith("copyto")),
      // The retention, which covers both names so a bucket that switches encryption keeps its cleanup.
      retention: calls.find((call) => call.startsWith("delete")),
    };
  }

  test("BACKUP_AGE_RECIPIENT encrypts the dump to that public key and uploads it as .dump.age", () => {
    const run = once("age1test");
    expect({ code: run.code, age: run.age, uploaded: run.uploaded }).toEqual({
      code: 0,
      age: "--encrypt --recipient age1test",
      uploaded: "encrypted\nplain\n",
    });
    expect(run.copyto).toMatch(/^copyto \/tmp\/dougbot\.dump\.age :s3:backups\/dougbot-\d{8}-\d{6}\.dump\.age$/);
    expect(run.out).toMatch(/dougbot-\d{8}-\d{6}\.dump\.age uploaded/);
    expect(run.retention).toContain("--include dougbot-*.dump.age");
  });

  test("without BACKUP_AGE_RECIPIENT the dump goes up as pg_dump wrote it", () => {
    const run = once();
    expect({ code: run.code, age: run.age, uploaded: run.uploaded }).toEqual({
      code: 0,
      age: "",
      uploaded: "plain\n",
    });
    expect(run.copyto).toMatch(/^copyto \/tmp\/dougbot\.dump :s3:backups\/dougbot-\d{8}-\d{6}\.dump$/);
    expect(run.out).toMatch(/dougbot-\d{8}-\d{6}\.dump uploaded/);
    expect(run.retention).toContain("--include dougbot-*.dump ");
    expect(run.retention).not.toContain("agentes-");
  });
});
