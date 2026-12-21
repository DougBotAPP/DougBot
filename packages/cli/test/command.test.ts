import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Glob } from "bun";
import { createClient, serverUrl, ToolError } from "../src/api";
import { parseArgs } from "../src/args";
import { githubRepo, projectAt } from "../src/git";
import { allowHere, homesHere, isHere } from "../src/here";
import { safe } from "../src/run";
import { answerOf } from "../src/signin";
import { configDir, createStore, type SignIn } from "../src/store";
import { TEXTS } from "../src/text";
import { doug, gone, tempHome } from "./here";

let home = "";
beforeEach(() => {
  home = tempHome();
});
afterEach(() => gone(home));

describe("the command line", () => {
  test("a command and its flags in Portuguese and in English are the same", () => {
    const pt = parseArgs(["pedir", "arruma", "o", "login", "--projeto", ".", "--ia=codex", "--sim", "--esperar=30"]);
    const en = parseArgs(["dev", "arruma", "o", "login", "-p", ".", "--ai", "codex", "-y", "--wait=30"]);
    expect(pt).toEqual(en);
    expect(pt).toMatchObject({
      command: "dev",
      words: ["arruma", "o", "login"],
      values: { project: ".", ai: "codex" },
      on: { yes: true },
      wait: 30,
    });
  });
  test("words after -- are the request, whatever they look like", () => {
    expect(parseArgs(["dev", "--", "--json", "vira", "o", "padrão"]).words).toEqual(["--json", "vira", "o", "padrão"]);
  });
  test("a wrong flag, a flag with no value and a wrong command say so, and exit 2", async () => {
    expect(() => parseArgs(["dev", "x", "--ai"])).toThrow("--ai");
    for (const [argv, code] of [
      [["status", "--nope"], "cli.bad_flag"],
      [["dev", "x", "--wait=soon"], "cli.bad_flag"],
      [["fly"], "cli.unknown_command"],
    ] as const) {
      const got = await doug([...argv, "--json"], { env: { HOME: home } });
      expect({ exit: got.exit, code: JSON.parse(got.out).error.code }).toEqual({ exit: 2, code });
    }
  });
  test("with no agent that can start, the projects say why and name nobody", async () => {
    const env = { HOME: home };
    createStore(configDir(env)).update(() => ({
      signIn: { server: "https://dougbot.test", workspace: { id: "o", name: "Acme" }, person: "Ana", access: "agp_x" },
    }));
    const answer = {
      workspace: { id: "o", name: "Acme" },
      agents: [{ id: "a", handle: "rosa", name: "Rosa", ready: false, reason: "no_computer", computer: null }],
    };
    const got = await doug(["projects", "--json"], {
      env,
      fetch: async () => Response.json({ jsonrpc: "2.0", id: 1, result: { content: [], structuredContent: answer } }),
    });
    expect({ exit: got.exit, error: JSON.parse(got.out).error }).toEqual({
      exit: 1,
      error: { code: "cli.no_ready_agent", message: expect.any(String), fix: expect.stringContaining("@rosa: ") },
    });
  });
  test("with no sign-in it says how to make one, in the reader's language, and exits 3", async () => {
    const pt = await doug(["status"], { env: { HOME: home, DOUGBOT_LANG: "pt" } });
    expect({ exit: pt.exit, out: pt.out }).toEqual({ exit: 3, out: "" });
    expect(pt.err).toContain("Rode: doug login");
    const en = await doug(["status", "--json"], { env: { HOME: home } });
    expect(JSON.parse(en.out).error).toMatchObject({ code: "cli.signed_out" });
  });
});

describe("the project of a folder", () => {
  test("a GitHub remote in every spelling, and no other host", () => {
    for (const remote of [
      "https://github.com/acme/loja.git",
      "https://token@github.com/acme/loja",
      "git@github.com:acme/loja.git\n",
      "ssh://git@github.com/acme/loja.git",
      "ssh://git@ssh.github.com:443/acme/loja.git",
    ])
      expect(githubRepo(remote)).toBe("acme/loja");
    for (const remote of [
      "https://gitlab.com/acme/loja.git",
      "https://github.com.evil.test/acme/loja",
      "https://evil.test/github.com/acme/loja",
      "/srv/git/loja.git",
    ])
      expect(githubRepo(remote)).toBeNull();
  });
  test("its root from any folder in it, and what is in no commit", () => {
    const site = join(home, "site");
    mkdirSync(join(site, "src"), { recursive: true });
    expect(projectAt(site)).toBeNull();
    execFileSync("git", ["-C", site, "init", "-b", "main"], { stdio: "ignore" });
    writeFileSync(join(site, "a.ts"), "1");
    writeFileSync(join(site, "src", "b.ts"), "1");
    expect(projectAt(join(site, "src"))).toEqual({ root: site, repo: null, loose: 2 });
  });
});

