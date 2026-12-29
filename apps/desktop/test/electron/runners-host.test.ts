import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  find,
  forgetServedHere,
  here,
  hostServers,
  LOCAL,
  localPorts,
  servedHere,
  tailnetServers,
} from "../../electron/main/discover";
import { parse as parseHostSync } from "../../electron/main/host-sync";
import { configurePaths } from "../../electron/main/paths";
import * as r from "../../electron/main/runners";
import * as t from "../../electron/main/tailscale";

let root = "";
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "dougbot-runners-"));
});
afterEach(() => {
  configurePaths(null);
  forgetServedHere();
  rmSync(root, { recursive: true, force: true });
});

const home = (id: string, config: string | null) => {
  mkdirSync(join(root, id), { recursive: true });
  if (config !== null) writeFileSync(join(root, id, "config.json"), config);
};
const texts = (lines: Buffer[]) => lines.map((l) => l.toString("utf8").trim());

describe("the runner's lines", () => {
  test("whole lines without newlines", () => {
    const s = new r.LineSplitter();
    expect(texts(s.push(Buffer.from('{"a":1}')))).toEqual(['{"a":1}']);
    expect(texts(s.push(Buffer.from('{"b":2}')))).toEqual(['{"b":2}']);
  });

  test("several lines and pieces", () => {
    const s = new r.LineSplitter();
    expect(texts(s.push(Buffer.from('{"a":1}\n{"b":')))).toEqual(['{"a":1}']);
    expect(texts(s.push(Buffer.from("2}\n")))).toEqual(['{"b":2}']);
    expect(texts(s.push(Buffer.from('{"c":{"d":')))).toEqual([]);
    expect(texts(s.push(Buffer.from("3}}")))).toEqual(['{"c":{"d":3}}']);
    // A tail that is valid JSON on its own (a number) is still a tail.
    expect(texts(s.push(Buffer.from('{"n":12')))).toEqual([]);
    expect(texts(s.push(Buffer.from("3")))).toEqual([]);
    expect(texts(s.push(Buffer.from("}")))).toEqual(['{"n":123}']);
  });

  test("stray output does not swallow later lines", () => {
    const s = new r.LineSplitter();
    expect(texts(s.push(Buffer.from("warning: something")))).toEqual([]);
    expect(texts(s.push(Buffer.from('{"type":"event"}')))).toEqual(['{"type":"event"}']);
    expect(texts(s.push(Buffer.from('{"type":"reply"}')))).toEqual(['{"type":"reply"}']);
  });

  test("a line past the limit is dropped, not kept for ever", () => {
    const s = new r.LineSplitter();
    expect(s.push(Buffer.alloc(r.MAX_LINE + 10, "a"))).toEqual([]);
    expect(texts(s.push(Buffer.from('{"ok":true}\n')))).toEqual(['{"ok":true}']);
  });

  test("LineSplitter matches reference behavior across chunk splits, stray output, nested braces, and whitespace", () => {
    const refIsJson = (bytes: Buffer): boolean => {
      const first = bytes.find((b) => !(b === 0x20 || (b >= 0x09 && b <= 0x0d)));
      if (first !== 0x7b) return false;
      try {
        const value: unknown = JSON.parse(bytes.toString("utf8"));
        return typeof value === "object" && value !== null && !Array.isArray(value);
      } catch {
        return false;
      }
    };
    const makeRef = () => {
      let buf = Buffer.alloc(0);
      return (chunk: Buffer): Buffer[] => {
        const out: Buffer[] = [];
        if (buf.length > 0) {
          const nl = chunk.indexOf(0x0a);
          const first = nl >= 0 ? chunk.subarray(0, nl) : chunk;
          if (refIsJson(first) && !refIsJson(Buffer.concat([buf, first]))) buf = Buffer.alloc(0);
        }
        buf = Buffer.concat([buf, chunk]);
        for (let pos = buf.indexOf(0x0a); pos >= 0; pos = buf.indexOf(0x0a)) {
          out.push(buf.subarray(0, pos + 1));
          buf = buf.subarray(pos + 1);
        }
        if (refIsJson(buf)) {
          out.push(buf);
          buf = Buffer.alloc(0);
        }
        if (buf.length > r.MAX_LINE) buf = Buffer.alloc(0);
        return out;
      };
    };

    const bigPayload = JSON.stringify({ type: "frame", text: "olá-🚀-".repeat(4000), nested: { a: 1, b: [1, 2, 3] } });
    const sequences: Buffer[][] = [
      // Large JSON line split into arbitrary chunks without newline, then with newline.
      Array.from({ length: Math.ceil(bigPayload.length / 97) }, (_, i) =>
        Buffer.from(bigPayload).subarray(i * 97, (i + 1) * 97),
      ),
      [
        Buffer.alloc(0),
        Buffer.from("   "),
        Buffer.from('{"leading":"ws"}'),
        Buffer.from("stray "),
        Buffer.from("output "),
        Buffer.from('{"recovered":1}\n{"second":2}'),
        Buffer.from('{"nested":[{"id":1}'),
        Buffer.from(',{"id":2}'),
        Buffer.from("]}  \r\t"),
        Buffer.from('{"after":"spaces"}\n\n'),
        Buffer.from("partial "),
        Buffer.alloc(r.MAX_LINE + 5, "x"),
        Buffer.from('{"fresh":true}'),
      ],
    ];

    for (const seq of sequences) {
      const fast = new r.LineSplitter();
      const refPush = makeRef();
      for (const chunk of seq) {
        const a = fast.push(chunk).map((b) => b.toString("utf8"));
        const b = refPush(chunk).map((x) => x.toString("utf8"));
        expect(a).toEqual(b);
      }
    }
  });

  test("restarts after 1, 2, 4, 8, 16, 32 and then 60 seconds", () => {
    expect([0, 1, 2, 3, 4, 5, 6, 7, 20].map(r.backoff)).toEqual([1, 2, 4, 8, 16, 32, 60, 60, 60].map((s) => s * 1000));
  });

  test("home ids are ours, never a path", () => {
    expect(r.validId("a1b2c3d4")).toBe(true);
    expect(r.validId("0e7c1d2a-0000-4000-8000-000000000001")).toBe(true);
    for (const bad of ["", "../x", "A1", "a/b", "a".repeat(65), "a b"]) expect(r.validId(bad)).toBe(false);
    expect(r.newId()).toMatch(/^[0-9a-f]{16}$/);
  });
});

