import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OpenAPIHono } from "@hono/zod-openapi";
import { run } from "../../../packages/cli/src/run";
import { dougInstallPs1, dougInstallSh, registerDougCli } from "../src/doug-cli";
import { authorize } from "./ai-apps";
import { type Browser, browser, createTestServer, ORIGIN, seedOrg, signUp, type TestServer } from "./harness";

/** The `doug` command of this server (docs/adr/doug-0220-local-folder-and-cli.md): installed from it, signed in to it. */

setDefaultTimeout(60_000);

const ROOT = join(import.meta.dir, "../../..");
const temp = () => realpathSync(mkdtempSync(join(tmpdir(), "doug-server-")));

describe("signing in from the terminal", () => {
  let t: TestServer | null = null;
  let home = "";
  afterEach(async () => {
    await t?.close();
    t = null;
    rmSync(home, { recursive: true, force: true });
  });

  /** `doug …` against this server, with `person` as who allows it in the browser. */
  async function doug(server: TestServer, argv: string[], person?: Browser, decision = "allow", orgId = "") {
    const out: string[] = [];
    const err: string[] = [];
    let seen = "";
    const visited: Promise<void>[] = [];
    const visit = async (address: string) => {
      const q = Object.fromEntries(new URL(address).searchParams);
      const { location } = await authorize(server, q);
      const req = new URL(location).searchParams.get("req") ?? "";
      const decided = await person?.(`/api/app/authorize/${req}`, { json: { decision, orgId, access: "write" } });
      const { redirectTo } = (await (decided as Response).json()) as { redirectTo: string };
      expect((await fetch(redirectTo)).status).toBe(200);
    };
    const exit = await run({
      argv,
      cwd: home,
      env: { HOME: home, DOUGBOT_LANG: "en" },
      stdin: { isTTY: false } as never,
      stdout: { write: (text: string) => out.push(text), isTTY: false } as never,
      stderr: {
        isTTY: false,
        write: (text: string) => {
          err.push(text);
          const address = /https?:\/\/\S+\/api\/oauth\/authorize\?\S+/.exec(err.join(""))?.[0];
          if (address && address !== seen) {
            seen = address;
            visited.push(visit(address));
          }
          return true;
        },
      } as never,
      fetch: async (url, init) => server.app.request(url.replace(ORIGIN, ""), init),
    });
    await Promise.all(visited);
    return { exit, out: out.join(""), err: err.join("") };
  }

  test("the browser's yes connects this computer, a second one replaces it, and logout ends it", async () => {
    t = await createTestServer();
    home = temp();
    const b = browser(t);
    await signUp(b, "ana@example.com");
    const { orgId } = await seedOrg(b);
    const got = await doug(t, ["login", "localhost:3000", "--json"], b, "allow", orgId);
    expect({ exit: got.exit, said: got.exit ? got.out : "" }).toEqual({ exit: 0, said: "" });
    expect(JSON.parse(got.out)).toMatchObject({ server: ORIGIN, workspace: { id: orgId } });
    const file = join(home, ".config", "dougbot", "cli.json");
    const first = JSON.parse(readFileSync(file, "utf8")).signIn as { refresh: string; clientId: string };
    // The answer says who, never the tokens.
    expect(got.out + got.err).not.toContain(first.refresh);
    // The person finds it by name among their apps.
    const apps = JSON.stringify(await (await b(`/api/app/organizations/${orgId}/apps`)).json());
    expect(apps).toContain("doug (");
    expect(JSON.parse((await doug(t, ["agents", "--json"])).out)).toMatchObject({ workspace: { id: orgId } });
    expect(JSON.parse((await doug(t, ["list", "--json"])).out)).toMatchObject({ requests: [] });

    expect((await doug(t, ["login", "--json"], b, "allow", orgId)).exit).toBe(0);
    const old = await t.app.request("/api/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: first.refresh,
        client_id: first.clientId,
      }).toString(),
    });
    expect(old.status).toBe(400);

    expect(JSON.parse((await doug(t, ["logout", "--json"])).out)).toEqual({ signed_out: true });
    expect((await doug(t, ["agents", "--json"])).exit).toBe(3);
  });

  test("a no in the browser changes nothing", async () => {
    t = await createTestServer();
    home = temp();
    const b = browser(t);
    await signUp(b, "ana@example.com");
    const { orgId } = await seedOrg(b);
    const got = await doug(t, ["login", "localhost:3000", "--json"], b, "deny", orgId);
    expect({ exit: got.exit, code: JSON.parse(got.out).error.code }).toEqual({ exit: 1, code: "cli.login_refused" });
    expect(existsSync(join(home, ".config", "dougbot", "cli.json"))).toBe(false);
  });
});

