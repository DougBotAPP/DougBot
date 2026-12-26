import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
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
import { join, relative, resolve } from "node:path";

// deploy/backup/backup.sh and restore.sh against a real Postgres and a real S3-compatible store (SeaweedFS), both in
// Docker: a backup taken from one server restores whole into a new one. Needs docker, the Postgres client tools,
// rclone and age on this machine; without them it is skipped.
const root = resolve(import.meta.dir, "../..");
const BACKUP = join(root, "deploy/backup/backup.sh");
const RESTORE = join(root, "deploy/backup/restore.sh");
const sh = (cmd: string) => Bun.spawnSync(["sh", "-c", cmd]);
const has = (cmd: string) => sh(`command -v ${cmd}`).exitCode === 0;
const ready =
  has("docker") &&
  sh("docker info").exitCode === 0 &&
  ["pg_dump", "pg_restore", "psql", "rclone", "age", "age-keygen", "tar"].every(has);
// pg_dump refuses a newer server: one of the client's major version.
const major = ready ? /\b(\d+)\./.exec(sh("pg_dump --version").stdout.toString())?.[1] : "";
const PG_IMAGE = process.env.BACKUP_TEST_PG_IMAGE ?? `postgres:${major}-alpine`;
const S3_IMAGE = process.env.BACKUP_TEST_S3_IMAGE ?? "chrislusf/seaweedfs:latest";
const NAME = `${process.env.BACKUP_TEST_NAME ?? "dougbot-backup-test"}-${process.pid}`;

const dir = mkdtempSync(join(tmpdir(), "dougbot-backup-"));
const containers = [`${NAME}-pg-old`, `${NAME}-pg-new`, `${NAME}-s3`];
const ports: Record<string, string> = {};
const PASSWORD = "senha-de-teste";
const SECRET = "o-segredo-mestre-desta-instalacao-com-mais-de-32-caracteres";
let recipient = "";

function docker(...args: string[]) {
  const result = Bun.spawnSync(["docker", ...args]);
  if (result.exitCode !== 0) throw new Error(`docker ${args.join(" ")}: ${result.stderr.toString()}`);
  return result.stdout.toString().trim();
}
const url = (server: string, db = "dougbot") => `postgres://dougbot:${PASSWORD}@127.0.0.1:${ports[server]}/${db}`;
function psql(server: string, db: string, statement: string) {
  const result = Bun.spawnSync(["psql", url(server, db), "-tAqc", statement]);
  if (result.exitCode !== 0) throw new Error(`psql ${db}: ${result.stderr.toString()}`);
  return result.stdout.toString().trim();
}

/** The scripts with nothing of this machine's environment but PATH: no proxy, no AWS settings. */
function run(script: string, args: string[], env: Record<string, string>) {
  const result = Bun.spawnSync(["sh", script, ...args], {
    env: {
      PATH: process.env.PATH as string,
      HOME: dir,
      TMPDIR: join(dir, "tmp"),
      S3_PROVIDER: "SeaweedFS",
      S3_ENDPOINT: `http://127.0.0.1:${ports.s3}`,
      S3_ACCESS_KEY_ID: "teste",
      S3_SECRET_ACCESS_KEY: "teste",
      ...env,
    },
  });
  return { code: result.exitCode, out: result.stdout.toString() + result.stderr.toString() };
}
const objects = (bucket: string) =>
  run(BACKUP, ["list"], { S3_BACKUP_BUCKET: bucket })
    .out.split("\n")
    .map((line) => line.trim().split(/\s+/).pop() ?? "")
    .filter((name) => name.startsWith("dougbot-") || name.endsWith(".txt"))
    .sort();
function rclone(...args: string[]) {
  const result = Bun.spawnSync(["rclone", ...args], {
    env: {
      PATH: process.env.PATH as string,
      RCLONE_CONFIG: "/dev/null",
      RCLONE_S3_PROVIDER: "SeaweedFS",
      RCLONE_S3_ENDPOINT: `http://127.0.0.1:${ports.s3}`,
      RCLONE_S3_ACCESS_KEY_ID: "teste",
      RCLONE_S3_SECRET_ACCESS_KEY: "teste",
    },
  });
  if (result.exitCode !== 0) throw new Error(`rclone ${args.join(" ")}: ${result.stderr.toString()}`);
  return result.stdout.toString();
}