describe("the homes on disk", () => {
  test("no homes, no runner; a terminal install's homes are left alone", () => {
    expect(r.appHomes(join(root, "none"), null)).toEqual([]);
    expect(r.appHomes(root, null)).toEqual([]);
    home("a1b2c3d4", '{"server":"https://agentes.tail1234.ts.net","token":"agm_x"}');
    home("0e7c1d2a-0000-4000-8000-000000000001", '{"server":"http://127.0.0.1:3000","managedBy":"host"}');
    home("deadbeef", null);
    expect(r.appHomes(root, null).map(([id]) => id)).toEqual(["a1b2c3d4"]);
    // A pairing in progress keeps its home while runners run; at start an attempt that never paired goes.
    expect(existsSync(join(root, "deadbeef"))).toBe(true);
    r.dropUnpaired(root);
    expect(existsSync(join(root, "deadbeef"))).toBe(false);
    expect(existsSync(join(root, "0e7c1d2a-0000-4000-8000-000000000001"))).toBe(true);
    // The server the app runs here at another address: still a terminal install's home.
    expect(r.appHomes(root, "http://127.0.0.1:4310")).toHaveLength(1);
    // The server the app runs here: its host homes are the app's.
    expect(r.appHomes(root, "http://127.0.0.1:3000").map(([id]) => id)).toEqual([
      "0e7c1d2a-0000-4000-8000-000000000001",
      "a1b2c3d4",
    ]);
  });

  test("the server here's homes stop once it no longer runs here", () => {
    const host = "0e7c1d2a-0000-4000-8000-000000000001";
    home("a1b2c3d4", '{"server":"https://agentes.tail1234.ts.net","token":"agm_x"}');
    home(host, '{"server":"http://127.0.0.1:4310","managedBy":"host","token":"agm_y"}');
    home("feedf00d", null);
    const running: Array<[string, string]> = ["a1b2c3d4", host, "feedf00d"].map((id) => [id, join(root, id)]);
    expect(r.noLongerOurs(running, r.appHomes(root, "http://127.0.0.1:4310"))).toEqual([]);
    // Stopped running here: its host home stops (and stays on disk); a pairing in progress goes on.
    expect(r.noLongerOurs(running, r.appHomes(root, null))).toEqual([host]);
  });

  test("erasing the server here takes only its own host homes", () => {
    const own = "0e7c1d2a-0000-4000-8000-000000000001";
    home("a1b2c3d4", '{"server":"http://127.0.0.1:4310","token":"agm_x"}');
    home(own, '{"server":"http://127.0.0.1:4310","managedBy":"host","token":"agm_y"}');
    home("0e7c1d2a-0000-4000-8000-000000000002", '{"server":"http://127.0.0.1:3000","managedBy":"host"}');
    expect(r.hostHomesIn(root, "http://127.0.0.1:4310")).toEqual([[own, join(root, own)]]);
    expect(r.hostHomesIn(root, "http://127.0.0.1:4311")).toEqual([]);
  });

  test("only the server here's host homes are the app's", () => {
    const host = { managedBy: "host", server: "http://127.0.0.1:4310" };
    expect(r.isHostHome(host, "http://127.0.0.1:4310")).toBe(true);
    expect(r.isHostHome(host, "http://127.0.0.1:3000")).toBe(false);
    expect(r.isHostHome(host, null)).toBe(false);
    expect(r.isHostHome({ server: "http://127.0.0.1:4310" }, "http://127.0.0.1:4310")).toBe(false);
  });

  test("the background service's LaunchAgent names the home and escapes what it carries", () => {
    const label = r.launchAgentLabel("a1b2c3d4");
    expect(label).toBe("app.dougbot.runner.desktop.a1b2c3d4");
    expect(r.launchAgentLabel("../x y")).toBe("app.dougbot.runner.desktop.xy");
    expect(r.launchAgentLabel("")).toBe("app.dougbot.runner.desktop.default");
    const plist = r.buildLaunchAgentPlist(
      label,
      "/Applications/DougBot.app/Contents/Resources/bin/agentes-runner",
      "/Users/ana/.agentes-runner/orgs/a1b2c3d4",
      "/usr/local/bin:/usr/bin:/bin&x",
    );
    expect(plist).toContain("<string>app.dougbot.runner.desktop.a1b2c3d4</string>");
    expect(plist).toContain("<string>/Applications/DougBot.app/Contents/Resources/bin/agentes-runner</string>");
    expect(plist).toContain("<string>start</string>");
    expect(plist).toContain("<key>DOUGBOT_RUNNER_HOME</key>");
    expect(plist).toContain("<string>/Users/ana/.agentes-runner/orgs/a1b2c3d4</string>");
    expect(plist).toContain("<key>AbandonProcessGroup</key>");
    expect(plist).toContain("/usr/bin:/bin&amp;x");
    expect(plist).toContain("/Users/ana/.agentes-runner/orgs/a1b2c3d4/runner.log");
  });
});

