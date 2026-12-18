import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const script = join(root, "deploy/updater/update.sh");
const dir = mkdtempSync(join(tmpdir(), "dougbot-updater-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** An executable stand-in on a PATH of its own. */
function stub(bin: string, name: string, body: string) {
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, name), body);
  chmodSync(join(bin, name), 0o755);
}

const bin = join(dir, "bin");
// docker: answers from files in $STUB_STATE and records every call, with DOUGBOT_IMAGE when a call sets it.
stub(
  bin,
  "docker",
  `#!/usr/bin/env bash
state=$STUB_STATE
all=$*
printf '%s\\n' "\${DOUGBOT_IMAGE:+DOUGBOT_IMAGE=$DOUGBOT_IMAGE }docker $*" >>"$state/calls"
printf '%s %s\\n' "$PWD" "\${COMPOSE_FILE:-}" >"$state/where"
val() { cat "$state/$1" 2>/dev/null; }
case "$*" in
*'"com.docker.compose.project"'*) echo dougbot ;;
*'"com.docker.compose.project.working_dir"'*) echo "\${STUB_LABEL_DIR:-$STUB_WORK}" ;;
*'"com.docker.compose.project.config_files"'*) echo "\${STUB_LABEL_FILES:-$STUB_WORK/docker-compose.yml}" ;;
"inspect --format {{.Config.Image}} meet-"*) echo "ghcr.io/dougbotapp/\${all##*meet-}:latest" ;;
*'.Config.Image'*) echo docker:cli ;;
*'.Mounts'*) echo /var/run/docker.sock ;;
"compose config --services") [[ -f $state/no_postgres ]] || echo postgres; printf 'updater\\ndougbot\\ncaddy\\nwhatsapp-db\\nwhatsapp\\n'; val meeting_services ;;
"compose config --quiet") exit "$(val config_fails || echo 0)" ;;
"compose ps --quiet dougbot") echo app1 ;;
"inspect --format {{.Image}} app1") val running ;;
"compose ps --quiet meeting-"*) [[ -f $state/meetings_stopped ]] || echo "meet-\${all##* }" ;;
"inspect --format {{.Image}} meet-"*) val meeting_running ;;
"image inspect --format {{.Id}} "*/meeting-*) val meeting_latest ;;
"compose exec -T meeting-bot bun "*) printf '{"busy":%s}' "$(val meeting_busy || echo false)" ;;
"compose up --detach --no-deps meeting"*) exit "$(val meeting_fails || echo 0)" ;;
"pull --quiet "*) exit "$(val pull_fails || echo 0)" ;;
"image inspect --format {{.Id}} "*) val latest ;;
"compose run --rm --no-deps -T dougbot migrate")
  [[ -f $state/migrate_adds ]] && cp "$state/migrate_adds" "$state/migrations"
  exit "$(val migrate_fails || echo 0)" ;;
"compose exec -T postgres sh -c "*__drizzle_migrations*) val migrations || echo 7 ;;
"compose exec -T postgres sh -c "*pg_dump*) [[ -f $state/dump_fails ]] && { printf 'PGDMP-half'; exit 1; }; printf 'PGDMP-%s' "$(val migrations || echo 7)" ;;
"compose exec -T postgres sh -c "*pg_restore*) cat >"$state/restored"; [[ -f $state/restore_fails ]] && exit 1; printf 'dougbot_rolled_back_20261217000000' ;;
"compose pull --quiet whatsapp") exit "$(val whatsapp_pull_fails || echo 0)" ;;
"compose up --detach whatsapp") exit "$(val whatsapp_fails || echo 0)" ;;
"compose up --detach --remove-orphans --wait"*) [[ -n \${DOUGBOT_IMAGE:-} ]] && exit 0; exit "$(val up_fails || echo 0)" ;;
"tag "*) exit "$(val tag_fails || echo 0)" ;;
esac
exit 0
`,
);
// wget: the app's health (always ready) or the compose file at its address ($STUB_STATE/served).
stub(
  bin,
  "wget",
  `#!/usr/bin/env bash
out=-
while [[ $# -gt 1 ]]; do
  [[ $1 == -O ]] && { out=$2; shift; }
  shift
done
case $1 in
*/api/health) printf '{"status":"ok","restart":"ready"}' ;;
*) [[ -f $STUB_STATE/served ]] || exit 1; cp "$STUB_STATE/served" "$out" ;;
esac
`,
);