/** Every file under a folder, by its path there, with its SHA-256. */
function checksums(folder: string) {
  const out: Record<string, string> = {};
  const walk = (at: string) => {
    for (const entry of readdirSync(at, { withFileTypes: true })) {
      const path = join(at, entry.name);
      if (entry.isDirectory()) walk(path);
      else out[relative(folder, path)] = createHash("sha256").update(readFileSync(path)).digest("hex");
    }
  };
  walk(folder);
  return out;
}

const COUNTS: Record<string, string> = {
  dougbot: "select (select count(*) from messages) || '/' || (select count(*) from agents)",
  evogo_teste: "select count(*)::text from whatsmeow_sessions",
};

beforeAll(async () => {
  if (!ready) return;
  mkdirSync(join(dir, "tmp"), { recursive: true });
  for (const name of containers) Bun.spawnSync(["docker", "rm", "-f", "-v", name]);
  for (const server of ["old", "new"]) {
    docker(
      "run",
      "-d",
      "--name",
      `${NAME}-pg-${server}`,
      "-e",
      "POSTGRES_USER=dougbot",
      "-e",
      `POSTGRES_PASSWORD=${PASSWORD}`,
      "-e",
      "POSTGRES_DB=dougbot",
      "-p",
      "127.0.0.1::5432",
      PG_IMAGE,
    );
    ports[server] = docker("port", `${NAME}-pg-${server}`, "5432/tcp").split("\n")[0]?.split(":").pop() ?? "";
  }
  docker("run", "-d", "--name", `${NAME}-s3`, "-p", "127.0.0.1::8333", S3_IMAGE, "server", "-s3", "-dir=/data");
  ports.s3 = docker("port", `${NAME}-s3`, "8333/tcp").split("\n")[0]?.split(":").pop() ?? "";
  for (const server of ["old", "new"]) {
    for (let i = 0; ; i++) {
      if (Bun.spawnSync(["psql", url(server, "postgres"), "-tAqc", "select 1"]).exitCode === 0) break;
      if (i > 60) throw new Error(`Postgres ${server} didn't start`);
      await Bun.sleep(1000);
    }
  }
  for (let i = 0; ; i++) {
    try {
      rclone("mkdir", ":s3:backups");
      break;
    } catch (error) {
      if (i > 30) throw error;
    }
    await Bun.sleep(1000);
  }
  // The server to back up: the app's database, a WhatsApp gateway's one beside it, and a database of nobody's.
  psql(
    "old",
    "dougbot",
    "create table agents (id serial primary key, name text); insert into agents (name) select 'agente ' || g from generate_series(1, 12) g; create table messages (id bigserial primary key, agent_id int references agents (id), body text); insert into messages (agent_id, body) select 1 + g % 12, repeat('olá ', g % 50) from generate_series(1, 2500) g",
  );
  psql("old", "postgres", "create database evogo_teste");
  psql("old", "postgres", "create database outro_projeto");
  psql(
    "old",
    "evogo_teste",
    "create table whatsmeow_sessions (jid text primary key, session bytea); insert into whatsmeow_sessions select g || '@s.whatsapp.net', sha256(g::text::bytea) from generate_series(1, 37) g",
  );
  // The files volume as the app leaves it: folders 0700, files 0600.
  const files = join(dir, "files");
  for (const [path, size] of [
    ["org-1/a/relatório final.pdf", 70_000],
    ["org-1/a/relatório final.pdf.type", 15],
    ["org-2/b/c/foto.jpg", 250_000],
    [".doug-update/agent", 20],
  ] as const) {
    mkdirSync(join(files, path, ".."), { recursive: true, mode: 0o700 });
    writeFileSync(join(files, path), randomBytes(size), { mode: 0o600 });
  }
  const keygen = Bun.spawnSync(["age-keygen", "-o", join(dir, "key.txt")]);
  recipient = /age1[0-9a-z]+/.exec(keygen.stderr.toString() + keygen.stdout.toString())?.[0] ?? "";
}, 180_000);

afterAll(() => {
  for (const name of containers) Bun.spawnSync(["docker", "rm", "-f", "-v", name]);
  rmSync(dir, { recursive: true, force: true });
});