describe("this computer", () => {
  test("is found by the id of a connection here, of any workspace, or by its name", () => {
    const put = (dir: string, machineId: string) => {
      mkdirSync(join(home, dir), { recursive: true });
      writeFileSync(join(home, dir, "config.json"), JSON.stringify({ machineId, token: "secret" }));
    };
    put(".dougbot-runner", "m-1");
    put(".dougbot-runner/orgs/acme", "m-2");
    put(".agentes-runner/host/orgs/beta", "m-3");
    const homes = homesHere({}, home);
    expect(homes.map((h) => h.machineId).sort()).toEqual(["m-1", "m-2", "m-3"]);
    expect(isHere({ id: "m-2", name: "other" }, homes, "mac")).toBe(true);
    expect(isHere({ id: "x", name: "Ana's-Mac.local" }, homes, "anas-mac")).toBe(true);
    expect(isHere({ id: "x", name: "server" }, homes, "anas-mac")).toBe(false);
    expect(isHere(null, homes, "")).toBe(false);
  });
});

describe.if(process.platform !== "win32")("allowing a folder here", () => {
  test("goes through this computer's own DougBot, and its reason is kept", async () => {
    const dir = join(home, ".dougbot-runner");
    const there = { dir, machineId: "m-1" };
    expect(await allowHere(there, "/srv/loja", "rosa", {})).toBe("absent");
    mkdirSync(join(dir, "bin"), { recursive: true });
    const runner = (script: string) =>
      writeFileSync(join(dir, "bin", "dougbot-runner"), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
    runner(`echo "$*" > ${home}/asked`);
    expect(await allowHere(there, "/srv/loja", "rosa", {})).toBe("allowed");
    expect(readFileSync(join(home, "asked"), "utf8")).toBe(`folders allow /srv/loja --agent rosa --home ${dir}\n`);
    runner("echo '/dev is a system folder' >&2; exit 1");
    expect(await allowHere(there, "/dev", "rosa", {})).toEqual({ refused: "/dev is a system folder" });
  });
});

describe("the sign-in", () => {
  test("is kept in a file only its person reads", () => {
    const store = createStore(configDir({ HOME: home }, "linux"));
    store.update((s) => ({ ...s, server: "https://dougbot.test" }));
    expect(store.file).toBe(join(home, ".config", "dougbot", "cli.json"));
    expect(statSync(store.file).mode & 0o777).toBe(0o600);
    expect(statSync(join(home, ".config", "dougbot")).mode & 0o777).toBe(0o700);
    writeFileSync(store.file, "{ half");
    expect(store.read()).toEqual({});
  });
  test("takes only this sign-in's answer, from this server", () => {
    const back = "http://127.0.0.1:5000/callback";
    expect(answerOf(`${back}?code=c&state=s&iss=https%3A%2F%2Fa.test%2F`, "s", "https://a.test")).toEqual({
      code: "c",
    });
    expect(answerOf(`${back}?error=access_denied&state=s`, "s", "https://a.test")).toEqual({ error: "access_denied" });
    expect(answerOf(`${back}?code=c&state=other`, "s", "https://a.test")).toBeNull();
    expect(answerOf(`${back}?code=c&state=s&iss=https://b.test`, "s", "https://a.test")).toBeNull();
    expect(answerOf("not an address", "s", "https://a.test")).toBeNull();
  });
  test("a server as people type it", () => {
    expect(serverUrl(" dougbot.app/org/x ")).toBe("https://dougbot.app");
    expect(serverUrl("localhost:3000")).toBe("http://localhost:3000");
    expect(serverUrl("http://10.0.0.4:3000/")).toBe("http://10.0.0.4:3000");
    expect(() => serverUrl("https://")).toThrow();
  });

  const signIn = (more: Partial<SignIn> = {}): SignIn => ({
    server: "https://a.test",
    workspace: { id: "w", name: "W" },
    person: "Ana",
    access: "old",
    refresh: "r1",
    clientId: "c",
    expiresAt: Date.now() + 3_600_000,
    ...more,
  });
  const ok = (value: unknown) =>
    Response.json({ jsonrpc: "2.0", id: 1, result: { content: [], structuredContent: value } });
  const client = (answers: (url: string, init?: RequestInit) => Response | Error, more: Partial<SignIn> = {}) => {
    const store = createStore(configDir({ HOME: home }, "linux"));
    store.update(() => ({ signIn: signIn(more) }));
    const asked: string[] = [];
    const made = createClient({
      store,
      signIn: signIn(more),
      kept: true,
      wait: async () => {},
      fetch: async (url, init) => {
        asked.push(url);
        const answer = answers(url, init);
        if (answer instanceof Error) throw answer;
        return answer;
      },
    });
    return { store, asked, ...made };
  };
  const bearer = (init?: RequestInit) => new Headers(init?.headers).get("authorization");

  test("a refused token is renewed once, kept, and the call made again", async () => {
    const c = client((url, init) =>
      url.endsWith("/token")
        ? Response.json({ access_token: "new", refresh_token: "r2", expires_in: 3600 })
        : bearer(init) === "Bearer new"
          ? ok({ yes: 1 })
          : new Response(null, { status: 401 }),
    );
    expect(await c.call<{ yes: number }>("dev_list", {})).toEqual({ yes: 1 });
    expect(c.store.read().signIn).toMatchObject({ access: "new", refresh: "r2", person: "Ana" });
  });
  test("a connection the person removed says to sign in again", async () => {
    const c = client((url) =>
      url.endsWith("/token")
        ? Response.json({ error: "invalid_grant" }, { status: 400 })
        : new Response(null, { status: 401 }),
    );
    await expect(c.call("dev_list", {})).rejects.toMatchObject({ code: "cli.signed_out", exit: 3 });
  });
  test("a read is asked again when the server falls, a change never is", async () => {
    let falls = 2;
    const read = client(() => (falls-- > 0 ? new Error("down") : ok({ yes: 1 })));
    expect(await read.call<{ yes: number }>("dev_list", {}, { read: true })).toEqual({ yes: 1 });
    const change = client(() => new Error("down"));
    await expect(change.call("dev_start", {})).rejects.toMatchObject({ code: "cli.unanswered" });
    expect(change.asked).toHaveLength(1);
  });
  test("a tool's refusal keeps its code, and one the server doesn't have is a server to update", async () => {
    const c = client((_, init) =>
      JSON.parse(String(init?.body)).params.name === "dev_old"
        ? Response.json({ jsonrpc: "2.0", id: 1, error: { code: -32602, message: "Tool dev_old not found" } })
        : Response.json({
            jsonrpc: "2.0",
            id: 1,
            result: {
              isError: true,
              content: [{ type: "text", text: 'Busy {"code":"dev.busy"}' }],
              _meta: { "dougbot/error": { code: "dev.busy", params: {} } },
            },
          }),
    );
    await expect(c.call("dev_old", {})).rejects.toMatchObject({ code: "cli.no_tool" });
    const refused = (await c.call("dev_apply", {}).catch((e) => e)) as ToolError;
    expect(refused).toBeInstanceOf(ToolError);
    expect({ message: refused.message, code: refused.refusal?.code }).toEqual({ message: "Busy", code: "dev.busy" });
  });
});

test("nothing an agent wrote moves the cursor, colours the terminal or turns a line around", () => {
  expect(safe("a\u001b[31mb\u0007\u202ec\u009b2J\nd\te")).toBe("a[31mbc2J\nd\te");
});

describe("words", () => {
  test("every sentence of one language is in the other, with the same places in it", () => {
    const places = (value: unknown): unknown =>
      typeof value === "string"
        ? (value.match(/\{\w+\}/g) ?? []).sort()
        : value && typeof value === "object"
          ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, places(v)]))
          : typeof value;
    expect(places(TEXTS.pt)).toEqual(places(TEXTS.en));
  });

  /** What only the app's own screens ask for: no command reaches it. */
  const SCREENS = /^dev\.(check_|team_|pull_merged|edited|discarded)/;
  test("every refusal of the DEV area has its sentence", () => {
    const engine = join(import.meta.dir, "../../engine/src");
    const codes = new Set<string>();
    for (const file of [...new Glob("dev/*.ts").scanSync(engine), "apps/dev-tools.ts"])
      for (const [, code] of readFileSync(join(engine, file), "utf8").matchAll(
        /new \w*Error\((?:[^()]|\([^()]*\))*?"((?:dev|mission)\.[a-z_]+)"/g,
      ))
        if (code) codes.add(code);
    expect(codes.size).toBeGreaterThan(20);
    const missing = [...codes].filter((code) => !SCREENS.test(code) && !(code in TEXTS.en.errors)).sort();
    expect(missing).toEqual([]);
  });
});