describe("LaunchAgents under the earlier prefix", () => {
  // A Mac's home folder in `root`, the app packaged with its runner.
  const mac = () => {
    const resources = join(root, "Resources");
    mkdirSync(join(resources, "bin"), { recursive: true });
    writeFileSync(join(resources, "bin", "agentes-runner"), "");
    configurePaths({ home: join(root, "home"), platform: "darwin", env: {}, resources });
    const agents = join(root, "home", "Library", "LaunchAgents");
    mkdirSync(agents, { recursive: true });
    return agents;
  };
  const legacy = (agents: string, id: string, homeDir: string) => {
    const label = `${r.LEGACY_DESKTOP_LAUNCHD_PREFIX}${id}`;
    const file = join(agents, `${label}.plist`);
    writeFileSync(file, r.buildLaunchAgentPlist(label, "/Applications/X.app/bin/agentes-runner", homeDir, "/usr/bin"));
    return file;
  };
  const paired = (dir: string) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "config.json"), '{"server":"https://app.dougbot.app","token":"agm_x"}');
  };

  test("the home a plist runs, from its environment or its --home", () => {
    const plist = r.buildLaunchAgentPlist("l", "/bin/x", "/Users/a&b/.dougbot-runner/orgs/a1b2c3d4", "/usr/bin");
    expect(r.launchAgentHome(plist)).toBe("/Users/a&b/.dougbot-runner/orgs/a1b2c3d4");
    expect(r.launchAgentHome("<string>--home</string>\n    <string>/h/orgs/a1b2c3d4</string>")).toBe(
      "/h/orgs/a1b2c3d4",
    );
    expect(r.launchAgentHome("<plist></plist>")).toBeNull();
  });

  test("one of the app's homes is the app's; the agentes.chat app's are never touched", () => {
    const agents = mac();
    const ours = join(root, "home", ".dougbot-runner", "orgs", "a1b2c3d4");
    paired(ours);
    const mine = legacy(agents, "a1b2c3d4", ours);
    // The agentes.chat app's: its home in the folder both apps shared, never planned as DougBot's.
    const theirs = legacy(agents, "0f0f0f0f", join(root, "home", ".agentes-runner", "orgs", "0f0f0f0f"));
    // Elsewhere altogether.
    const elsewhere = legacy(agents, "1a1a1a1a", "/Users/other/.agentes-runner/orgs/1a1a1a1a");
    expect(r.ownLegacyAgents(agents).map(([label]) => label)).toEqual([`${r.LEGACY_DESKTOP_LAUNCHD_PREFIX}a1b2c3d4`]);
    // Turning the background service on writes the home's agent under DougBot's prefix and takes the earlier one off.
    r.setBackgroundService(true);
    expect(existsSync(join(agents, `${r.DESKTOP_LAUNCHD_PREFIX}a1b2c3d4.plist`))).toBe(true);
    expect(existsSync(mine)).toBe(false);
    expect(existsSync(theirs)).toBe(true);
    expect(existsSync(elsewhere)).toBe(true);
  });

  test("a home in the shared folder is the app's once the move planned or made it", () => {
    const agents = mac();
    const sharedHome = join(root, "home", ".agentes-runner", "orgs", "b2c3d4e5");
    const movedHome = join(root, "home", ".agentes-runner", "orgs", "c3d4e5f6");
    legacy(agents, "b2c3d4e5", sharedHome);
    legacy(agents, "c3d4e5f6", movedHome);
    expect(r.ownLegacyAgents(agents)).toEqual([]);
    // runner-move.ts's plan names the first; the second already moved to the app's folder.
    const data = join(root, "home", "Library", "Application Support", "app.dougbot.desktop");
    mkdirSync(data, { recursive: true });
    writeFileSync(join(data, "runner-homes-moved.json"), JSON.stringify({ pending: ["b2c3d4e5"] }));
    mkdirSync(join(root, "home", ".dougbot-runner", "orgs", "c3d4e5f6"), { recursive: true });
    expect(r.ownLegacyAgents(agents).map(([label]) => label.slice(r.LEGACY_DESKTOP_LAUNCHD_PREFIX.length))).toEqual([
      "b2c3d4e5",
      "c3d4e5f6",
    ]);
  });

  test("turning the background service off takes the app's own off, under either prefix, and only them", async () => {
    const agents = mac();
    const ours = join(root, "home", ".dougbot-runner", "orgs", "a1b2c3d4");
    paired(ours);
    const mine = legacy(agents, "a1b2c3d4", ours);
    const theirs = legacy(agents, "0f0f0f0f", join(root, "home", ".agentes-runner", "orgs", "0f0f0f0f"));
    const current = join(agents, `${r.DESKTOP_LAUNCHD_PREFIX}a1b2c3d4.plist`);
    writeFileSync(current, r.buildLaunchAgentPlist("x", "/bin/x", ours, "/usr/bin"));
    r.setBackgroundService(false);
    for (let i = 0; i < 50 && (existsSync(mine) || existsSync(current)); i++) await Bun.sleep(20);
    expect(existsSync(mine)).toBe(false);
    expect(existsSync(current)).toBe(false);
    expect(existsSync(theirs)).toBe(true);
  });
});