// Stand-ins for the database's tools and rclone, which copies into a folder: what goes in the files' archive needs
// neither a Postgres nor a bucket.
test("the files' archive leaves out .tmp, the app's uploads under way", () => {
  const at = mkdtempSync(join(tmpdir(), "dougbot-backup-tmp-"));
  try {
    const bin = join(at, "bin");
    for (const folder of [
      bin,
      join(at, "tmp"),
      join(at, "bucket"),
      join(at, "files/.tmp"),
      join(at, "files/org/.tmp"),
    ]) {
      mkdirSync(folder, { recursive: true });
    }
    const stubs = {
      pg_dump: 'for a; do case $a in --file=*) echo dump >"${a#--file=}" ;; esac; done',
      psql: ":",
      rclone: `if [ "$1" = copyto ]; then cp "$2" "${join(at, "bucket")}/\${3##*/}"; fi`,
    };
    for (const [name, body] of Object.entries(stubs)) {
      writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    }
    writeFileSync(join(at, "files/kept.txt"), "kept");
    writeFileSync(join(at, "files/org/.tmp/kept.txt"), "a folder of a file's own, not the app's");
    writeFileSync(join(at, "files/.tmp/upload.part"), "half of a video");
    const { code, out } = run(BACKUP, ["now"], {
      PATH: `${bin}:${process.env.PATH}`,
      TMPDIR: join(at, "tmp"),
      S3_BACKUP_BUCKET: "backups",
      DATABASE_URL: "postgres://x@127.0.0.1/dougbot",
      BACKUP_FILES_DIR: join(at, "files"),
    });
    expect({ code, out }).toMatchObject({ code: 0 });
    const archive = readdirSync(join(at, "bucket")).find((name) => name.endsWith(".files.tar.gz")) as string;
    const listed = Bun.spawnSync(["tar", "-tzf", join(at, "bucket", archive)]).stdout.toString();
    expect(listed).toContain("./kept.txt");
    expect(listed).toContain("./org/.tmp/kept.txt");
    expect(listed).not.toContain("upload.part");
  } finally {
    rmSync(at, { recursive: true, force: true });
  }
});

