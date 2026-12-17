import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * install.sh's `dougbot_folder`, run as the installer runs it: a folder made before the DougBot name keeps being used,
 * one the original project (agentes.chat) made never is, since DougBot can't open its database.
 */
const INSTALLER = readFileSync(join(import.meta.dir, "../../../install.sh"), "utf8");
const FUNCTION = /^dougbot_folder\(\) \{\n[\s\S]*?^\}\n/m.exec(INSTALLER)?.[0] ?? "";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function folder(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "install-folder-"));
  dirs.push(dir);
  mkdirSync(dir, { recursive: true });
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  return dir;
}

const isDougBots = (dir: string) =>
  Bun.spawnSync(["sh", "-c", `${FUNCTION}dougbot_folder "$1"`, "sh", dir]).exitCode === 0;

test("install.sh has the function", () => {
  expect(FUNCTION).toContain("agentes-chat/agentes");
});

test("a folder the original project made is never taken for DougBot's", () => {
  const upstream = `services:\n  agentes:\n    image: "\${AGENTES_IMAGE:-ghcr.io/agentes-chat/agentes:latest}"\n`;
  expect(isDougBots(folder({ ".env": "AGENTES_SECRET=x\n", "docker-compose.yml": upstream }))).toBe(false);
  expect(isDougBots(folder({ ".env": "", "compose.yaml": "image: ghcr.io/agentes-chat/agentes@sha256:abc\n" }))).toBe(
    false,
  );
});

test("a DougBot install from before the rename keeps its folder", () => {
  const dougbot = `services:\n  dougbot:\n    image: "\${DOUGBOT_IMAGE:-ghcr.io/dougbotapp/dougbot:latest}"\n    backup: ghcr.io/agentes-chat/backup:latest\n`;
  expect(isDougBots(folder({ ".env": "DOUGBOT_SECRET=x\n", "docker-compose.yml": dougbot }))).toBe(true);
});

test("a folder without .env or a compose file is no install", () => {
  expect(isDougBots(folder({ "docker-compose.yml": "services:\n" }))).toBe(false);
  expect(isDougBots(folder({ ".env": "X=1\n" }))).toBe(false);
  expect(isDougBots(join(tmpdir(), "no-such-folder-install-test"))).toBe(false);
});

test("the VPS shortcut uses country only without a manual language, keeping the host default offline", () => {
  const choose = INSTALLER.match(/^choose_language\(\) \{\n[\s\S]*?^\}\n/m)?.[0];
  const detect = INSTALLER.match(/^ {2}if \[ "\$MYDOUG" = 1 \] && \[ "\$PLAN" = 0 \] && [\s\S]*?^ {2}fi\n/m)?.[0];
  expect(detect).toBeDefined();
  const run = (country: string, language = "") => {
    const script = `${choose}
      curl() { echo "loc=$COUNTRY"; }
      MYDOUG=1 PLAN=0
      choose_language
      ${detect}
      echo "$SAY"`;
    return Bun.spawnSync(["sh", "-ec", script], {
      env: { COUNTRY: country, LANG_FLAG: language, LANG: "en_US.UTF-8", PATH: "/usr/bin:/bin" },
    })
      .stdout.toString()
      .trim();
  };
  expect(run("BR")).toBe("pt");
  expect(run("BR", "en")).toBe("en");
  expect(run("US", "pt")).toBe("pt");
  expect(run("")).toBe("en");
});

test("the VPS shortcut approves Docker and reaches setup unchanged", () => {
  const bin = folder({});
  for (const [command, result] of [
    ["id", "0"],
    ["uname", '$(case "$1" in -s) echo Linux;; *) echo x86_64;; esac)'],
  ] as const) {
    writeFileSync(join(bin, command), `#!/bin/sh\necho ${result}\n`, { mode: 0o755 });
  }
  const plan = Bun.spawnSync(["sh", "-s", "--", "--lang", "en", "--plan", "--mydoug"], {
    stdin: Buffer.from(INSTALLER),
    env: { HOME: bin, PATH: `${bin}:/usr/bin:/bin` },
  });
  expect(plan.exitCode).toBe(0);
  const output = plan.stdout.toString();
  expect(output).toContain("setup.js --lang en --mydoug");
  expect(output).not.toContain("once you say yes");
  expect(output).not.toContain("won't install it on its own");
});