describe("the line host --once prints", () => {
  test("the homes written and the organizations gone", () => {
    const line =
      '{"status":"on","homes":[{"orgId":"0e7c1d2a-0000-4000-8000-000000000001","orgName":"Acme","machineId":"m","home":"/h","new":true},{"orgId":"../x","new":true}],"gone":["0e7c1d2a-0000-4000-8000-000000000002","../x"]}';
    expect(parseHostSync(`noise\n${line}\n`)).toEqual({
      homes: [["0e7c1d2a-0000-4000-8000-000000000001", true]],
      gone: ["0e7c1d2a-0000-4000-8000-000000000002"],
    });
    expect(parseHostSync('{"status":"refused","homes":[],"gone":[]}')).toBeNull();
    expect(parseHostSync("not json")).toBeNull();
  });
});

describe("where a server may be", () => {
  test("the tailnet by its names", () => {
    const status = {
      MagicDNSSuffix: "tail1234.ts.net",
      Peer: {
        a: { HostName: "agentes-mini", DNSName: "agentes-mini.tail1234.ts.net.", Online: true },
        b: { HostName: "agentes-old", DNSName: "agentes-old.tail1234.ts.net.", Online: false },
        c: { HostName: "ana-phone", DNSName: "ana-phone.tail1234.ts.net.", Online: true },
        d: { HostName: "Agentes", DNSName: "evil name.tail1234.ts.net.", Online: true },
        e: { HostName: "dougbot-nuc", DNSName: "dougbot-nuc.tail1234.ts.net.", Online: true },
      },
    };
    expect(tailnetServers(status)).toEqual([
      "https://dougbot.tail1234.ts.net",
      "https://agentes.tail1234.ts.net",
      "https://agentes-mini.tail1234.ts.net",
      "https://dougbot-nuc.tail1234.ts.net",
    ]);
    expect(tailnetServers({ CurrentTailnet: { MagicDNSSuffix: "x.ts.net" } })).toEqual([
      "https://dougbot.x.ts.net",
      "https://agentes.x.ts.net",
    ]);
    expect(tailnetServers({})).toEqual([]);
  });

  test("this computer first, then the tailnet, once each", () => {
    configurePaths({ home: root, platform: "linux", env: {}, resources: null });
    mkdirSync(join(root, ".dougbot"), { recursive: true });
    writeFileSync(
      join(root, ".dougbot/server.json"),
      '{"url":"http://127.0.0.1:4311","publicUrl":"https://agentes.tail1234.ts.net"}',
    );
    // A terminal install from before, still in `~/.agentes`: after DougBot's own folder, the usual ports once each.
    mkdirSync(join(root, ".agentes"), { recursive: true });
    writeFileSync(join(root, ".agentes/server.json"), '{"url":"http://127.0.0.1:4516"}');
    expect(here(root)).not.toContain("http://127.0.0.1:4516");
    writeFileSync(
      join(root, ".agentes/.env"),
      "# DougBot on this computer, with its database built in (agentes-server). The guide:\n",
    );
    const found = find(root, { MagicDNSSuffix: "tail1234.ts.net" });
    expect(found.map((c) => [c.server, c.where])).toEqual([
      ["https://agentes.tail1234.ts.net", "here"],
      ["http://127.0.0.1:4311", "here"],
      ["http://127.0.0.1:4516", "here"],
      ["http://127.0.0.1:4310", "here"],
      ["http://127.0.0.1:3000", "here"],
      ["https://dougbot.tail1234.ts.net", "tailnet"],
    ]);
    rmSync(join(root, ".dougbot"), { recursive: true });
    rmSync(join(root, ".agentes"), { recursive: true });
    expect(find(root, null)).toHaveLength(LOCAL.length);
    expect(here(root)).toEqual(LOCAL);
  });

  test("a server on this computer, at its address for people", async () => {
    configurePaths({ home: root, platform: "linux", env: {}, resources: null });
    const org = join(root, ".agentes-runner/host/orgs/0192a6b0-0000-7000-8000-00000000000a");
    mkdirSync(org, { recursive: true });
    const instance = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => Response.json({ name: "dougbot", url: "https://agentes.tail1234.ts.net" }),
    });
    try {
      writeFileSync(
        join(org, "config.json"),
        JSON.stringify({ managedBy: "host", server: `http://127.0.0.1:${instance.port}` }),
      );
      expect(hostServers()).toEqual([`http://127.0.0.1:${instance.port}`]);
      expect(localPorts(root)).toContain(instance.port ?? 0);
      expect(await servedHere(root, "https://agentes.tail1234.ts.net")).toBe(true);
      // Another server, elsewhere.
      expect(await servedHere(root, "https://agentes-mini.tail1234.ts.net")).toBe(false);
    } finally {
      instance.stop(true);
    }
  });
});