describe.skipIf(!ready)("deploy/backup (real Postgres and S3)", () => {
  test("a backup restores whole into a new Postgres: both databases, the files and the secret", () => {
    const backup = run(BACKUP, ["now"], {
      S3_BACKUP_BUCKET: "backups",
      DATABASE_URL: url("old"),
      BACKUP_FILES_DIR: join(dir, "files"),
      BACKUP_AGE_RECIPIENT: recipient,
      BACKUP_SECRET: "on",
      DOUGBOT_SECRET: SECRET,
    });
    expect(backup.out).toContain("complete");
    expect(backup.code).toBe(0);
    const stamp = /dougbot-(\d{8}-\d{6})/.exec(backup.out)?.[1];
    expect(objects("backups")).toEqual([
      `dougbot-${stamp}.dump.age`,
      `dougbot-${stamp}.evogo_teste.dump.age`,
      `dougbot-${stamp}.files.tar.gz.age`,
      `dougbot-${stamp}.secret.age`,
    ]);
    // Encrypted, the bucket alone reads nothing: not the secret, not a message.
    const raw = rclone("cat", `:s3:backups/dougbot-${stamp}.secret.age`);
    expect(raw).not.toContain(SECRET);

    const restored = join(dir, "restored-files");
    mkdirSync(restored);
    // A newer dump from another product in the same bucket must never win "latest".
    rclone("copyto", join(dir, "files/org-2/b/c/foto.jpg"), ":s3:backups/agentes-20990101-030000.dump");
    const restore = run(RESTORE, ["latest"], {
      S3_BACKUP_BUCKET: "backups",
      DATABASE_URL: url("new"),
      BACKUP_AGE_IDENTITY: join(dir, "key.txt"),
      RESTORE_FILES_DIR: restored,
      RESTORE_SECRET_FILE: join(dir, "secret.txt"),
    });
    expect(restore.out).toContain(`dougbot-${stamp} restored`);
    expect(restore.code).toBe(0);
    for (const [db, count] of Object.entries(COUNTS)) {
      expect({ db, rows: psql("new", db, count) }).toEqual({ db, rows: psql("old", db, count) });
    }
    expect(psql("new", "dougbot", "select md5(string_agg(body, '' order by id)) from messages")).toBe(
      psql("old", "dougbot", "select md5(string_agg(body, '' order by id)) from messages"),
    );
    // Only the gateway's databases come with the app's.
    expect(psql("new", "postgres", "select count(*) from pg_database where datname = 'outro_projeto'")).toBe("0");
    expect(checksums(restored)).toEqual(checksums(join(dir, "files")));
    expect(Object.keys(checksums(restored))).toHaveLength(4);
    expect(readFileSync(join(dir, "secret.txt"), "utf8").trim()).toBe(SECRET);
    expect(statSync(join(dir, "secret.txt")).mode & 0o077).toBe(0);
  }, 120_000);

  test("a database with tables is replaced only when asked, and nothing changes before", () => {
    psql("new", "dougbot", "insert into agents (name) values ('depois do restore')");
    const env = {
      S3_BACKUP_BUCKET: "backups",
      DATABASE_URL: url("new"),
      BACKUP_AGE_IDENTITY: join(dir, "key.txt"),
    };
    const refused = run(RESTORE, ["latest"], env);
    expect(refused.code).not.toBe(0);
    expect(refused.out).toContain("RESTORE_REPLACE=yes");
    expect(psql("new", "dougbot", "select count(*) from agents")).toBe("13");
    const replaced = run(RESTORE, ["latest"], { ...env, RESTORE_REPLACE: "yes" });
    expect(replaced.code).toBe(0);
    expect(psql("new", "dougbot", "select count(*) from agents")).toBe("12");
  }, 120_000);

  test("an old DougBot dump needs its explicit prefix and stamp", () => {
    const dump = objects("backups").find((name) => /^dougbot-\d{8}-\d{6}\.dump\.age$/.test(name));
    expect(dump).toBeDefined();
    const prefix = "agentes-20200101-030000";
    rclone("mkdir", ":s3:legacy");
    rclone("copyto", `:s3:backups/${dump}`, `:s3:legacy/${prefix}.dump.age`);
    const env = {
      S3_BACKUP_BUCKET: "legacy",
      DATABASE_URL: url("new", "recovered"),
      BACKUP_AGE_IDENTITY: join(dir, "key.txt"),
    };
    for (const selector of ["latest", "agentes-latest", "*", "20200101-030000"]) {
      expect(run(RESTORE, [selector], env).code).not.toBe(0);
    }
    expect(run(RESTORE, [prefix], env).code).toBe(0);
    expect(psql("new", "recovered", "select count(*) from agents")).toBe("12");
  }, 120_000);

  test("without an age key the secret never leaves, and unreadable files fail the backup aloud", () => {
    rclone("mkdir", ":s3:clear");
    const files = join(dir, "files");
    chmodSync(join(files, "org-2/b/c/foto.jpg"), 0o000);
    try {
      const { code, out } = run(BACKUP, ["now"], {
        S3_BACKUP_BUCKET: "clear",
        DATABASE_URL: url("old"),
        BACKUP_FILES_DIR: files,
        BACKUP_SECRET: "on",
        DOUGBOT_SECRET: SECRET,
      });
      // As root the file is read all the same: only the secret's half of this test applies there.
      if (process.getuid?.() !== 0) {
        expect(code).not.toBe(0);
        expect(out).toContain("couldn't back up the files");
      }
      expect(out).toContain("needs BACKUP_AGE_RECIPIENT");
      const names = objects("clear");
      expect(names.some((name) => name.includes("secret"))).toBe(false);
      expect(names.some((name) => name.endsWith(".evogo_teste.dump"))).toBe(true);
    } finally {
      chmodSync(join(files, "org-2/b/c/foto.jpg"), 0o600);
    }
  }, 120_000);

  test("retention deletes every part of an old backup and leaves the bucket's other objects", () => {
    rclone("mkdir", ":s3:retention");
    const old = join(dir, "old");
    mkdirSync(old);
    const names = [
      "dougbot-20200101-030000.dump",
      "dougbot-20200101-030000.evogo_auth.dump.age",
      "dougbot-20200101-030000.files.tar.gz",
      "dougbot-20200101-030000.secret.age",
      "agentes-20200101-030000.dump",
      "notas.txt",
    ];
    for (const name of names) {
      writeFileSync(join(old, name), "x");
      utimesSync(join(old, name), 1_577_847_600, 1_577_847_600);
    }
    rclone("copy", old, ":s3:retention");
    const { code } = run(BACKUP, ["now"], {
      S3_BACKUP_BUCKET: "retention",
      DATABASE_URL: url("old"),
      BACKUP_RETENTION_DAYS: "3",
    });
    expect(code).toBe(0);
    const left = rclone("lsf", ":s3:retention").split("\n").filter(Boolean).sort();
    expect(left.filter((name) => name.startsWith("dougbot-2020"))).toEqual([]);
    expect(left).toContain("agentes-20200101-030000.dump");
    expect(left).toContain("notas.txt");
    expect(left.some((name) => name.endsWith(".evogo_teste.dump"))).toBe(true);
  }, 120_000);
});

