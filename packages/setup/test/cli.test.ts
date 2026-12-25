import { afterAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appLink, envValue, OWNER_LINK_FILE } from "../src/lib";
import { fakeSmtp } from "./fake-smtp";

const CLI = join(import.meta.dir, "../src/cli.ts");
const mail = fakeSmtp();
afterAll(() => mail.stop());
const COMPOSE = join(import.meta.dir, "../../../docker-compose.yml");

async function setup(args: string[], answers: string[], env: Record<string, string> = { LANG: "en_US.UTF-8" }) {
  const dir = mkdtempSync(join(tmpdir(), "agentes-setup-"));
  try {
    copyFileSync(COMPOSE, join(dir, "docker-compose.yml"));
    const script = `const { main } = await import(${JSON.stringify(CLI)});
process.exitCode = await main(${JSON.stringify(args)}, { image: true });`;
    const child = Bun.spawn([process.execPath, "-e", script], {
      cwd: dir,
      env: { PATH: process.env.PATH ?? "", HOME: dir, NO_COLOR: "1", ...env },
      stdin: new Blob([answers.map((a) => `${a}\n`).join("")]),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return { out: out + err, code, written: readdirSync(dir) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** A folder, and a PATH with a `docker` that answers as a healthy one and changes nothing. */
function sandbox() {
  const dir = mkdtempSync(join(tmpdir(), "agentes-setup-"));
  const bin = mkdtempSync(join(tmpdir(), "agentes-setup-bin-"));
  writeFileSync(
    join(bin, "docker"),
    `#!/bin/sh
case "$*" in
  "version --format"*) echo 27.0.0 ;;
  "compose version --short") echo 2.30.0 ;;
  "compose exec -T dougbot bun -e"*) echo '{"health":{"status":"ok","version":"1.0.0"},"firstRun":true}' ;;
esac
`,
    { mode: 0o755 },
  );
  return {
    dir,
    bin,
    remove() {
      rmSync(dir, { recursive: true, force: true });
      rmSync(bin, { recursive: true, force: true });
    },
  };
}

/**
 * A second run of the installer, started as it starts the setup (Bun in the folder, which loads its .env), with a
 * `docker` that reads the way in as Compose does: a variable of its environment wins over the line of .env. Nothing
 * answers outside: `fetch` stands in for the domain's certificate, and Caddy counts as already holding 80 and 443.
 */
async function runAgain(
  env: string,
  args: string[],
  o: {
    fetch?: string;
    docker?: string;
    lang?: string;
    answers?: string[];
    terminal?: boolean;
    defaults?: boolean;
    /** On a terminal: what to type, each once its words are on the screen. */
    type?: [string, string][];
    /** What the app answers the setup's probe (`APP_PROBE`). */
    app?: string;
    tunnel?: string;
    /** Run first in the setup's process. */
    first?: string;
    /** The agents' computer asked for, on a Mac whatever machine runs this; else answered no. */
    mac?: boolean;
  } = {},
) {
  const box = sandbox();
  try {
    copyFileSync(COMPOSE, join(box.dir, "docker-compose.yml"));
    writeFileSync(join(box.dir, ".env"), `DOUGBOT_SECRET=secret\nPOSTGRES_PASSWORD=password\n${env}`);
    const log = join(box.bin, "docker.log");
    // Every call, and what .env itself said at each start.
    const callLog = join(box.bin, "calls.log");
    const fileLog = join(box.bin, "file.log");
    for (const file of [log, callLog, fileLog]) writeFileSync(file, "");
    writeFileSync(
      join(box.bin, "docker"),
      `#!/bin/sh
line() { sed -n "s/^$1=//p" .env | tail -1; }
echo "$*" >>"${callLog}"
if [ "$COMPOSE_PROJECT_NAME" = agentes ] || [ "$POSTGRES_USER" = agentes ] || [ "$POSTGRES_DB" = agentes ] || [ "$COMPOSE_FILE" = /srv/agentes/compose.yml ]; then echo foreign-settings >>"${callLog}"; fi
case "$*" in
  "compose up"*) echo "$* | profiles=$(line COMPOSE_PROFILES) key=$(line TS_AUTHKEY)" >>"${fileLog}" ;;
esac
case "$*" in
  "version --format"*) echo 27.0.0 ;;
  "compose version --short") echo 2.30.0 ;;
  "compose ps -q caddy") echo caddy-id ;;
  "compose exec -T dougbot bun -e"*)
    ${o.tunnel ? `if [ "$(line PUBLIC_TUNNEL)" = on ]; then ${o.tunnel}; exit; fi` : ""}
    echo '${o.app ?? '{"health":{"status":"ok","version":"1.0.0"},"firstRun":false}'}' ;;
  "compose up"* | "compose --profile"*)
    echo "$* | profiles=\${COMPOSE_PROFILES-$(line COMPOSE_PROFILES)} domain=\${DOMAIN-$(line DOMAIN)} url=\${PUBLIC_URL-$(line PUBLIC_URL)}" >>"${log}" ;;
${o.docker ?? ""}
  "compose ps -q --status running") echo app-id ;;
esac
`,
      { mode: 0o755 },
    );
    // On a terminal a domain that doesn't resolve stops the setup at once: there, the name is said to resolve.
    const resolves = o.terminal
      ? `require("node:dns/promises").lookup = async () => [{ address: "203.0.113.9", family: 4 }];\n`
      : `require("node:dns/promises").lookup = async () => [];\n`;
    const mac = o.mac ? `Object.defineProperty(process, "platform", { value: "darwin" });\n` : "";
    const computer = o.mac ? ["--computer", "yes", "--requirements", "none"] : ["--computer", "no"];
    const flags = o.defaults ? args : [...args, ...computer, "--email", "skip", "--telemetry", "off"];
    const script = `${resolves}${mac}${o.first ?? ""}globalThis.fetch = ${o.fetch ?? `async () => new Response("{}")`};
const { main } = await import(${JSON.stringify(CLI)});
process.exitCode = await main(${JSON.stringify(flags)});`;
    const env_ = { PATH: `${box.bin}:/usr/bin:/bin`, HOME: box.dir, NO_COLOR: "1", LANG: o.lang ?? "en_US.UTF-8" };
    const lines = (file: string) => readFileSync(file, "utf8").trim().split("\n");
    const ownerFile = join(box.dir, OWNER_LINK_FILE);
    const read = () => ({
      env: readFileSync(join(box.dir, ".env"), "utf8"),
      ownerLink: existsSync(ownerFile) ? readFileSync(ownerFile, "utf8").trim() : null,
      ownerMode: existsSync(ownerFile) ? statSync(ownerFile).mode & 0o777 : null,
      docker: lines(log),
      calls: lines(callLog),
      file: lines(fileLog),
    });
    if (o.terminal) {
      let raw = "";
      const decoder = new TextDecoder();
      const onTerminal = Bun.spawn([process.execPath, "-e", script], {
        cwd: box.dir,
        env: { ...env_, TERM: "xterm" },
        terminal: {
          cols: 100,
          rows: 200,
          data: (_terminal, bytes) => {
            raw += decoder.decode(bytes);
          },
        },
      });
      // biome-ignore lint/suspicious/noControlCharactersInRegex: the terminal's escapes are what it leaves out
      const screen = () => raw.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").replaceAll("\r", "");
      for (const [said, typed] of o.type ?? []) {
        const deadline = Date.now() + 20_000;
        while (!screen().includes(said)) {
          if (Date.now() > deadline) throw new Error(`never said "${said}":\n${screen()}`);
          await Bun.sleep(20);
        }
        // A signal, as a closed session or a provisioner sends it; else typed.
        if (typed.startsWith("SIG")) onTerminal.kill(typed as NodeJS.Signals);
        else onTerminal.terminal?.write(typed);
      }
      const code = await onTerminal.exited;
      await Bun.sleep(50);
      return { out: screen(), stdout: screen(), code, ...read() };
    }
    const child = Bun.spawn([process.execPath, "-e", script], {
      cwd: box.dir,
      env: env_,
      stdin: new Blob([(o.answers ?? []).map((a) => `${a}\n`).join("")]),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return { out: out + err, stdout: out, code, ...read() };
  } finally {
    box.remove();
  }
}

/**
 * Every question, answered on a pseudo-terminal as a person would, on a Mac whatever machine runs this (it is asked
 * about the agents' computer and about commands there): a public domain with SMTP email, and nothing started.
 */
async function everyQuestion(LANG: string, script: [string, string][], env: string | null = null) {
  const box = sandbox();
  try {
    copyFileSync(COMPOSE, join(box.dir, "docker-compose.yml"));
    if (env !== null) writeFileSync(join(box.dir, ".env"), env);
    const code = `Object.defineProperty(process, "platform", { value: "darwin" });
// The server's public address, which the domain question shows: never asked over the network here.
globalThis.fetch = async () => new Response("203.0.113.9");
const { main } = await import(${JSON.stringify(CLI)});
process.exitCode = await main(["--no-start"]);`;
    let raw = "";
    const decoder = new TextDecoder();
    const child = Bun.spawn([process.execPath, "-e", code], {
      cwd: box.dir,
      env: { PATH: `${box.bin}:/usr/bin:/bin`, HOME: box.dir, TERM: "xterm", NO_COLOR: "1", LANG },
      terminal: {
        cols: 100,
        rows: 200,
        data: (_terminal, bytes) => {
          raw += decoder.decode(bytes);
        },
      },
    });
    // biome-ignore lint/suspicious/noControlCharactersInRegex: the terminal's escapes are what it leaves out
    const screen = () => raw.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").replaceAll("\r", "");
    // Claude Code and Codex may be installed on the machine running this: then they aren't asked about.
    const asked = script.filter(
      ([question]) =>
        !/For the agents|Para os agentes/.test(question) ||
        ["claude", "codex"].some(
          (name) => !existsSync(`/usr/local/bin/${name}`) && !existsSync(`/opt/homebrew/bin/${name}`),
        ),
    );
    let from = 0;
    for (const [question, answer] of asked) {
      const deadline = Date.now() + 20_000;
      while (!screen().slice(from).includes(question)) {
        if (Date.now() > deadline) throw new Error(`never asked "${question}":\n${screen()}`);
        await Bun.sleep(20);
      }
      from = screen().length;
      child.terminal?.write(answer);
    }
    const exit = await child.exited;
    await Bun.sleep(50);
    return { out: screen(), code: exit, written: readdirSync(box.dir) };
  } finally {
    box.remove();
  }
}

const ENTER = "\r";
const SMTP = `${mail.url()}\r`;

test("a secret answer piped to the setup leaves only marks in its output", async () => {
  // The second answer is no choice at all: the setup stops there, before it writes anything.
  const { out, code, written } = await setup(["--network", "tailscale"], ["tskey-auth-EXAMPLE00000000", "9"]);
  expect(out).toContain("Paste the auth key");
  expect(out).toContain("▪▪▪▪▪▪▪▪");
  expect(out).not.toContain("tskey-auth-E");
  expect(out).not.toContain("EXAMPLE");
  expect(code).toBe(1);
  expect(written).not.toContain(".env");
}, 60_000);

test("with LANG=pt_BR.UTF-8 every question, its options and the end are in Portuguese", async () => {
  const { out, code, written } = await everyQuestion(
    "pt_BR.UTF-8",
    [
      ["Como as pessoas vão acessar o seu DougBot?", `2${ENTER}`],
      ["Qual é o domínio público?", `chat.exemplo.com${ENTER}`],
      ["E-mail para convites e troca de senha (opcional)", `2${ENTER}`],
      ["Endereço SMTP", SMTP],
      ["Remetente", ENTER],
      ["Usar este Mac como o computador dos seus agentes?", ENTER],
      ["Eles também podem rodar comandos aqui?", ENTER],
      ["Instalar o que falta?", ENTER],
      ["Enviar?", `n${ENTER}`],
    ].map(([q, a]) => [q === "Instalar o que falta?" ? "Para os agentes" : q, a] as [string, string]),
  );
  expect(code).toBe(0);
  expect(written).toContain(".env");
  for (const words of [
    "Tailscale: acesso privado e seguro",
    "Só nesta máquina (http://localhost)",
    "Domínio: ",
    "Pular por enquanto: os links de convite podem ser copiados no app",
    "Computador dos agentes",
    "● Sim / ○ Não",
    "Comandos neste Mac",
    "Estatísticas de uso",
    "Enviar? Não",
    ".env gravado: ",
    "Próximos passos, nesta pasta",
    "Rode a instalação de novo",
  ]) {
    expect(out).toContain(words);
  }
  for (const english of ["How will", "Send them", "Yes", "readable by you", "Run the setup", "agents'"]) {
    expect(out).not.toContain(english);
  }
}, 90_000);

test("with LANG=en_US.UTF-8 the same questions are in English", async () => {
  const { out, code } = await everyQuestion("en_US.UTF-8", [
    ["How will people reach this instance?", `2${ENTER}`],
    ["A public domain", `chat.example.com${ENTER}`],
    ["Email for invitations and password resets (optional)", `2${ENTER}`],
    ["SMTP URL", SMTP],
    ["Sender", ENTER],
    ["Use this Mac as your agents' computer?", ENTER],
    ["Can they run commands here too?", ENTER],
    ["For the agents", ENTER],
    ["Send them?", `n${ENTER}`],
  ]);
  expect(code).toBe(0);
  for (const words of ["● Yes / ○ No", "Send them? No", "Next, in this directory"]) expect(out).toContain(words);
  for (const portuguese of ["Como as pessoas", "Sim", "Não", "Próximos"]) expect(out).not.toContain(portuguese);
}, 90_000);

test("the Tailscale questions, and piped answers, in the locale's language", async () => {
  const pt = await setup([], ["1", "tskey-auth-EXAMPLE00000000", "9"], { LANG: "pt_BR.UTF-8" });
  expect(pt.out).toContain("Como as pessoas vão acessar o seu DougBot?");
  expect(pt.out).toContain("Cole a chave do Tailscale");
  // A bad piped answer stops with a check and a fix, in Portuguese too.
  expect(pt.out).toContain("Escolha: digite um número de 1 a 3.");
  expect(pt.out).toContain("Rode com --help para ver as opções.");
}, 60_000);

test("a started DougBot ends with its address and what to do now, in each language", async () => {
  const flags = ["--network", "local", "--email", "skip", "--computer", "no", "--telemetry", "off"];
  for (const [LANG, said] of [
    [
      "pt_BR.UTF-8",
      ["DougBot 1.0.0 está no ar", "O DougBot está no ar", "Faça isto agora", "crie a sua conta", "Pronto"],
    ],
    ["en_US.UTF-8", ["DougBot 1.0.0 is up", "DougBot is up", "Do this now", "create your account", "Done"]],
  ] as const) {
    const box = sandbox();
    try {
      copyFileSync(COMPOSE, join(box.dir, "docker-compose.yml"));
      const run = Bun.spawnSync([process.execPath, CLI.replace("cli.ts", "index.ts"), ...flags], {
        cwd: box.dir,
        env: { PATH: `${box.bin}:/usr/bin:/bin`, HOME: box.dir, NO_COLOR: "1", LANG },
      });
      const out = `${run.stdout}${run.stderr}`;
      expect([out, run.exitCode]).toEqual([out, 0]);
      for (const words of said) expect(out).toContain(words);
    } finally {
      box.remove();
    }
  }
}, 90_000);

test("--help, --lang and --json: the language asked for wins, and a script's check codes are the same", async () => {
  const help = await setup(["--help", "--lang", "pt"], []);
  expect(help.out).toStartWith("Instalação do DougBot");
  expect((await setup(["--help"], [])).out).toStartWith("DougBot setup:");
  const refused = await setup(["--network", "vpn", "--json"], [], { LANG: "pt_BR.UTF-8" });
  expect(JSON.parse(refused.out.slice(refused.out.indexOf("{")))).toMatchObject({
    ok: false,
    check: "options",
    error: "--network é dougbot, domain, tailscale ou local.",
  });
  // Inside the image there's no locale: the language asked for goes on to the command it prints.
  const image = await setup(["--lang", "en", "--network", "local", "--dry-run"], [], {});
  expect(image.out).toContain("The plan (--dry-run: nothing is written or started)");
}, 90_000);

test("running the installer again from this machine only to a domain starts Caddy on it", async () => {
  const run = await runAgain("PUBLIC_URL=http://localhost:3000\nCOMPOSE_PROFILES=\n", [
    "--network",
    "domain",
    "--domain",
    "chat.example.invalid",
  ]);
  expect(run.out).toContain("https://chat.example.invalid");
  expect(run.code).toBe(0);
  expect(run.docker.at(-1)).toEndWith("| profiles=https domain=chat.example.invalid url=https://chat.example.invalid");
}, 60_000);

/** A run after a domain that never went live: it stayed in .env, the way in is this machine's. */
const WRONG_DOMAIN = "PUBLIC_URL=http://localhost:3000\nCOMPOSE_PROFILES=\nDOMAIN=chat.wrong.invalid\n";

test("choosing a domain again asks which, so one typed wrong can be changed", async () => {
  // 2: a public domain. Then the right one.
  const run = await runAgain(WRONG_DOMAIN, [], { answers: ["2", "chat.right.invalid"] });
  expect(run.code).toBe(0);
  expect(run.env).toContain("DOMAIN=chat.right.invalid");
  expect(run.env).toContain("PUBLIC_URL=https://chat.right.invalid");
}, 60_000);

test("on a terminal the domain from before is offered as the answer, saying how to change it", async () => {
  const { out, code } = await everyQuestion(
    "en_US.UTF-8",
    [
      ["How will people reach this instance?", `2${ENTER}`],
      ["Enter keeps chat.wrong.invalid", `chat.right.example.com${ENTER}`],
      ["Email for invitations and password resets (optional)", ENTER],
      ["Use this Mac as your agents' computer?", `n${ENTER}`],
      ["Send them?", `n${ENTER}`],
    ],
    `DOUGBOT_SECRET=secret\nPOSTGRES_PASSWORD=password\n${WRONG_DOMAIN}`,
  );
  expect(code).toBe(0);
  expect(out).toContain("chat.right.example.com");
}, 90_000);

test("choosing a domain again with Enter keeps the one before", async () => {
  const run = await runAgain(WRONG_DOMAIN, [], { answers: ["2", ""] });
  expect(run.code).toBe(0);
  expect(run.env).toContain("PUBLIC_URL=https://chat.wrong.invalid");
}, 60_000);

test("a domain that fails says how to change it, in both languages", async () => {
  for (const [lang, said] of [
    ["pt_BR.UTF-8", "Para usar outro domínio, rode de novo"],
    ["en_US.UTF-8", "To use another domain, run it again"],
  ] as const) {
    const run = await runAgain("PUBLIC_URL=http://localhost:3000\nCOMPOSE_PROFILES=\n", TO_DOMAIN, {
      fetch: NO_CERTIFICATE.fetch,
      first: LATE_CLOCK,
      docker: NO_CERTIFICATE.docker("rateLimited"),
      lang,
    });
    expect(run.code).toBe(1);
    expect(run.out.replace(/[│\s]+/g, " ")).toContain(said);
  }
}, 90_000);

test("running the installer again from a domain to this machine only removes Caddy and keeps it off", async () => {
  const run = await runAgain(
    "DOMAIN=chat.example.invalid\nPUBLIC_URL=https://chat.example.invalid\nCOMPOSE_PROFILES=https\n",
    ["--network", "local"],
  );
  expect(run.code).toBe(0);
  expect(run.docker[0]).toStartWith("compose --profile https rm -sf caddy |");
  const ups = run.docker.filter((call) => call.startsWith("compose up"));
  expect(ups.length).toBeGreaterThan(0);
  for (const up of ups) expect(up).toEndWith("| profiles= domain= url=http://localhost:3000");
}, 60_000);

test("a folder the original project left is never changed: DougBot goes in a folder of its own", async () => {
  const upstream = "services:\n  postgres:\n    image: x\n  agentes:\n    image: ghcr.io/agentes-chat/agentes:latest\n";
  const env =
    "PUBLIC_URL=http://localhost:3000\nCOMPOSE_PROFILES=\nAGENTES_IMAGE=ghcr.io/agentes-chat/agentes:latest\n";
  const run = await runAgain(env, ["--network", "local"], {
    first: `require("node:fs").writeFileSync("docker-compose.yml", ${JSON.stringify(upstream)});\n`,
  });
  expect(run.code).toBe(1);
  expect(run.out).toContain("is an install of the original project (github.com/agentes-chat/agentes-chat)");
  expect(run.out).toContain("run the installer again without --dir");
  // Neither its .env nor Docker touched: agentes.chat keeps running as it is.
  expect(run.env).toBe(`DOUGBOT_SECRET=secret\nPOSTGRES_PASSWORD=password\n${env}`);
  expect(run.calls.filter((call) => call.startsWith("compose"))).toEqual([]);
}, 60_000);

test("an unidentified legacy compose service cannot take over a database under a local image tag", async () => {
  const compose = "services:\n  agentes:\n    image: local/private:latest\n";
  const run = await runAgain("", ["--network", "local", "--json"], {
    first: `const fs=require("node:fs");fs.writeFileSync("docker-compose.yml",${JSON.stringify(compose)});fs.writeFileSync(".env","AGENTES_SECRET=x");`,
  });
  expect(JSON.parse(run.stdout).check).toBe("folder.upstream");
  expect(run.env).toBe("AGENTES_SECRET=x");
  expect(run.calls).toEqual([""]);
});

test("a fresh setup ignores another project's exported Docker and database settings", async () => {
  const run = await runAgain("", ["--network", "local", "--json"], {
    first: `require("node:fs").unlinkSync(".env");
      Object.assign(process.env, {COMPOSE_PROJECT_NAME:"agentes",COMPOSE_FILE:"/srv/agentes/compose.yml",
        POSTGRES_DB:"agentes", POSTGRES_USER:"agentes", AGENTES_SETUP_OPERATOR_PORT:"7701"});`,
  });
  expect(run.code).toBe(0);
  expect(run.env).not.toContain("agentes");
  expect(run.env).not.toContain("OPERATOR_API_TOKEN");
  expect(run.calls).not.toContain("foreign-settings");
});

test("another program on port 3000 (agentes.chat beside it): DougBot takes the next free port", async () => {
  // Port 3000 held in the setup's own process, as the original project's app holds it on the machine.
  const hold = `const held = require("node:net").createServer();
await new Promise((done) => { held.once("error", done); held.listen(3000, done); });
held.unref();
`;
  const run = await runAgain("COMPOSE_PROFILES=\n", ["--network", "local"], {
    first: hold,
    docker: `  "compose ps -q --status running") ;;`,
  });
  expect(run.code).toBe(0);
  const port = /^HOST_PORT=(\d+)$/m.exec(run.env)?.[1];
  expect(Number(port)).toBeGreaterThan(3000);
  expect(run.env).toContain(`PUBLIC_URL=http://localhost:${port}`);
  expect(run.out.replace(/\s+/g, " ")).toContain(`DougBot goes on port ${port}`);
}, 60_000);

test("a second run whose own app holds port 3000 keeps it", async () => {
  const hold = `const held = require("node:net").createServer();
await new Promise((done) => { held.once("error", done); held.listen(3000, done); });
held.unref();
`;
  const run = await runAgain("PUBLIC_URL=http://localhost:3000\nCOMPOSE_PROFILES=\n", ["--network", "local"], {
    first: hold,
  });
  expect(run.code).toBe(0);
  expect(run.env).not.toContain("HOST_PORT=");
  expect(run.env).toContain("PUBLIC_URL=http://localhost:3000");
}, 60_000);

/** Minutes pass between two looks at the clock: a wait is over after its first probe. */
const LATE_CLOCK = "const clock = Date.now; let offset = 0; Date.now = () => clock() + (offset += 600_000);\n";

/** What `fetch` of a domain with no certificate throws, and what Caddy's log says about why. */
const NO_CERTIFICATE = {
  fetch: `async () => { throw new TypeError("fetch failed", { cause: new Error("write EPROTO") }) }`,
  docker: (acme: string) =>
    `  "compose logs"*caddy) echo '{"level":"error","msg":"could not get certificate from issuer","error":"HTTP 400 urn:ietf:params:acme:error:${acme} - no"}' ;;`,
};
const TO_DOMAIN = ["--network", "domain", "--domain", "chat.example.invalid", "--timeout", "1"];

test("a domain whose certificate never comes leaves the tunnel working and says the real reason", async () => {
  const run = await runAgain("PUBLIC_URL=http://localhost:3000\nCOMPOSE_PROFILES=\n", TO_DOMAIN, {
    fetch: NO_CERTIFICATE.fetch,
    first: LATE_CLOCK,
    docker: NO_CERTIFICATE.docker("rateLimited"),
  });
  expect(run.code).toBe(1);
  expect(run.env).toContain("PUBLIC_URL=http://localhost:3000");
  expect(run.env).not.toContain("https://chat.example.invalid");
  // The app never ran on the domain's address, which would have closed the tunnel.
  expect(run.docker.filter((call) => call.includes("url=https://chat.example.invalid"))).toEqual([]);
  expect(run.docker.some((call) => call.startsWith("compose --profile https rm -sf caddy"))).toBe(true);
  expect(run.docker.at(-1)).toEndWith("| profiles= domain=chat.example.invalid url=http://localhost:3000");
  const said = run.out.replace(/\s+/g, " ");
  expect(said).toContain("rate limit");
  expect(said).toContain("This machine only");
  expect(said).toContain("-L 3000:localhost:3000");
  expect(said).not.toMatch(/TypeError|EPROTO|ECONNREFUSED/);
}, 60_000);

test('on a terminal a domain that fails has one ending: DougBot is up without it, never "Stopped"', async () => {
  const run = await runAgain("PUBLIC_URL=http://localhost:3000\nCOMPOSE_PROFILES=\n", TO_DOMAIN, {
    fetch: NO_CERTIFICATE.fetch,
    first: LATE_CLOCK,
    docker: NO_CERTIFICATE.docker("rateLimited"),
    terminal: true,
  });
  expect(run.code).toBe(1);
  expect(run.out.trim().split("\n").at(-1)).toContain("DougBot is up, without the domain");
  expect(run.out).not.toContain("Stopped");
}, 60_000);

test("a domain that doesn't go live puts back the way in of before, in the person's language", async () => {
  const run = await runAgain("PUBLIC_URL=https://dougbot.tail-scale.ts.net\nCOMPOSE_PROFILES=tailscale\n", TO_DOMAIN, {
    fetch: NO_CERTIFICATE.fetch,
    first: LATE_CLOCK,
    docker: NO_CERTIFICATE.docker("connection"),
    lang: "pt_BR.UTF-8",
  });
  expect(run.code).toBe(1);
  expect(run.env).toContain("PUBLIC_URL=https://dougbot.tail-scale.ts.net");
  expect(run.env).toContain("COMPOSE_PROFILES=tailscale");
  expect(run.docker.at(-1)).toContain("profiles=tailscale domain= url=https://dougbot.tail-scale.ts.net");
  const said = run.out.replace(/[│\s]+/g, " ");
  expect(said).toContain("portas TCP 80 e 443");
  expect(said).toContain("Só nesta máquina");
  expect(said).not.toMatch(/TypeError|EPROTO/);
}, 60_000);

test("a certificate Caddy kept from before goes live too, though its log says nothing of it", async () => {
  const run = await runAgain("PUBLIC_URL=http://localhost:3000\nCOMPOSE_PROFILES=\n", TO_DOMAIN, {
    fetch: NO_CERTIFICATE.fetch,
    first: LATE_CLOCK,
    docker: `  "compose exec -T caddy sh"*) echo /data/caddy/certificates/acme/chat.example.invalid/chat.example.invalid.crt ;;`,
  });
  expect(run.code).toBe(0);
  expect(run.env).toContain("PUBLIC_URL=https://chat.example.invalid");
}, 60_000);

test("a certificate Caddy got goes live even where this server can't open its own address", async () => {
  const run = await runAgain("PUBLIC_URL=http://localhost:3000\nCOMPOSE_PROFILES=\n", TO_DOMAIN, {
    fetch: NO_CERTIFICATE.fetch,
    first: LATE_CLOCK,
    docker: `  "compose logs"*caddy) echo '{"msg":"certificate obtained successfully","identifier":"chat.example.invalid"}' ;;`,
  });
  expect(run.code).toBe(0);
  expect(run.env).toContain("PUBLIC_URL=https://chat.example.invalid");
  expect(run.env).toContain("COMPOSE_PROFILES=https");
}, 60_000);

// Another domain by running the setup again: invitations kept going out from the one before.
const AT_OLD = "DOMAIN=chat.old.invalid\nEMAIL_FROM='DougBot <ping@chat.old.invalid>'\n";
const NEW_SENDER = "EMAIL_FROM='DougBot <ping@chat.example.invalid>'";

test("another domain takes the sender the setup derived from the one before, and says so", async () => {
  for (const env of [
    `PUBLIC_URL=http://localhost:3000\n${AT_OLD}`,
    // The old domain is gone from .env (this machine only, since): what the setup noted still finds it.
    "PUBLIC_URL=http://localhost:3000\nDOMAIN=\nEMAIL_FROM='DougBot <ping@chat.old.invalid>'\nEMAIL_FROM_DOMAIN=chat.old.invalid\n",
  ]) {
    const run = await runAgain(env, TO_DOMAIN);
    expect(run.code).toBe(0);
    expect(run.env).toContain(NEW_SENDER);
    expect(run.env).toContain("EMAIL_FROM_DOMAIN=chat.example.invalid");
    expect(run.env).not.toContain("ping@chat.old.invalid");
    expect(run.out.replace(/[│\s]+/g, " ")).toContain("Emails now go out from DougBot <ping@chat.example.invalid>");
  }
}, 60_000);

test("a sender the person chose stays under another domain, and --email-from changes it", async () => {
  const chosen = "EMAIL_FROM='Ana <oi@empresa.invalid>'";
  const env = `PUBLIC_URL=http://localhost:3000\nDOMAIN=chat.old.invalid\n${chosen}\n`;
  const kept = await runAgain(env, TO_DOMAIN);
  expect(kept.env).toContain(chosen);
  expect(kept.out.replace(/[│\s]+/g, " ")).toContain("which you chose");

  const changed = await runAgain(env, [...TO_DOMAIN, "--email-from", "Ana <oi@chat.example.invalid>"]);
  expect(changed.env).toContain("EMAIL_FROM='Ana <oi@chat.example.invalid>'");
}, 60_000);

test("a new domain whose certificate never comes keeps the sender of before", async () => {
  const run = await runAgain(`PUBLIC_URL=https://chat.old.invalid\nCOMPOSE_PROFILES=https\n${AT_OLD}`, TO_DOMAIN, {
    fetch: NO_CERTIFICATE.fetch,
    first: LATE_CLOCK,
    docker: NO_CERTIFICATE.docker("rateLimited"),
  });
  expect(run.code).toBe(1);
  expect(run.env).toContain("PUBLIC_URL=https://chat.old.invalid");
  expect(run.env).toContain("EMAIL_FROM='DougBot <ping@chat.old.invalid>'");
}, 60_000);

const endWith = async (answer: string) => {
  const run = await runAgain("PUBLIC_URL=http://localhost:3000\n", ["--network", "local"], {
    app: `{"health":{"status":"ok","version":"1.0.0"},"firstRun":false${answer}}`,
  });
  expect(run.code).toBe(0);
  return run.out.replace(/[│\s]+/g, " ");
};

test("the end says the Doug team didn't open yet, what to check, and that the rest works", async () => {
  const out = await endWith(',"dougTeam":"relay_unreachable","house":"waiting"');
  expect(out).toContain("Doug team: not open yet. Check the access to https://dougbot.app (port 443).");
  expect(out).toContain("Everything else works.");
}, 60_000);

test("the end says the Doug team is ready where its texts are here", async () => {
  expect(await endWith(',"house":"ready"')).toContain("Doug team: ready");
}, 60_000);

test("on a server with no account yet and dougbot.app answering, the team comes with the account", async () => {
  const out = await endWith(',"dougTeam":"no_workspace","house":"waiting"');
  expect(out).toContain("It comes in as soon as you create the account");
  expect(out).not.toContain("Check the access");
}, 60_000);

test("a server never given the team ends without a word of it", async () => {
  expect(await endWith("")).not.toContain("Doug team");
}, 60_000);

const WITH_SMTP = [
  "--network",
  "local",
  "--computer",
  "no",
  "--telemetry",
  "off",
  "--email",
  "smtp",
  "--email-from",
  "a@example.com",
];
/** The setup's SMTP question answered by a flag, as inside the image: no terminal, so a server that fails stops it. */
const withSmtp = (url: string, lang = "en_US.UTF-8") =>
  setup([...WITH_SMTP, "--smtp-url", url], [], {
    LANG: lang,
  });

test("an SMTP server is tried before its address is taken, and a good one is written", async () => {
  const good = await withSmtp(mail.url());
  expect(good.out).toContain("The email server answered and took the sign-in");
  expect(good.code).toBe(0);
  expect(good.written).toContain(".env");
}, 60_000);

test("a wrong SMTP password, STARTTLS missing and a closed port stop the setup, saying what to do", async () => {
  const refused = await withSmtp(mail.url("wr0ng-secret"));
  expect(refused.code).toBe(1);
  expect(refused.written).not.toContain(".env");
  expect(refused.out).toContain("refused the user or the password");
  expect(refused.out).not.toContain("wr0ng-secret");

  const plain = await withSmtp(mail.url("right", ""));
  expect(plain.code).toBe(1);
  expect(plain.out.replace(/\s+/g, " ")).toContain("smtp:// requires STARTTLS");
  expect(plain.out).toContain("?requireTLS=false");

  // TLS from the start on a port that begins without it: the real error, as Bun words it.
  const early = await withSmtp(mail.url().replace("smtp://", "smtps://"));
  expect(early.code).toBe(1);
  expect(early.out.replace(/\s+/g, " ")).toContain("this port starts without TLS");

  const closed = await withSmtp("smtps://ana:x@127.0.0.1:1", "pt_BR.UTF-8");
  expect(closed.code).toBe(1);
  expect(closed.written).not.toContain(".env");
  expect(closed.out.replace(/\s+/g, " ")).toContain("nada respondeu nesse endereço");
}, 60_000);

test("a domain with no DNS record says so in the person's language, with this server's address to point it at", async () => {
  const fetch = `async (url) => new Response(String(url).endsWith("/install/ip") ? "203.0.113.9\\n" : "{}")`;
  for (const [lang, said, value] of [
    ["pt_BR.UTF-8", "ainda não aponta para nenhum endereço", "tipo A, nome chat.example.invalid, valor 203.0.113.9"],
    ["en_US.UTF-8", "doesn't resolve to an address yet", "type A, name chat.example.invalid, value 203.0.113.9"],
  ] as const) {
    const run = await runAgain(
      "PUBLIC_URL=http://localhost:3000\n",
      ["--network", "domain", "--domain", "chat.example.invalid"],
      { fetch, lang },
    );
    const out = run.out.replace(/[│\s]+/g, " ");
    expect(out).toContain(said);
    expect(out).toContain(value);
  }
}, 60_000);

test("--domain with an IP address says in Portuguese what to do instead", async () => {
  const { out, code, written } = await setup(["--network", "domain", "--domain", "203.0.113.9"], [], {
    LANG: "pt_BR.UTF-8",
  });
  expect(code).toBe(2);
  expect(written).not.toContain(".env");
  const said = out.replace(/[│\s]+/g, " ");
  expect(said).toContain("um endereço IP não consegue certificado HTTPS");
  expect(said).toContain("Tailscale");
  expect(said).toContain("Só nesta máquina (http://localhost)");
  expect(said).toContain("túnel SSH");
}, 60_000);

/** A new folder's run with a docker that answers as a healthy one, nothing chosen about the network. */
const FIRST_RUN = ["--computer", "no", "--email", "skip", "--telemetry", "off"];

const PUBLIC = ["--network", "dougbot", "--timeout", "3"];
const ORIGIN = "https://team.example.net";
const tunnelReply = (status: string, ownerClaim = false, url = ORIGIN) =>
  `echo '${JSON.stringify({ health: { status: "ok" }, firstRun: false, ownerClaim, publicTunnel: { status }, url })}'`;

const newVps = 'require("node:fs").unlinkSync(".env");';
test("a fresh VPS gives one private action, and a second run recovers it without pulling or restarting", async () => {
  const options = { defaults: true, terminal: true, tunnel: tunnelReply("ready", true) };
  const made = await runAgain("", ["--vps"], { ...options, first: newVps });
  expect(made.code).toBe(0);
  expect(made.ownerLink).toStartWith(`${ORIGIN}/owner#claim=`);
  expect(made.out.split(made.ownerLink as string)).toHaveLength(2);
  expect(made.out).not.toContain(appLink(ORIGIN));
  expect(made.out.split(ORIGIN)).toHaveLength(2);
  expect(envValue(made.env, "TELEMETRY")).toBe("off");
  expect(made.ownerMode).toBe(0o600);
  const first = `require("node:fs").writeFileSync("${OWNER_LINK_FILE}", ${JSON.stringify(made.ownerLink)});`;
  const again = await runAgain(made.env, ["--vps"], { ...options, first });
  expect(again.code).toBe(0);
  expect(again.out).toContain(made.ownerLink as string);
  expect(again.calls.some((c) => /compose (up|pull|restart|down)/.test(c))).toBe(false);
  expect(again.env).toBe(`DOUGBOT_SECRET=secret\nPOSTGRES_PASSWORD=password\n${made.env}`);
  const lost = await runAgain(made.env, ["--vps", "--json"], { ...options, terminal: false });
  expect(lost.code).toBe(1);
  expect(JSON.parse(lost.stdout).check).toBe("vps.ownerLink");
  expect(lost.out).not.toContain("#claim=");
  expect(lost.ownerLink).toBeNull();
  const used = await runAgain(made.env, ["--vps"], { ...options, first, tunnel: tunnelReply("ready") });
  expect(used.out).not.toContain("#claim=");
  expect(used.out).toContain(ORIGIN);
  const ci = await runAgain(made.env, ["--vps"], { ...options, first: `${first}process.env.CI="1";` });
  expect(ci.out).not.toContain("#claim=");
  expect(ci.out).toContain(OWNER_LINK_FILE);
}, 60_000);

test("a healthy VPS still applies explicit setup changes", async () => {
  const saved = `PUBLIC_URL=${ORIGIN}\nPUBLIC_TUNNEL=on\nTELEMETRY=off\n`;
  const run = await runAgain(saved, ["--vps", "--telemetry", "on", "--json"], {
    defaults: true,
    tunnel: tunnelReply("ready"),
  });
  expect(run.code).toBe(0);
  expect(envValue(run.env, "TELEMETRY")).toBe("on");
}, 60_000);

test("the VPS shortcut never converts an existing private, domain or proxy install", async () => {
  for (const previous of [
    "PUBLIC_URL=http://localhost:3000",
    "COMPOSE_PROFILES=tailscale",
    "DOMAIN=example.org",
    "PUBLIC_URL=https://proxy.example.org",
  ]) {
    const run = await runAgain(previous, ["--vps", "--json"], { defaults: true });
    expect(JSON.parse(run.stdout).check).toBe("vps.existing");
    expect(run.env).toEndWith(previous);
    expect(run.calls).toEqual([""]);
  }
}, 60_000);

test("the same VPS command recovers after fallback, unless a private setup was chosen since", async () => {
  const local = JSON.stringify({
    health: { status: "ok" },
    url: "http://localhost:3000",
    firstRun: false,
    ownerClaim: true,
  });
  const flags = ["--vps", "--json"];
  const failed = await runAgain("", flags, {
    first: newVps,
    defaults: true,
    app: local,
    tunnel: tunnelReply("capacity"),
  });
  expect(JSON.parse(failed.stdout)).toMatchObject({ ok: false, network: "local", check: "publicTunnel.capacity" });
  expect(failed.calls.some((call) => call.startsWith("compose restart"))).toBe(false);
  const first = `require("node:fs").writeFileSync("${OWNER_LINK_FILE}", ${JSON.stringify(failed.ownerLink)});`;
  const retry = await runAgain(failed.env, flags, { defaults: true, first, tunnel: tunnelReply("ready", true) });
  expect(retry.code).toBe(0);
  expect(retry.ownerLink).toBe(failed.ownerLink?.replace("http://localhost:3000", ORIGIN) ?? "");
  expect(retry.out).not.toContain("#claim=");
  const privateRun = await runAgain(failed.env, ["--network", "local", "--json"], { first, app: local });
  expect(privateRun.code).toBe(0);
  const stopped = await runAgain(privateRun.env, flags, { defaults: true, first });
  expect(JSON.parse(stopped.stdout).check).toBe("vps.existing");
  expect(stopped.calls).toEqual([""]);
}, 60_000);

test("a temporary VPS tunnel failure restarts only the app once to request a new connection", async () => {
  const run = await runAgain("", ["--vps", "--json"], {
    defaults: true,
    first: newVps,
    docker: '  "compose restart --no-deps dougbot") touch .restarted ;;',
    tunnel: `if [ -e .restarted ]; then ${tunnelReply("ready", true)}; else ${tunnelReply("unavailable", true, "http://localhost:3000")}; fi`,
  });
  expect(run.code).toBe(0);
  expect(run.calls.filter((call) => call.startsWith("compose restart"))).toEqual(["compose restart --no-deps dougbot"]);
  expect(run.docker).toHaveLength(1);
  expect(run.out).not.toContain("#claim=");
  expect(JSON.parse(run.stdout).ownerLinkFile).toContain(OWNER_LINK_FILE);
}, 60_000);

test("--mydoug alone asks nothing and shows the verified owner link only on a terminal", async () => {
  const options = { defaults: true, tunnel: tunnelReply("ready", true) };
  const terminal = await runAgain("", ["--mydoug"], { ...options, terminal: true });
  expect(terminal.code).toBe(0);
  expect(terminal.ownerLink).toStartWith(`${ORIGIN}/owner#claim=`);
  expect(terminal.out.split(terminal.ownerLink as string)).toHaveLength(2);
  expect(flat(terminal.out)).toContain("sign in with Google or use a password, then choose your server name");
  const ci = await runAgain("", ["--mydoug"], { ...options, terminal: true, first: 'process.env.CI = "true";' });
  expect(ci.code).toBe(0);
  expect(ci.out).toContain(OWNER_LINK_FILE);
  expect(ci.out).not.toContain("#claim=");
  for (const flags of [[], ["--json"]]) {
    const run = await runAgain("", ["--mydoug", ...flags], options);
    expect(run.code).toBe(0);
    expect(run.ownerMode).toBe(0o600);
    expect(run.out).toContain(OWNER_LINK_FILE);
    const token = run.ownerLink?.split("#claim=")[1] ?? "";
    expect(token).toHaveLength(43);
    expect(run.out + run.env + run.calls.join("\n")).not.toContain(token);
  }
}, 60_000);

test("the DougBot domain comes first but Enter stays local, and only the owner sees the private link", async () => {
  const chosen = await runAgain("", [], {
    terminal: true,
    lang: "pt_BR.UTF-8",
    type: [["De qualquer lugar · domínio do DougBot", `1${ENTER}`]],
    tunnel: tunnelReply("ready", true),
  });
  expect(chosen.code).toBe(0);
  expect(chosen.out.indexOf("De qualquer lugar")).toBeLessThan(chosen.out.indexOf("Um domínio seu"));
  expect(flat(chosen.out)).toContain("Cloudflare, onde termina o TLS");
  expect(chosen.ownerLink).toStartWith(`${ORIGIN}/owner#claim=`);
  expect(chosen.out.split(chosen.ownerLink as string)).toHaveLength(2);
  expect(chosen.out).toContain(appLink(ORIGIN));
  const kept = await runAgain("", [], {
    terminal: true,
    type: [["From anywhere · DougBot domain", ENTER]],
  });
  expect(kept.code).toBe(0);
  expect(kept.env).toContain("PUBLIC_TUNNEL=off");
  expect(kept.ownerLink).toBeNull();
}, 60_000);

test("a public install waits for ready, saves the verified URL without restarting and keeps the token out of JSON and logs", async () => {
  const run = await runAgain("HOST_PORT=3022\nCOMPOSE_PROFILES=backup\n", [...PUBLIC, "--json"], {
    tunnel: `if [ -e .probed ]; then ${tunnelReply("ready", true)}; else touch .probed; ${tunnelReply("starting", true, "https://pending.example.net")}; fi`,
  });
  expect(run.code).toBe(0);
  expect(run.docker).toHaveLength(1);
  expect(run.docker[0]).toEndWith("| profiles=backup domain= url=http://localhost:3022");
  expect(run.calls.filter((call) => call.startsWith("compose exec -T dougbot bun"))).toHaveLength(2);
  expect(run.env).toContain("PUBLIC_TUNNEL=on");
  expect(envValue(run.env, "PUBLIC_URL")).toBe(ORIGIN);
  expect(run.ownerMode).toBe(0o600);
  const token = run.ownerLink?.split("#claim=")[1] ?? "";
  expect(token).toHaveLength(43);
  expect(envValue(run.env, "OWNER_CLAIM_SHA256")).toBe(createHash("sha256").update(token).digest("hex"));
  expect(run.env + run.out + run.calls.join("\n")).not.toContain(token);
  expect(run.out).not.toContain("pending.example.net");
  expect(JSON.parse(run.stdout)).toMatchObject({
    ok: true,
    network: "dougbot",
    url: ORIGIN,
    ownerExists: false,
    appLink: appLink(ORIGIN),
    ownerLinkFile: expect.stringContaining(OWNER_LINK_FILE),
  });
}, 60_000);

test("a planned or deferred public install never advertises an unverified link, and a second run reuses the claim", async () => {
  const plan = await runAgain("", [...PUBLIC, "--dry-run", "--json"]);
  expect(plan.env).not.toContain("PUBLIC_TUNNEL");
  expect(plan.ownerLink).toBeNull();
  expect(plan.out).toContain("PUBLIC_TUNNEL=on");
  expect(plan.out).toContain("Cloudflare");
  expect(plan.out).toContain("SHA-256");
  const deferred = await runAgain("", [...PUBLIC, "--no-start", "--json"]);
  expect(deferred.docker).toEqual([""]);
  expect(deferred.ownerLink).toStartWith("/owner#claim=");
  expect(deferred.out).not.toContain(deferred.ownerLink as string);
  expect(deferred.out).toContain("--network dougbot");
  expect(JSON.parse(deferred.stdout)).toMatchObject({ started: false, network: "dougbot" });
  const hash = envValue(deferred.env, "OWNER_CLAIM_SHA256");
  const run = await runAgain(deferred.env, ["--json"], {
    first: `require("node:fs").writeFileSync("${OWNER_LINK_FILE}", ${JSON.stringify(deferred.ownerLink)});\n`,
    tunnel: tunnelReply("ready", true),
  });
  expect(run.code).toBe(0);
  expect(run.ownerLink).toBe(`${ORIGIN}${deferred.ownerLink}`);
  expect(envValue(run.env, "OWNER_CLAIM_SHA256")).toBe(hash);
  expect(run.out).not.toContain(deferred.ownerLink as string);
  const image = await setup([...PUBLIC, ...FIRST_RUN, "--json"], []);
  expect(image.code).toBe(0);
  expect(image.written).toContain(OWNER_LINK_FILE);
  expect(image.out).toContain("--network dougbot");
  expect(image.out).not.toContain("#claim=");
}, 60_000);

test("switching public to local and back rebuilds the private owner link only on the confirmed address", async () => {
  const first = await runAgain("HOST_PORT=3080\n", [...PUBLIC, "--json"], { tunnel: tunnelReply("ready", true) });
  const claim = first.ownerLink?.slice(ORIGIN.length) ?? "";
  expect(claim).toStartWith("/owner#claim=");
  const savedLink = (link: string | null) =>
    `require("node:fs").writeFileSync("${OWNER_LINK_FILE}", ${JSON.stringify(link)});\n`;
  const localUrl = "http://localhost:3080";
  const local = await runAgain(first.env, ["--network", "local", "--json"], {
    first: savedLink(first.ownerLink),
    app: JSON.stringify({ health: { status: "ok" }, url: localUrl, firstRun: false, ownerClaim: true }),
  });
  expect(local.code).toBe(0);
  expect(local.ownerLink).toBe(`${localUrl}${claim}`);
  expect(local.ownerMode).toBe(0o600);
  expect(local.out).not.toContain(ORIGIN);
  const restored = await runAgain(local.env, [...PUBLIC, "--json"], {
    first: savedLink(local.ownerLink),
    tunnel: tunnelReply("ready", true),
  });
  expect(restored.code).toBe(0);
  expect(restored.ownerLink).toBe(first.ownerLink);
  expect(envValue(restored.env, "OWNER_CLAIM_SHA256")).toBe(envValue(first.env, "OWNER_CLAIM_SHA256"));
  expect(local.out + restored.out).not.toContain(claim);
}, 60_000);

test("the setup keeps an existing owner, a supplied claim, an owner key and the last managed address", async () => {
  const hash = "ab".repeat(32);
  const provisioned = await runAgain("", [...PUBLIC, "--owner-claim", hash, "--json"], {
    tunnel: tunnelReply("ready", true),
  });
  expect(envValue(provisioned.env, "OWNER_CLAIM_SHA256")).toBe(hash);
  expect(provisioned.ownerLink).toBeNull();
  expect(JSON.parse(provisioned.stdout).ownerExists).toBe(false);
  const key = await runAgain(`OWNER_KEY_SHA256=${hash}\n`, PUBLIC, { tunnel: tunnelReply("ready") });
  expect(key.env).not.toContain("OWNER_CLAIM_SHA256");
  const old = await runAgain("PUBLIC_URL=http://localhost:3000\n", PUBLIC, { tunnel: tunnelReply("ready") });
  expect(old.code).toBe(0);
  expect(old.env).not.toContain("OWNER_CLAIM_SHA256");
  expect(old.ownerLink).toBeNull();
  const stopped = await runAgain("PUBLIC_URL=http://localhost:3000\n", PUBLIC, {
    app: "{}",
    tunnel: tunnelReply("ready"),
  });
  expect(stopped.code).toBe(0);
  expect(stopped.env).not.toContain("OWNER_CLAIM_SHA256");
  expect(stopped.ownerLink).toBeNull();
  expect(stopped.docker).toHaveLength(1);
  const kept = await runAgain(old.env, ["--json"], { tunnel: tunnelReply("ready") });
  expect(kept.calls.some((call) => call.startsWith("compose restart"))).toBe(false);
  expect(kept.docker[0]).toEndWith(`url=${ORIGIN}`);
  expect(kept.env).not.toContain("OWNER_CLAIM_SHA256");
  expect(JSON.parse(kept.stdout)).toMatchObject({ network: "dougbot", ownerExists: true });
  const local = await runAgain(kept.env, ["--network", "local"]);
  expect(local.env).toContain("PUBLIC_TUNNEL=off");
  expect(local.env).not.toContain(ORIGIN);
}, 60_000);

test("an unverified public address leaves a new instance accessible locally with an actionable check", async () => {
  for (const status of ["capacity", "owner_required", "starting", "ready"]) {
    const run = await runAgain("HOST_PORT=3080\nBIND_ADDRESS=0.0.0.0\n", [...PUBLIC, "--json"], {
      first: LATE_CLOCK,
      tunnel: tunnelReply(status, true, status === "ready" ? `${ORIGIN}/not-an-origin` : ORIGIN),
      app: JSON.stringify({
        health: { status: "ok" },
        url: "http://localhost:3080",
        firstRun: false,
        ownerClaim: true,
      }),
    });
    const why = status === "starting" ? "timeout" : status === "ready" ? "unavailable" : status;
    expect(run.code).toBe(1);
    expect(JSON.parse(run.stdout)).toMatchObject({
      ok: false,
      network: "local",
      url: "http://localhost:3080",
      appLink: null,
      check: `publicTunnel.${why}`,
      ownerExists: false,
      ownerLinkFile: expect.stringContaining(OWNER_LINK_FILE),
      fix: expect.stringContaining("--network tailscale"),
    });
    expect(run.env).toContain("PUBLIC_TUNNEL=off");
    expect(run.ownerLink).toStartWith("http://localhost:3080/owner#claim=");
    expect(run.ownerMode).toBe(0o600);
    const token = run.ownerLink?.split("#claim=")[1] ?? "";
    expect(envValue(run.env, "OWNER_CLAIM_SHA256")).toBe(createHash("sha256").update(token).digest("hex"));
    expect(run.out + run.env + run.calls.join("\n")).not.toContain(token);
    expect(run.out).not.toContain(ORIGIN);
    expect(run.docker.at(-1)).toEndWith("url=http://localhost:3080");
  }
}, 60_000);

test("failure restores the previous domain and profiles and never prints a stale managed address", async () => {
  const before = "PUBLIC_URL=https://own.example.net\nDOMAIN=own.example.net\nCOMPOSE_PROFILES=backup,https\n";
  const failed = await runAgain(before, PUBLIC, { tunnel: tunnelReply("capacity"), lang: "pt_BR.UTF-8" });
  expect(failed.code).toBe(1);
  expect(failed.docker[0]).toStartWith("compose --profile https rm -sf caddy");
  expect(failed.docker.at(-1)).toEndWith("| profiles=backup,https domain=own.example.net url=https://own.example.net");
  expect(failed.env).toContain("PUBLIC_TUNNEL=off");
  expect(flat(failed.out)).toContain("sem endereços públicos disponíveis");
  expect(failed.out).not.toContain(ORIGIN);
  const saved = `PUBLIC_URL=${ORIGIN}\nPUBLIC_TUNNEL=on\n`;
  const again = await runAgain(saved, ["--json"], { tunnel: tunnelReply("suspended") });
  expect(again.code).toBe(1);
  expect(again.env).toContain(saved);
  expect(again.out).not.toContain(ORIGIN);
}, 60_000);

test("retrying a managed address asks the same installation for a fresh grant without restarting the database", async () => {
  const saved = `HOST_PORT=3080\nPUBLIC_URL=${ORIGIN}\nPUBLIC_TUNNEL=on\n`;
  const run = await runAgain(saved, [...PUBLIC, "--json"], {
    docker: '  "compose restart --no-deps dougbot") touch .restarted ;;',
    tunnel: `if [ -e .restarted ]; then ${tunnelReply("ready")}; else ${tunnelReply("suspended", false, "http://localhost:3080")}; fi`,
  });
  expect(run.code).toBe(0);
  expect(run.calls.filter((call) => call.startsWith("compose restart"))).toEqual(["compose restart --no-deps dougbot"]);
  expect(JSON.parse(run.stdout)).toMatchObject({ ok: true, network: "dougbot", ownerExists: true, url: ORIGIN });
}, 60_000);

test("a managed restart reports only the confirmed local fallback and keeps the reservation", async () => {
  const saved = `HOST_PORT=3080\nPUBLIC_URL=${ORIGIN}\nPUBLIC_TUNNEL=on\n`;
  for (const status of ["suspended", "unavailable", "capacity"]) {
    const local = "http://localhost:3080";
    const again = await runAgain(saved, [...PUBLIC, "--json"], { tunnel: tunnelReply(status, false, local) });
    expect(again.code).toBe(1);
    expect(again.calls.filter((call) => call.startsWith("compose restart"))).toHaveLength(1);
    expect(again.env).toContain(saved);
    expect(again.out).not.toContain(ORIGIN);
    const result = JSON.parse(again.stdout);
    expect(result).toMatchObject({
      ok: false,
      check: `publicTunnel.${status}`,
      network: "local",
      url: local,
      appLink: null,
      ownerExists: true,
    });
    expect(result.nextSteps.join(" ")).toContain("-L 3080:localhost:3080");
  }
  const wrongPort = await runAgain(saved, [...PUBLIC, "--json"], {
    tunnel: tunnelReply("suspended", false, "http://localhost:3000"),
  });
  expect(JSON.parse(wrongPort.stdout).url).toBeUndefined();
}, 60_000);

test("a failed rollback does not advertise an address that the server did not restore", async () => {
  const run = await runAgain("", [...PUBLIC, "--json"], {
    first: LATE_CLOCK,
    app: JSON.stringify({ health: { status: "ok" }, url: ORIGIN, publicTunnel: { status: "starting" } }),
    tunnel: tunnelReply("unavailable", true),
  });
  expect(run.code).toBe(1);
  const result = JSON.parse(run.stdout);
  expect(result.fix).toContain("docker compose up -d");
  expect(result.url).toBeUndefined();
  expect(run.out).not.toContain(ORIGIN);
}, 60_000);

test("an older image without public tunnel status cannot confirm a public address", async () => {
  const run = await runAgain("", [...PUBLIC, "--json"], {
    tunnel: `echo '${JSON.stringify({ health: { status: "ok" }, url: ORIGIN, ownerClaim: true })}'`,
  });
  expect(run.code).toBe(1);
  expect(JSON.parse(run.stdout)).toMatchObject({ check: "publicTunnel.unavailable", network: "local" });
  expect(run.out).not.toContain(ORIGIN);
}, 60_000);

test("closing the terminal during verification restores local access without opening the first account", async () => {
  const run = await runAgain("", PUBLIC, {
    terminal: true,
    type: [["Waiting for DougBot to verify the public HTTPS address", "SIGTERM"]],
    tunnel: tunnelReply("starting", true),
  });
  expect(run.code).toBe(143);
  expect(run.env).toContain("PUBLIC_TUNNEL=off");
  expect(run.ownerLink).toStartWith("http://localhost:3000/owner#claim=");
  expect(run.ownerMode).toBe(0o600);
  const token = run.ownerLink?.split("#claim=")[1] ?? "";
  expect(envValue(run.env, "OWNER_CLAIM_SHA256")).toBe(createHash("sha256").update(token).digest("hex"));
  expect(run.out).not.toContain(token);
  // Verification starts after the initial Compose run. The second run restores local access.
  expect(run.docker).toHaveLength(2);
  expect(run.docker[0]).toStartWith("compose up -d --quiet-pull --remove-orphans");
  expect(run.docker.at(-1)).toStartWith("compose up -d --remove-orphans");
  expect(run.out).not.toContain(ORIGIN);
}, 60_000);

test("a first run's default is this machine only: with no terminal and no --network it starts there", async () => {
  // Nothing piped, as under cloud-init or CI.
  const run = await runAgain("", []);
  expect(run.out).toContain("DougBot is up");
  expect(run.out).toContain("-L 3000:localhost:3000");
  expect(run.code).toBe(0);
  expect(run.env).toContain("PUBLIC_URL=http://localhost:3000");
  expect(run.env).not.toContain("COMPOSE_PROFILES=tailscale");
  for (const [LANG, reach, local] of [
    ["en_US.UTF-8", "How will people reach this instance?", "This machine only (http://localhost)"],
    ["pt_BR.UTF-8", "Como as pessoas vão acessar o seu DougBot?", "Só nesta máquina (http://localhost)"],
  ] as const) {
    const asked = await setup(FIRST_RUN, [], { LANG });
    expect(asked.code).toBe(0);
    expect(asked.out).toContain(reach);
    expect(asked.out).toContain(local);
    expect(asked.out).not.toMatch(/recommended|recomendado/);
    const help = await setup(["--help"], [], { LANG });
    expect(help.out).toMatch(/local \((the default|o padrão)\)/);
    expect(help.out).not.toMatch(/tailscale \((the default|o padrão)\)/);
  }
}, 90_000);

test("a this-machine-only install ends saying how to let the phone in, in each language", async () => {
  for (const [lang, said] of [
    [
      "pt_BR.UTF-8",
      "Para entrar pelo celular, rode a instalação de novo e escolha um domínio do DougBot, um domínio seu ou Tailscale.",
    ],
    ["en_US.UTF-8", "For phone access, run the setup again and choose a DougBot domain, your own domain or Tailscale."],
  ] as const) {
    const run = await runAgain("", ["--network", "local"], { lang });
    expect(run.code).toBe(0);
    expect(run.out.replace(/[│\s]+/g, " ")).toContain(said);
  }
}, 60_000);

test("--tailscale-key without --network still says Tailscale", async () => {
  const run = await setup([...FIRST_RUN, "--tailscale-key", "tskey-auth-EXAMPLE00000000", "--dry-run"], []);
  expect(run.out).toContain("network: Tailscale, COMPOSE_PROFILES=tailscale");
  const plain = await setup([...FIRST_RUN, "--dry-run"], []);
  expect(plain.out).toContain("network: this machine only");
  expect(plain.out).toContain("how people reach it (local unless you choose otherwise)");
}, 60_000);

const KEY = "tskey-auth-EXAMPLE00000000";
const TAILSCALE = ["--network", "tailscale", "--timeout", "1"];
/** Tailscale's container as it answers a key it refuses. */
const REFUSED_KEY = `  "compose exec -T tailscale tailscale status"*) echo '{"BackendState":"NeedsLogin"}' ;;
  "compose logs"*tailscale) echo 'boot: backend error: invalid key: API key kAbC123CNTRL not valid' ;;`;
/** A server on its tailnet, HTTPS proxy on; `cert` says how asking for the certificate goes. */
const ON_TAILNET = (cert: string) => `  "compose exec -T tailscale tailscale status"*)
    echo '{"BackendState":"Running","CertDomains":["dougbot.tail1234.ts.net"]}' ;;
  "compose exec -T tailscale tailscale serve status"*) echo '{"Web":{"dougbot.tail1234.ts.net:443":{}}}' ;;
  "compose exec -T tailscale tailscale cert"*) ${cert} ;;`;
/** The computers' installer, as it leaves a Mac's computer: its log saying it serves. */
const INSTALLER = `async () => new Response('mkdir -p "$HOME/.dougbot-runner" && echo "now serving 1 organization" >>"$HOME/.dougbot-runner/runner.log"')`;
const flat = (out: string) => out.replace(/[│\s]+/g, " ");

test("a refused Tailscale key leaves DougBot up on this machine, with the agents' computer, saying how to try again", async () => {
  for (const [lang, said] of [
    [
      "pt_BR.UTF-8",
      [
        "O Tailscale recusou a chave",
        "O DougBot vai ligar sem o Tailscale.",
        "Computador dos agentes: este Mac",
        "O DougBot está no ar só nesta máquina, em http://localhost:3000.",
        "Para tentar o Tailscale de novo, rode a instalação e escolha Tailscale:",
      ],
    ],
    [
      "en_US.UTF-8",
      [
        "Tailscale refused the auth key",
        "DougBot will start without Tailscale.",
        "Agents' computer: this Mac",
        "DougBot is up on this machine only, at http://localhost:3000.",
        "To try Tailscale again, run the setup and choose Tailscale:",
      ],
    ],
  ] as const) {
    const run = await runAgain("", [...TAILSCALE, "--tailscale-key", KEY], {
      lang,
      docker: REFUSED_KEY,
      fetch: INSTALLER,
      mac: true,
    });
    const out = flat(run.out);
    for (const words of said) expect(out).toContain(words);
    expect(out).toContain("-L 3000:localhost:3000");
    expect(run.out).toContain("--network tailscale --tailscale-key tskey-auth-…");
    expect(run.code).toBe(1);
    expect(run.env).toContain("PUBLIC_URL=http://localhost:3000");
    expect(run.env).not.toContain("tailscale");
    expect(run.env).not.toContain(KEY);
    expect(run.calls).toContain("rm -f dougbot-tailscale-login");
    expect(run.calls).toContain("compose --profile tailscale rm -sf tailscale");
    expect(run.docker.at(-1)).toContain("| profiles= domain= url=http://localhost:3000");
    // Tailscale was tried through Compose's environment: .env never said it.
    expect(run.docker[0]).toContain("tailscale | profiles=tailscale");
    for (const start of run.file) expect(start).toEndWith("| profiles= key=");
  }
}, 120_000);

test("a Tailscale sign-in nobody finishes leaves DougBot up on this machine, with one ending", async () => {
  const run = await runAgain("", ["--network", "tailscale"], {
    terminal: true,
    type: [["Paste an auth key, or press Enter", "\r"]],
    // Minutes pass between two looks at the clock.
    first: "const clock = Date.now; let late = 0; Date.now = () => clock() + (late += 600_000);\n",
    docker: `  "exec dougbot-tailscale-login"*) echo '{"BackendState":"NeedsLogin","AuthURL":"https://login.tailscale.com/a/abc"}' ;;`,
  });
  const out = flat(run.out);
  expect(out).toContain("https://login.tailscale.com/a/abc");
  expect(out).toContain("Nobody signed in to Tailscale within 15 minutes.");
  expect(out).toContain("DougBot is up on this machine only");
  expect(run.out.trim().split("\n").at(-1)).toContain("DougBot is up, without Tailscale");
  expect(run.out).not.toContain("Stopped");
  expect(run.code).toBe(1);
  expect(run.env).not.toContain("COMPOSE_PROFILES=tailscale");
  expect(run.env).toContain("PUBLIC_URL=http://localhost:3000");
  expect(run.calls).toContain("compose --profile tailscale rm -sf tailscale");
}, 90_000);

test("a certificate Tailscale never gives takes the server off it too", async () => {
  const run = await runAgain("PUBLIC_URL=http://localhost:3000\n", [...TAILSCALE, "--tailscale-key", KEY], {
    first: LATE_CLOCK,
    docker: ON_TAILNET("echo 'rate limited' >&2; exit 1"),
  });
  expect(flat(run.out)).toContain("DougBot is up on this machine only");
  expect(run.code).toBe(1);
  expect(run.env).toContain("PUBLIC_URL=http://localhost:3000");
  expect(run.env).not.toContain("COMPOSE_PROFILES=tailscale");
  expect(run.docker.at(-1)).toContain("| profiles= domain= url=http://localhost:3000");
}, 60_000);

test("Tailscale that works is written to .env once the server is on the tailnet, never before", async () => {
  const run = await runAgain("", [...TAILSCALE, "--tailscale-key", KEY], {
    docker: ON_TAILNET("echo '-----BEGIN CERTIFICATE-----'"),
  });
  expect(run.code).toBe(0);
  expect(run.file[0]).toEndWith("tailscale | profiles= key=");
  expect(run.file.at(-1)).toEndWith("| profiles=tailscale key=");
  expect(run.env).toContain("COMPOSE_PROFILES=tailscale");
  expect(run.env).toContain("PUBLIC_URL=https://dougbot.tail1234.ts.net");
  expect(run.env).not.toContain(KEY);
}, 60_000);

test("switching away and failing rechecks the DougBot domain before handing out a link", async () => {
  const before = "PUBLIC_TUNNEL=on\nPUBLIC_URL=https://old.example.net\n";
  const tailnet = await runAgain(before, [...TAILSCALE, "--tailscale-key", KEY, "--json"], {
    docker: REFUSED_KEY,
    tunnel: tunnelReply("ready"),
  });
  const domain = await runAgain(before, [...TO_DOMAIN, "--json"], {
    fetch: NO_CERTIFICATE.fetch,
    first: LATE_CLOCK,
    docker: NO_CERTIFICATE.docker("connection"),
    tunnel: tunnelReply("ready"),
  });
  for (const run of [tailnet, domain]) {
    expect(run.code).toBe(1);
    expect(run.env).toContain("PUBLIC_TUNNEL=on");
    expect(envValue(run.env, "PUBLIC_URL")).toBe(ORIGIN);
    expect(JSON.parse(run.stdout)).toMatchObject({ network: "dougbot", url: ORIGIN, appLink: appLink(ORIGIN) });
    expect(run.out).not.toContain("old.example.net");
  }
}, 60_000);

test("a domain that was live comes back when Tailscale doesn't come up", async () => {
  const run = await runAgain(
    "DOMAIN=chat.example.invalid\nPUBLIC_URL=https://chat.example.invalid\nCOMPOSE_PROFILES=https\n",
    [...TAILSCALE, "--tailscale-key", KEY],
    { docker: REFUSED_KEY },
  );
  expect(flat(run.out)).toContain("DougBot is up the way in from before, at https://chat.example.invalid.");
  expect(run.code).toBe(1);
  expect(run.env).toContain("COMPOSE_PROFILES=https");
  expect(run.env).toContain("DOMAIN=chat.example.invalid");
  expect(run.env).not.toContain(KEY);
  expect(run.docker.at(-1)).toContain("| profiles=https domain=chat.example.invalid url=https://chat.example.invalid");
}, 60_000);

test("a server already on its tailnet is never taken off it by a run that fails", async () => {
  const before = "COMPOSE_PROFILES=tailscale\nPUBLIC_URL=https://dougbot.tail1234.ts.net\n";
  const run = await runAgain(before, TAILSCALE, { docker: REFUSED_KEY });
  expect(run.code).toBe(1);
  expect(run.env).toContain(before);
  expect(run.calls).not.toContain("compose --profile tailscale rm -sf tailscale");
  expect(flat(run.out)).not.toContain("without Tailscale");
}, 60_000);

test("every run clears the sign-in container a run before left behind, before it starts anything", async () => {
  const run = await runAgain("", ["--network", "local"]);
  expect(run.code).toBe(0);
  const gone = run.calls.indexOf("rm -f dougbot-tailscale-login");
  expect(gone).toBeGreaterThan(-1);
  expect(gone).toBeLessThan(run.calls.findIndex((call) => call.startsWith("compose up")));
  // A plan changes nothing.
  const plan = await runAgain("", ["--network", "local", "--dry-run"]);
  expect(plan.calls).not.toContain("rm -f dougbot-tailscale-login");
}, 60_000);

/** Ctrl-C's signal to the whole process group would reach this test too: the setup's own exit is what's seen. */
const OWN_GROUP =
  "const kill = process.kill.bind(process); process.kill = (pid, signal) => pid === 0 || kill(pid, signal);\n";
const WAITING_SIGN_IN = {
  terminal: true,
  first: OWN_GROUP,
  docker: `  "exec dougbot-tailscale-login"*) echo '{"BackendState":"NeedsLogin","AuthURL":"https://login.tailscale.com/a/abc"}' ;;`,
};

test("Ctrl-C while waiting for the sign-in takes the sign-in away and says how to install without Tailscale", async () => {
  for (const [lang, asked, waiting, said] of [
    [
      "pt_BR.UTF-8",
      "ou aperte Enter para entrar por um link",
      "Esperando você entrar",
      'Para instalar sem o Tailscale, rode a instalação de novo e escolha "Só nesta máquina" (--network local):',
    ],
    [
      "en_US.UTF-8",
      "or press Enter to sign in with a link",
      "Waiting for you to sign in",
      'To install without Tailscale, run the setup again and choose "This machine only" (--network local):',
    ],
  ] as const) {
    const run = await runAgain("", ["--network", "tailscale"], {
      ...WAITING_SIGN_IN,
      lang,
      type: [
        [asked, "\r"],
        [waiting, "\x03"],
      ],
    });
    expect(run.code).toBe(130);
    expect(flat(run.out)).toContain(said);
    expect(run.out).toMatch(/\$?curl -fsSL https:\/\/dougbot\.app\/install \| sh -s -- --dir \S+ --network local/);
    // Gone after the sign-in started, not only before.
    const started = run.calls.findIndex((call) => call.startsWith("compose run -d"));
    expect(run.calls.slice(started)).toContain("rm -f dougbot-tailscale-login");
    expect(run.calls.slice(started)).toContain("compose --profile tailscale rm -sf tailscale");
    expect(run.env).not.toContain("COMPOSE_PROFILES=tailscale");
    expect(run.env).toContain("PUBLIC_URL=http://localhost:3000");
  }
}, 120_000);

test("a session closed while waiting for the sign-in takes the sign-in away too", async () => {
  const run = await runAgain("", ["--network", "tailscale"], {
    ...WAITING_SIGN_IN,
    type: [
      ["or press Enter to sign in with a link", "\r"],
      ["Waiting for you to sign in", "SIGTERM"],
    ],
  });
  expect(run.code).toBe(143);
  const started = run.calls.findIndex((call) => call.startsWith("compose run -d"));
  expect(run.calls.slice(started)).toContain("rm -f dougbot-tailscale-login");
  expect(run.env).not.toContain("COMPOSE_PROFILES=tailscale");
}, 60_000);

test("Ctrl-C at the Tailscale key says how to install without it, and changes nothing", async () => {
  const run = await runAgain("", ["--network", "tailscale"], {
    ...WAITING_SIGN_IN,
    type: [["or press Enter to sign in with a link", "\x03"]],
  });
  expect(run.code).toBe(130);
  expect(flat(run.out)).toContain("To install without Tailscale");
  expect(run.calls).not.toContain("compose --profile tailscale rm -sf tailscale");
  expect(run.env).toBe("DOUGBOT_SECRET=secret\nPOSTGRES_PASSWORD=password\n");
}, 60_000);

test("with no terminal and no key, the setup says how to install without Tailscale and never to paste below", async () => {
  for (const [lang, said, never] of [
    ["pt_BR.UTF-8", 'Ou instale sem o Tailscale, em "Só nesta máquina" (--network local):', "cole abaixo"],
    ["en_US.UTF-8", 'Or install without Tailscale, as "This machine only" (--network local):', "paste it below"],
  ] as const) {
    // Nothing piped, as under cloud-init or CI.
    const run = await runAgain("", ["--network", "tailscale"], { lang });
    expect(run.code).toBe(1);
    expect(flat(run.out)).toContain(said);
    expect(run.out).toMatch(/\$ curl -fsSL https:\/\/dougbot\.app\/install \| sh -s -- --dir \S+ --network local/);
    expect(flat(run.out)).toContain("--tailscale-key");
    expect(flat(run.out)).not.toContain(never);
    // On a terminal that can't offer a link (--no-start), the key is still pasted there.
    const typed = await runAgain("", ["--network", "tailscale", "--no-start"], {
      lang,
      terminal: true,
      first: OWN_GROUP,
      type: [[never, "\x03"]],
    });
    expect(typed.code).toBe(130);
  }
}, 90_000);

test("what to do after a refused key or a link nobody opened names Tailscale, since it's no longer the default", async () => {
  for (const [lang, choose, local] of [
    ["pt_BR.UTF-8", "--network tailscale --tailscale-key", "O DougBot está no ar só nesta máquina"],
    ["en_US.UTF-8", "--network tailscale --tailscale-key", "DougBot is up on this machine only"],
  ] as const) {
    const run = await runAgain("", [...TAILSCALE, "--tailscale-key", KEY], { lang, docker: REFUSED_KEY });
    const out = flat(run.out);
    expect(out).toContain(choose);
    expect(out).toContain(local);
    expect(out).not.toMatch(/cole abaixo|paste it below/);
  }
  const link = await runAgain("", ["--network", "tailscale"], {
    ...WAITING_SIGN_IN,
    first: `${OWN_GROUP}const clock = Date.now; let late = 0; Date.now = () => clock() + (late += 600_000);\n`,
    type: [["or press Enter to sign in with a link", "\r"]],
  });
  expect(flat(link.out)).toContain("Run the setup again and choose Tailscale: it shows a new link.");
}, 90_000);