const OLD = "sha256:1111111111111111111111111111111111111111111111111111111111111111";
const NEW = "sha256:2222222222222222222222222222222222222222222222222222222222222222";
const OLD_COMPOSE = "services:\n  dougbot: {}\n";
const NEW_COMPOSE = "services:\n  dougbot: {}\n  updater: {}\n";

let n = 0;
let state = "";
let work = "";

beforeEach(() => {
  n += 1;
  state = join(dir, `state-${n}`);
  work = join(dir, `work-${n}`);
  mkdirSync(state, { recursive: true });
  mkdirSync(work, { recursive: true });
  writeFileSync(join(work, "docker-compose.yml"), OLD_COMPOSE);
  writeFileSync(join(state, "running"), `${OLD}\n`);
  writeFileSync(join(state, "latest"), `${NEW}\n`);
  writeFileSync(join(state, "served"), NEW_COMPOSE);
});

function run(env: Record<string, string> = {}) {
  const result = Bun.spawnSync(["sh", script], {
    env: {
      PATH: `${bin}:${process.env.PATH}`,
      STUB_STATE: state,
      STUB_WORK: work,
      UPDATER_ONCE: "1",
      UPDATER_SELF: "self1",
      UPDATER_STATE: join(state, "updater"),
      UPDATER_PROJECT: work,
      UPDATER_TICK: "0",
      ...env,
    },
  });
  const out = result.stdout.toString() + result.stderr.toString();
  if (result.exitCode !== 0) throw new Error(out);
  return { out, calls: existsSync(join(state, "calls")) ? readFileSync(join(state, "calls"), "utf8") : "" };
}
const compose = () => readFileSync(join(work, "docker-compose.yml"), "utf8");
const skip = () => join(state, "updater", "skip");