describe("Tailscale", () => {
  test("this device on the tailnet", () => {
    const on = { BackendState: "Running", Self: { DNSName: "Ana-Mac.tail1234.ts.net." } };
    expect(t.tailnetOf(on, true, true)).toEqual({ state: "on", device: "ana-mac.tail1234.ts.net" });
    const off = { BackendState: "Stopped", Self: { DNSName: "ana-mac.tail1234.ts.net." } };
    expect(t.tailnetOf(off, true, true)).toEqual({ state: "off", app: true });
    expect(t.tailnetOf(null, true, true)).toEqual({ state: "off", app: true });
    // Only the command-line tool (Homebrew's on a Mac): no app to open.
    expect(t.tailnetOf(off, true, false)).toEqual({ state: "off", app: false });
    expect(t.tailnetOf(null, false, false)).toEqual({ state: "missing" });
    const odd = { BackendState: "Running", Self: { DNSName: "evil name/../x." } };
    expect(t.tailnetOf(odd, true, true)).toEqual({ state: "off", app: true });
  });

  test("the tool is told to be the command-line one on a Mac", () => {
    expect(t.cliEnv(true, false)).toEqual([
      ["TAILSCALE_BE_CLI", "1"],
      ["TERM", "dumb"],
    ]);
    // A `TERM` already there is passed on untouched.
    expect(t.cliEnv(true, true)).toEqual([["TAILSCALE_BE_CLI", "1"]]);
    // Elsewhere the tool needs nothing told.
    expect(t.cliEnv(false, false)).toEqual([]);
    expect(t.cliEnv(false, true)).toEqual([]);
  });

  test("the tool where it installs itself, then on the PATH: another drive or folder on Windows still finds it", () => {
    // Program Files on another drive, and Tailscale's own folder on Path (quoted, with a trailing slash).
    const win = t.cliPlaces(true, false, {
      ProgramFiles: "D:\\Program Files",
      Path: 'C:\\Windows\\system32;"E:\\Apps\\Tailscale\\";relative\\dir;',
    });
    expect(win.slice(0, 2)).toEqual([
      "D:\\Program Files\\Tailscale\\tailscale.exe",
      "C:\\Program Files\\Tailscale\\tailscale.exe",
    ]);
    expect(win).toContain("E:\\Apps\\Tailscale\\tailscale.exe");
    expect(win).toContain("C:\\Windows\\system32\\tailscale.exe");
    // A relative folder never: it would find a tool by the app's working folder.
    expect(win.some((p) => p.startsWith("relative"))).toBe(false);
    // Elsewhere the fixed places first, then PATH's absolute folders, each once.
    const linux = t.cliPlaces(false, false, { PATH: "/usr/bin:/snap/bin:./bin" });
    expect(linux).toEqual([
      "/usr/bin/tailscale",
      "/usr/local/bin/tailscale",
      "/usr/sbin/tailscale",
      "/snap/bin/tailscale",
    ]);
    expect(t.cliPlaces(false, true, {})[0]).toBe("/Applications/Tailscale.app/Contents/MacOS/Tailscale");
  });

  test("HTTPS on 443 unless something else is there", () => {
    const target = "http://127.0.0.1:4310";
    const device = "ana-mac.tail1234.ts.net";
    expect(t.httpsPort(null, device, target)).toBe(443);
    expect(t.httpsPort({ Web: { [`${device}:443`]: { Handlers: { "/": { Proxy: target } } } } }, device, target)).toBe(
      443,
    );
    expect(
      t.httpsPort(
        { Web: { [`${device}:443`]: { Handlers: { "/": { Proxy: "http://127.0.0.1:8080" } } } } },
        device,
        target,
      ),
    ).toBe(8443);
  });

  test("why serve failed, as the windows read it", () => {
    expect(
      t.serveError(
        "Serve is not enabled on your tailnet.\nTo enable, visit:\n\n         https://login.tailscale.com/f/serve?node=abc\n",
      ),
    ).toEqual({ reason: "https", url: "https://login.tailscale.com/f/serve?node=abc" });
    expect(t.serveError("HTTPS is not enabled for this tailnet")).toEqual({ reason: "https", url: null });
    expect(t.serveError("Access denied: serve config denied")).toEqual({ reason: "operator" });
    expect(t.serveError("something else")).toEqual({ reason: "serve" });
    expect(t.adminUrl("visit https://login.tailscale.com/f/serve?node=abc.")).toBe(
      "https://login.tailscale.com/f/serve?node=abc",
    );
  });
});