test("the backup image carries restore.sh beside backup.sh", () => {
  const dockerfile = readFileSync(join(root, "deploy/backup/Dockerfile"), "utf8");
  expect(dockerfile).toContain("COPY --chmod=755 backup.sh restore.sh /usr/local/bin/");
  expect(existsSync(RESTORE)).toBe(true);
});

test("restore.sh extracts files in a single pass via staging swap and rolls back cleanly on a corrupt archive", () => {
  const at = mkdtempSync(join(tmpdir(), "dougbot-restore-singlepass-"));
  try {
    const bin = join(at, "bin");
    const bucket = join(at, "bucket");
    const srcFiles = join(at, "src-files");
    const dstFiles = join(at, "dst-files");
    const tmp = join(at, "tmp");
    const gzipLog = join(at, "gzip.log");
    for (const folder of [
      bin,
      bucket,
      srcFiles,
      dstFiles,
      tmp,
      join(srcFiles, ".doug-update"),
      join(srcFiles, "org-1"),
    ]) {
      mkdirSync(folder, { recursive: true });
    }
    writeFileSync(join(srcFiles, ".doug-update", "agent"), "ok");
    writeFileSync(join(srcFiles, "org-1", "report final.pdf"), "pdf-payload");
    Bun.spawnSync(["tar", "-czf", join(bucket, "dougbot-20261020-030000.files.tar.gz"), "-C", srcFiles, "."]);
    writeFileSync(join(bucket, "dougbot-20261020-030000.dump"), "PGDMP");
    const realGzip = Bun.which("gzip") ?? "/bin/gzip";
    const stubs: Record<string, string> = {
      rclone: `if [ "$1" = lsf ]; then ls -1 "${bucket}"; elif [ "$1" = copyto ]; then cp "${bucket}/\${2##*/}" "$3"; fi`,
      pg_restore: "exit 0",
      psql: "echo 0",
      // Record every gzip call and fail loudly if restore.sh still runs a separate `gzip -t` pass.
      gzip: `printf '%s\\n' "$*" >> "${gzipLog}"\nif [ "$1" = "-t" ]; then echo "unexpected gzip -t" >&2; exit 99; fi\nexec "${realGzip}" "$@"`,
    };
    for (const [name, body] of Object.entries(stubs)) {
      writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    }
    const ok = run(RESTORE, ["20261020-030000"], {
      PATH: `${bin}:${process.env.PATH}`,
      TMPDIR: tmp,
      S3_BACKUP_BUCKET: "backups",
      DATABASE_URL: "postgres://x@127.0.0.1/dougbot",
      RESTORE_FILES_DIR: dstFiles,
    });
    expect({ code: ok.code, out: ok.out }).toMatchObject({ code: 0 });
    expect(readFileSync(join(dstFiles, ".doug-update", "agent"), "utf8")).toBe("ok");
    expect(readFileSync(join(dstFiles, "org-1", "report final.pdf"), "utf8")).toBe("pdf-payload");
    expect(readdirSync(dstFiles).filter((n) => n.includes("staging"))).toEqual([]);
    const gzipCalls = existsSync(gzipLog) ? readFileSync(gzipLog, "utf8").trim().split("\n").filter(Boolean) : [];
    expect(gzipCalls.length).toBeLessThanOrEqual(1);

    // Corrupt archive with RESTORE_REPLACE=yes fails before modifying existing files or leaving staging dirs.
    writeFileSync(join(bucket, "dougbot-20261020-030000.files.tar.gz"), "corrupted-bytes");
    writeFileSync(join(dstFiles, "existing.txt"), "keep");
    const bad = run(RESTORE, ["20261020-030000"], {
      PATH: `${bin}:${process.env.PATH}`,
      TMPDIR: tmp,
      S3_BACKUP_BUCKET: "backups",
      DATABASE_URL: "postgres://x@127.0.0.1/dougbot",
      RESTORE_FILES_DIR: dstFiles,
      RESTORE_REPLACE: "yes",
    });
    expect(bad.code).not.toBe(0);
    expect(readFileSync(join(dstFiles, "existing.txt"), "utf8")).toBe("keep");
    expect(readdirSync(dstFiles).filter((n) => n.includes("staging"))).toEqual([]);
  } finally {
    rmSync(at, { recursive: true, force: true });
  }
});