describe("deploy/updater/update.sh", () => {
  test("travels inside docker-compose.yml, as `bun run sync:updater` writes it", () => {
    const file = Bun.YAML.parse(readFileSync(join(root, "docker-compose.yml"), "utf8")) as {
      services: Record<string, { configs?: { source: string; target: string }[]; volumes?: string[] }>;
      configs: Record<string, { content: string }>;
      volumes: Record<string, unknown>;
    };
    // Compose turns $$ into $.
    expect(file.configs["updater-script"]?.content.replaceAll("$$", "$")).toBe(readFileSync(script, "utf8"));
    expect(file.services.updater?.configs).toEqual([{ source: "updater-script", target: "/updater/update.sh" }]);
    expect(file.services.updater?.volumes).toContain(".:/project");
    expect(Object.keys(file.volumes)).toContain("updater-state");
  });

  test("the same image: nothing more than a pull", () => {
    writeFileSync(join(state, "latest"), `${OLD}\n`);
    const { calls } = run();
    expect(calls).toContain("docker pull --quiet ghcr.io/dougbotapp/dougbot:latest");
    expect(calls).not.toContain("migrate");
    expect(calls).not.toContain("USR2");
    expect(compose()).toBe(OLD_COMPOSE);
  });

  test("a new image: the compose file, the migration, the announced restart, the swap", () => {
    const { calls, out } = run();
    expect(compose()).toBe(NEW_COMPOSE);
    const order = [
      "docker compose run --rm --no-deps -T dougbot migrate",
      "docker exec app1 sh -c kill -USR2 1",
      // Every service but the updater itself, which a container of its own recreates after.
      "docker compose up --detach --remove-orphans --wait --wait-timeout 150 postgres dougbot caddy",
      "docker run --detach --rm",
    ].map((line) => calls.indexOf(line));
    expect(order.every((at) => at >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    // Never `docker kill`: a container signalled that way isn't restarted by Docker after a reboot.
    expect(calls).not.toContain("docker kill");
    expect(out).toContain("updated to 222222222222");
    expect(existsSync(skip())).toBe(false);
  });

  test("the WhatsApp gateway comes up after the app, outside the wait that decides a rollback", () => {
    writeFileSync(join(state, "whatsapp_fails"), "1");
    const { calls, out } = run();
    const up = calls.indexOf(
      "docker compose up --detach --remove-orphans --wait --wait-timeout 150 postgres dougbot caddy\n",
    );
    const whatsapp = calls.indexOf("docker compose up --detach whatsapp");
    expect(up).toBeGreaterThanOrEqual(0);
    expect(whatsapp).toBeGreaterThan(up);
    // A gateway that doesn't start is said, and the app stays on the new version.
    expect(out).toContain("the WhatsApp gateway didn't start");
    expect(out).toContain("updated to 222222222222");
    expect(existsSync(skip())).toBe(false);
  });

  test("the WhatsApp gateway's image is pulled before it comes up, so :latest doesn't stay on install day", () => {
    const { calls } = run();
    const pull = calls.indexOf("docker compose pull --quiet whatsapp");
    const up = calls.indexOf("docker compose up --detach whatsapp");
    expect(pull).toBeGreaterThanOrEqual(0);
    expect(up).toBeGreaterThan(pull);
  });

  test("a WhatsApp pull that fails is said and the gateway still comes up on the image here", () => {
    writeFileSync(join(state, "whatsapp_pull_fails"), "1");
    const { calls, out } = run();
    expect(out).toContain("couldn't pull a new WhatsApp gateway image");
    expect(calls).toContain("docker compose up --detach whatsapp");
    expect(out).toContain("updated to 222222222222");
  });

  test("after a swap that worked, old DougBot images are pruned, by the image's label", () => {
    const { calls } = run();
    const up = calls.indexOf("docker compose up --detach --remove-orphans --wait");
    const prune = calls.indexOf(
      "docker image prune --force --filter label=org.opencontainers.image.source=https://github.com/DougBotAPP/dougbot",
    );
    expect(up).toBeGreaterThanOrEqual(0);
    expect(prune).toBeGreaterThan(up);
  });

  test("the image before keeps a tag of this machine, so pruning leaves what a rollback needs", () => {
    const { calls, out } = run();
    const tag = calls.indexOf(`docker tag ${OLD} dougbot-previous:latest`);
    const prune = calls.indexOf("docker image prune --force --filter label=");
    expect(tag).toBeGreaterThanOrEqual(0);
    expect(prune).toBeGreaterThan(tag);
    // Only the dangling images of DougBot's own label: never `-a`, never another project's images.
    const line = calls.split("\n").find((l) => l.includes("image prune")) ?? "";
    expect(line).toBe(
      "docker image prune --force --filter label=org.opencontainers.image.source=https://github.com/DougBotAPP/dougbot",
    );
    expect(readFileSync(join(state, "updater", "previous"), "utf8").trim()).toBe(OLD);
    expect(out).toContain("DOUGBOT_IMAGE=dougbot-previous:latest");
  });

  test("an image before it couldn't tag: nothing pruned", () => {
    writeFileSync(join(state, "tag_fails"), "1");
    const { calls, out } = run();
    expect(out).toContain("updated to 222222222222");
    expect(calls).not.toContain("image prune");
  });

  test("no prune when the migration fails or the new version goes back", () => {
    writeFileSync(join(state, "migrate_fails"), "1");
    expect(run().calls).not.toContain("image prune");
  });

  test("no prune after a rollback", () => {
    writeFileSync(join(state, "up_fails"), "1");
    const { calls, out } = run();
    expect(out).toContain("going back to");
    expect(calls).not.toContain("image prune");
  });

  describe("the database before a migration", () => {
    const backups = () => join(state, "updater", "backups");
    const dumps = () => (existsSync(backups()) ? readdirSync(backups()).sort() : []);
    const DUMP = "docker compose exec -T postgres sh -c ";
    const MIGRATE = "docker compose run --rm --no-deps -T dougbot migrate";

    test("is dumped into the updater's volume before the migration", () => {
      const { calls, out } = run();
      const dump = calls.indexOf(`${DUMP}pg_dump`);
      expect(dump).toBeGreaterThanOrEqual(0);
      expect(calls.indexOf(MIGRATE)).toBeGreaterThan(dump);
      const [name] = dumps();
      expect(name).toMatch(/^dougbot-\d{8}-\d{6}-before-222222222222\.dump$/);
      expect(readFileSync(join(backups(), name as string), "utf8")).toBe("PGDMP-7");
      // Readable by the updater's root alone: it holds every message.
      expect(statSync(join(backups(), name as string)).mode & 0o077).toBe(0);
      expect(out).toContain(`/backups/${name}`);
    });

    test("a dump that fails stops the update before anything changes, and it is tried again", () => {
      writeFileSync(join(state, "dump_fails"), "1");
      const { calls, out } = run();
      expect(out).toContain("couldn't back the database up");
      expect(calls).not.toContain("migrate");
      expect(calls).not.toContain("USR2");
      expect(calls).not.toContain("compose up");
      expect(compose()).toBe(OLD_COMPOSE);
      expect(existsSync(skip())).toBe(false);
      // No half-written dump is left to be taken for a whole one.
      expect(dumps()).toEqual([]);
      rmSync(join(state, "dump_fails"));
      expect(run().calls).toContain(MIGRATE);
    });

    test("a database outside the compose file (no postgres service): updated as before, without a dump", () => {
      writeFileSync(join(state, "no_postgres"), "1");
      writeFileSync(join(state, "up_fails"), "1");
      const { calls, out } = run();
      expect(out).toContain("without a dump");
      expect(calls).not.toContain("pg_dump");
      expect(calls).toContain(MIGRATE);
      // Nothing of this server's to restore: the version before comes back as it did.
      expect(calls).not.toContain("pg_restore");
      expect(calls).toContain(`DOUGBOT_IMAGE=${OLD} docker compose up`);
    });

    test("only the last AUTO_UPDATE_KEEP_DUMPS dumps stay (3 by default)", () => {
      mkdirSync(backups(), { recursive: true });
      for (let i = 1; i <= 4; i++) {
        const file = join(backups(), `dougbot-2026010${i}-000000-before-aaaaaaaaaaa${i}.dump`);
        writeFileSync(file, "old");
        utimesSync(file, 1_700_000_000 + i * 1000, 1_700_000_000 + i * 1000);
      }
      writeFileSync(join(backups(), "notes.txt"), "a person's file");
      run();
      expect(dumps()).toEqual([
        "dougbot-20260103-000000-before-aaaaaaaaaaa3.dump",
        "dougbot-20260104-000000-before-aaaaaaaaaaa4.dump",
        expect.stringMatching(/before-222222222222\.dump$/),
        "notes.txt",
      ]);
      rmSync(join(state, "calls"));
      writeFileSync(join(state, "latest"), "sha256:3333333333333333\n");
      run({ AUTO_UPDATE_KEEP_DUMPS: "1" });
      expect(dumps()).toEqual([expect.stringMatching(/before-333333333333\.dump$/), "notes.txt"]);
    });

    test("a version that migrated and isn't healthy: the dump is restored before the version before comes back", () => {
      writeFileSync(join(state, "up_fails"), "1");
      writeFileSync(join(state, "migrate_adds"), "8");
      const { calls, out } = run();
      const stop = calls.indexOf("docker compose stop dougbot");
      const restore = calls.indexOf(`${DUMP}set -e`);
      const back = calls.indexOf(`DOUGBOT_IMAGE=${OLD} docker compose up`);
      expect(stop).toBeGreaterThanOrEqual(0);
      expect(restore).toBeGreaterThan(stop);
      expect(calls.slice(restore, back)).toContain("pg_restore");
      expect(back).toBeGreaterThan(restore);
      // The dump taken before this migration, the one with 7 migrations, went in.
      expect(readFileSync(join(state, "restored"), "utf8")).toBe("PGDMP-7");
      expect(out).toContain("restored the database from");
      expect(out).toContain("_rolled_back_");
      expect(readFileSync(skip(), "utf8").trim()).toBe(NEW);
    });

    test("a version that migrated nothing goes back without a restore", () => {
      writeFileSync(join(state, "up_fails"), "1");
      const { calls } = run();
      expect(calls).toContain(`DOUGBOT_IMAGE=${OLD} docker compose up`);
      expect(calls).not.toContain("pg_restore");
      expect(calls).not.toContain("compose stop");
    });

    test("a restore that fails: the version before isn't started on the newer database, and the log says what to do", () => {
      writeFileSync(join(state, "up_fails"), "1");
      writeFileSync(join(state, "migrate_adds"), "8");
      writeFileSync(join(state, "restore_fails"), "1");
      const { calls, out } = run();
      expect(calls).not.toContain("DOUGBOT_IMAGE=");
      // Stopped for the restore, the app comes back on the version the database is of.
      expect(calls.indexOf("docker compose start dougbot")).toBeGreaterThan(
        calls.indexOf("docker compose stop dougbot"),
      );
      expect(out).toContain("couldn't restore");
      expect(out).toMatch(/docker compose exec -T updater cat \/[^ ]*\/backups\/dougbot-[^ ]+\.dump/);
      expect(out).toContain("Backups and restore");
      expect(readFileSync(skip(), "utf8").trim()).toBe(NEW);
    });

    test("AUTO_UPDATE_RESTORE=off: no restore and no version before on the newer database, only what to do", () => {
      writeFileSync(join(state, "up_fails"), "1");
      writeFileSync(join(state, "migrate_adds"), "8");
      const { calls, out } = run({ AUTO_UPDATE_RESTORE: "off" });
      expect(calls).not.toContain("pg_restore");
      expect(calls).not.toContain("DOUGBOT_IMAGE=");
      expect(out).toContain("can't open");
      expect(out).toContain("Backups and restore");
    });
  });

  test("the new compose file is written over the old one in place, so the file keeps its owner and mode", () => {
    const before = statSync(join(work, "docker-compose.yml"));
    run();
    const after = statSync(join(work, "docker-compose.yml"));
    expect(compose()).toBe(NEW_COMPOSE);
    expect(after.ino).toBe(before.ino);
    expect(after.mode).toBe(before.mode);
    // Downloaded into the updater's own volume, never beside the person's file.
    expect(existsSync(join(work, "docker-compose.yml.new"))).toBe(false);
  });

  test("a compose file it can't write: said with what to do, the old one kept, the app still updated", () => {
    chmodSync(join(work, "docker-compose.yml"), 0o444);
    try {
      const { calls, out } = run();
      expect(out).toContain("couldn't write the new compose file");
      expect(compose()).toBe(OLD_COMPOSE);
      expect(calls).toContain("docker compose up --detach --remove-orphans --wait");
      expect(out).toContain("updated to 222222222222");
    } finally {
      chmodSync(join(work, "docker-compose.yml"), 0o644);
    }
  });

  test("the compose file unchanged: no recreating the updater", () => {
    writeFileSync(join(state, "served"), OLD_COMPOSE);
    const { calls } = run();
    expect(calls).toContain("docker compose up --detach --remove-orphans --wait");
    expect(calls).not.toContain("docker run --detach");
  });

  test("the compose file unreachable: the image is still updated with the file there", () => {
    rmSync(join(state, "served"));
    const { calls, out } = run();
    expect(out).toContain("couldn't download the compose file");
    expect(compose()).toBe(OLD_COMPOSE);
    expect(calls).toContain("docker compose up --detach --remove-orphans --wait");
  });

  test("a new compose file Compose can't read goes back to the one before", () => {
    writeFileSync(join(state, "config_fails"), "1");
    const { out } = run();
    expect(out).toContain("doesn't read with this .env");
    expect(compose()).toBe(OLD_COMPOSE);
  });

  test("a failed migration: the running version keeps serving and that image isn't tried again", () => {
    writeFileSync(join(state, "migrate_fails"), "1");
    const { calls } = run();
    expect(calls).not.toContain("USR2");
    expect(calls).not.toContain("compose up");
    expect(compose()).toBe(OLD_COMPOSE);
    expect(readFileSync(skip(), "utf8").trim()).toBe(NEW);
    rmSync(join(state, "calls"));
    expect(run().calls).not.toContain("migrate");
  });

  test("an unhealthy version: back to the image and compose file before, and never again", () => {
    writeFileSync(join(state, "up_fails"), "1");
    const { calls, out } = run();
    expect(calls).toContain(
      `DOUGBOT_IMAGE=${OLD} docker compose up --detach --remove-orphans --wait --wait-timeout 150 postgres dougbot caddy`,
    );
    expect(out).toContain("is not healthy, going back to 111111111111");
    expect(compose()).toBe(OLD_COMPOSE);
    expect(readFileSync(skip(), "utf8").trim()).toBe(NEW);
    // The rolled-back app runs the old image by its id; the next look sees the same broken one and leaves it.
    rmSync(join(state, "calls"));
    expect(run().calls).not.toContain("migrate");
    // A newer version is tried.
    writeFileSync(join(state, "latest"), "sha256:3333\n");
    rmSync(join(state, "up_fails"));
    expect(run().calls).toContain("migrate");
    expect(existsSync(skip())).toBe(false);
  });

  test("Docker Desktop on Windows, from PowerShell: the directory at its mount, the updater left for a start by hand", () => {
    const { calls, out } = run({
      STUB_LABEL_DIR: "C:\\Users\\ana\\dougbot",
      STUB_LABEL_FILES:
        "C:\\Users\\ana\\dougbot\\docker-compose.yml,C:\\Users\\ana\\dougbot\\docker-compose.override.yml",
    });
    expect(compose()).toBe(NEW_COMPOSE);
    expect(readFileSync(join(state, "where"), "utf8").trim()).toBe(
      `${work} ${work}/docker-compose.yml,${work}/docker-compose.override.yml`,
    );
    expect(calls).toContain("docker compose up --detach --remove-orphans --wait");
    expect(calls).not.toContain("docker run --detach");
    expect(out).toContain("docker compose up -d, on this computer, starts the new one");
  });

  test("a held version, an image of this machine or AUTO_UPDATE=off: not even a pull", () => {
    for (const env of [
      { UPDATER_IMAGE: "ghcr.io/dougbotapp/dougbot:1.2.3" },
      { UPDATER_IMAGE: "ghcr.io/dougbotapp/dougbot@sha256:abc" },
      { UPDATER_IMAGE: "agentes:current" },
      { AUTO_UPDATE: "OFF" },
    ]) {
      rmSync(join(state, "calls"), { force: true });
      expect(run(env).calls).not.toContain("pull");
    }
    // Held, the log says so and how to let go, never that it is looking for a new version.
    for (const UPDATER_IMAGE of ["ghcr.io/dougbotapp/dougbot:doug-2d4a65f", "ghcr.io/dougbotapp/dougbot@sha256:abc"]) {
      const { out } = run({ UPDATER_IMAGE });
      expect(out).toContain(`not updating: DOUGBOT_IMAGE holds this server on ${UPDATER_IMAGE}`);
      expect(out).toContain("remove the DOUGBOT_IMAGE line from .env");
      expect(out).not.toContain("looking for a new version");
    }
    expect(run().out).toContain("looking for a new version");
    // `:edge` follows too.
    rmSync(join(state, "calls"), { force: true });
    expect(run({ UPDATER_IMAGE: "ghcr.io/dougbotapp/dougbot:edge" }).calls).toContain("pull");
  });

  describe("AUTO_UPDATE_WINDOW", () => {
    const pulled = (AUTO_UPDATE_WINDOW: string, UPDATER_NOW: string) => {
      rmSync(join(state, "calls"), { force: true });
      writeFileSync(join(state, "latest"), `${OLD}\n`);
      return run({ AUTO_UPDATE_WINDOW, UPDATER_NOW }).calls.includes("docker pull");
    };

    test("updates only inside the window, its end left out", () => {
      for (const [now, updates] of [
        ["01:59", false],
        ["02:00", true],
        ["04:59", true],
        ["05:00", false],
        ["14:00", false],
      ] as const) {
        expect([now, pulled("02:00-05:00", now)]).toEqual([now, updates]);
      }
    });

    test("a window past midnight wraps, and 08 and 09 aren't read as octal", () => {
      for (const [now, updates] of [
        ["22:59", false],
        ["23:00", true],
        ["00:00", true],
        ["08:08", true],
        ["09:09", false],
      ] as const) {
        expect([now, pulled("23:00-09:09", now)]).toEqual([now, updates]);
      }
    });

    test("none set, or one that doesn't read: any hour, and the log says the typo", () => {
      expect(pulled("", "14:00")).toBe(true);
      for (const typo of ["2-5", "25:00-26:00", "02:00", "night"]) {
        expect([typo, pulled(typo, "14:00")]).toEqual([typo, true]);
        expect(run({ AUTO_UPDATE_WINDOW: typo }).out).toContain(`AUTO_UPDATE_WINDOW=${typo} isn't HH:MM-HH:MM`);
      }
      expect(run({ AUTO_UPDATE_WINDOW: "02:00-05:00" }).out).toContain("updating only in 02:00-05:00 UTC");
    });
  });

  describe("the meeting bot", () => {
    const UP = "docker compose up --detach --no-deps meeting-egress meeting-bot";
    const PULL = "docker compose pull --quiet meeting-egress meeting-bot";
    beforeEach(() => {
      writeFileSync(join(state, "meeting_services"), "meeting-egress\nmeeting-bot\n");
      writeFileSync(join(state, "meeting_running"), `${OLD}\n`);
      writeFileSync(join(state, "meeting_latest"), `${OLD}\n`);
    });

    test("its images are pulled before they start, after the app", () => {
      const { calls } = run();
      const order = [" --wait --wait-timeout 150 ", PULL, "compose exec -T meeting-bot bun", UP].map((line) =>
        calls.indexOf(line),
      );
      expect(order.every((at) => at >= 0)).toBe(true);
      expect([...order].sort((a, b) => a - b)).toEqual(order);
      // The image has no wget: asked with it, a call in progress read as idle.
      expect(calls).not.toContain("wget");
    });

    test("a call in progress is never cut, and the update comes once it ends", () => {
      writeFileSync(join(state, "meeting_busy"), "true");
      const first = run();
      expect(first.calls).not.toContain(UP);
      expect(first.out).toContain("waits until the call ends");
      writeFileSync(join(state, "running"), `${NEW}\n`);
      writeFileSync(join(state, "meeting_busy"), "false");
      expect(run().calls).toContain(UP);
      rmSync(join(state, "calls"));
      expect(run().calls).not.toContain(UP);
    });

    test("an image of it published after the app's is taken at the next look", () => {
      writeFileSync(join(state, "latest"), `${OLD}\n`);
      expect(run().calls).not.toContain(UP);
      writeFileSync(join(state, "meeting_latest"), `${NEW}\n`);
      expect(run().calls).toContain(UP);
    });

    test("one that doesn't start is tried again and never takes the app back", () => {
      writeFileSync(join(state, "meeting_fails"), "1");
      const { out } = run();
      expect(out).toContain("updated to 222222222222");
      expect(existsSync(skip())).toBe(false);
      writeFileSync(join(state, "running"), `${NEW}\n`);
      rmSync(join(state, "meeting_fails"));
      rmSync(join(state, "calls"));
      expect(run().calls).toContain(UP);
    });

    test("stopped by a person, it stays stopped", () => {
      writeFileSync(join(state, "latest"), `${OLD}\n`);
      writeFileSync(join(state, "meeting_latest"), `${NEW}\n`);
      writeFileSync(join(state, "meetings_stopped"), "");
      expect(run().calls).not.toContain(UP);
    });
  });

  test("the registry unreachable: tried again later, nothing touched", () => {
    writeFileSync(join(state, "pull_fails"), "1");
    const { calls, out } = run();
    expect(out).toContain("couldn't reach");
    expect(calls).not.toContain("image inspect");
  });
});