describe("installing it", () => {
  let web = "";
  let server: ReturnType<typeof Bun.serve>;
  let address = "";
  beforeAll(async () => {
    web = temp();
    const built = await Bun.build({
      entrypoints: [join(ROOT, "packages/cli/src/index.ts")],
      target: "node",
      banner: "#!/usr/bin/env node",
      outdir: join(web, "install"),
      naming: "doug.js",
    });
    expect(built.success).toBe(true);
    const app = new OpenAPIHono();
    // The port is known only once it listens: the routes come after.
    server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req) => app.fetch(req) });
    address = `http://127.0.0.1:${server.port}`;
    registerDougCli(app, { webDir: web, publicUrl: `${address}/` });
  });
  afterAll(() => {
    server.stop(true);
    rmSync(web, { recursive: true, force: true });
  });

  async function sh(home: string, env: Record<string, string> = {}) {
    // A folder with a project's own Bun settings, which must never reach the program.
    const project = join(home, "project");
    mkdirSync(project, { recursive: true });
    writeFileSync(join(project, "bunfig.toml"), 'preload = ["./missing.js"]\n');
    const script = await (await fetch(`${address}/install/doug.sh`)).text();
    const child = Bun.spawn(["sh"], {
      cwd: project,
      env: {
        HOME: home,
        PATH: [join(process.execPath, ".."), "/usr/bin", "/bin"].join(":"),
        SHELL: "/bin/bash",
        LANG: "pt_BR.UTF-8",
        ...env,
      },
      stdin: new Blob([script]),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err, exit] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return { exit, said: out + err };
  }

  test.if(process.platform !== "win32")(
    "one line puts it where the terminal finds it, pointed at this server",
    async () => {
      const home = temp();
      try {
        const got = await sh(home);
        expect({ exit: got.exit, said: got.exit ? got.said : "" }).toEqual({ exit: 0, said: "" });
        const at = join(home, ".local", "bin", "doug");
        expect(got.said).toContain(at);
        const version = Bun.spawnSync([at, "--version"], {
          cwd: join(home, "project"),
          env: { HOME: home, PATH: "/usr/bin:/bin" },
        });
        expect(version.stdout.toString().trim()).toMatch(/^\d+\.\d+\.\d+$/);
        expect(JSON.parse(readFileSync(join(home, ".config", "dougbot", "cli.json"), "utf8"))).toEqual({
          server: address,
        });
        expect(readFileSync(join(home, ".bashrc"), "utf8")).toContain(".local/bin");
        // Again over itself: an update, nothing doubled.
        expect((await sh(home)).exit).toBe(0);
        expect(readFileSync(join(home, ".bashrc"), "utf8").match(/export PATH/g)).toHaveLength(1);
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    },
  );

  test("a server with no program in its build says so, never the web app's page", async () => {
    const app = new OpenAPIHono();
    registerDougCli(app, { webDir: join(web, "none"), publicUrl: "https://a.test" });
    const res = await app.request("/install/doug.js");
    expect({ status: res.status, body: await res.text() }).toEqual({ status: 404, body: "Not found" });
  });

  test("/install/doug.js serves precompressed sidecars with ETag and 304 support", async () => {
    const dir = temp();
    try {
      mkdirSync(join(dir, "install"), { recursive: true });
      const body = `#!/usr/bin/env node\n${"console.log('doug');\n".repeat(200)}`;
      writeFileSync(join(dir, "install", "doug.js"), body);
      writeFileSync(join(dir, "install", "doug.js.zst"), Bun.zstdCompressSync(Buffer.from(body)));
      const app = new OpenAPIHono();
      registerDougCli(app, { webDir: dir, publicUrl: "https://a.test" });

      const first = await app.request("/install/doug.js", { headers: { "accept-encoding": "zstd, gzip" } });
      expect(first.status).toBe(200);
      expect(first.headers.get("content-encoding")).toBe("zstd");
      expect(first.headers.get("cache-control")).toBe("no-cache");
      const etag = first.headers.get("etag");
      expect(etag).toBeTruthy();
      expect(new TextDecoder().decode(Bun.zstdDecompressSync(new Uint8Array(await first.arrayBuffer())))).toBe(body);

      const notMod = await app.request("/install/doug.js", {
        headers: { "accept-encoding": "zstd, gzip", "if-none-match": etag ?? "" },
      });
      expect(notMod.status).toBe(304);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a server's address never becomes a command", () => {
    const odd = "https://a.test/'; echo no; '";
    expect(dougInstallSh(odd)).toContain(`SERVER='https://a.test/'\\''; echo no; '\\'''`);
    expect(dougInstallPs1(odd)).toContain("$Server = 'https://a.test/''; echo no; '''");
    // `irm` reads a script with no charset as Latin-1.
    expect(/^[\t\n\r -~]*$/.test(dougInstallPs1("https://a.test"))).toBe(true);
  });
});
