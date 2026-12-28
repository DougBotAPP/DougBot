import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cookiesOf, forgetAccount, holdsSignIn, keepAccount, lendAccount } from "./account";
import { renderDougBotCameraPpm } from "./avatar";
import { launchMeetingBrowser } from "./chrome";
import { createGoogleMeetDriver, MEET_TIMINGS } from "./drivers/google-meet";
import { meetPage } from "./fixtures/meet-page";
import { startSignIn } from "./sign-in";

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "dougbot-account-test-"));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const chromeTime = (ms: number) => (ms + 11_644_473_600_000) * 1000;

function cookieFile(name: string, rows: Array<[host: string, cookie: string, expires: number]>) {
  const file = join(dir, name);
  const db = new Database(file);
  db.run("CREATE TABLE cookies (host_key TEXT, name TEXT, expires_utc INTEGER)");
  for (const row of rows) db.run("INSERT INTO cookies VALUES (?, ?, ?)", row);
  db.close();
  return file;
}

describe("the bot's Google account", () => {
  const later = chromeTime(Date.now() + 86_400_000);

  test("only a Google sign-in that still holds counts", () => {
    expect(holdsSignIn(cookieFile("good", [[".google.com", "SID", later]]))).toBe(true);
    expect(holdsSignIn(cookieFile("old", [[".google.com", "SID", chromeTime(Date.now() - 1000)]]))).toBe(false);
    expect(holdsSignIn(cookieFile("other", [[".google.com", "NID", later]]))).toBe(false);
    expect(holdsSignIn(cookieFile("fake", [[".example.com", "SID", later]]))).toBe(false);
    writeFileSync(join(dir, "broken"), "not a database");
    expect(holdsSignIn(join(dir, "broken"))).toBe(false);
    expect(holdsSignIn(join(dir, "missing"))).toBe(false);
  });

  test("a profile that ended signed out never replaces a good sign-in", () => {
    const account = cookieFile("kept", [[".google.com", "SID", later]]);
    const before = readFileSync(account);
    const profile = join(dir, "profile");
    expect(lendAccount(profile, account)).toBe(true);
    expect(statSync(cookiesOf(profile)).mode & 0o777).toBe(0o600);
    const db = new Database(cookiesOf(profile));
    db.run("DELETE FROM cookies");
    db.close();
    expect(keepAccount(profile, account)).toBe(false);
    expect(readFileSync(account).equals(before)).toBe(true);
    forgetAccount(account);
    expect(lendAccount(join(dir, "guest"), account)).toBe(false);
  });

  test("holdsSignIn reads directly in readonly mode without creating temp copies and avatar PPM matches expected palette", () => {
    const good = cookieFile("direct", [[".google.com", "SID", later]]);
    const beforeTmp = new Set(readdirSync(tmpdir()).filter((n) => n.startsWith("dougbot-account-")));
    expect(holdsSignIn(good)).toBe(true);
    const afterTmp = readdirSync(tmpdir()).filter((n) => n.startsWith("dougbot-account-") && !beforeTmp.has(n));
    expect(afterTmp).toEqual([]);

    const ppm = renderDougBotCameraPpm();
    const header = Buffer.from("P6\n640 360\n255\n", "ascii");
    expect(ppm.length).toBe(header.length + 640 * 360 * 3);
    expect(Buffer.from(ppm.subarray(0, header.length)).equals(header)).toBe(true);
    const px = (x: number, y: number) => {
      const i = header.length + (y * 640 + x) * 3;
      return [ppm[i], ppm[i + 1], ppm[i + 2]];
    };
    // Far corner is flat #0a0a0a, eye center is #ffffff, recording dot is #9cfa05.
    expect(px(0, 0)).toEqual([10, 10, 10]);
    expect(px(302, 192)).toEqual([255, 255, 255]);
    expect(px(272, 284)).toEqual([156, 250, 5]);
    // Outer green squircle edge above the dark silhouette is #9cfa05.
    expect(px(260, 180)).toEqual([156, 250, 5]);
  });
});

const tools = ["google-chrome", "Xvfb", "xdotool", "ffmpeg", "openssl"].every((name) => Bun.which(name));

// A page standing for Google's, at Google's address: what is kept is a cookie of that address, as Chrome keeps it.
describe.skipIf(!tools)("signing in by hand", () => {
  test("the account signed in on the page opens the next meetings, and what they renew is kept", async () => {
    const slot = process.pid % 5000;
    const key = join(dir, "key.pem");
    const cert = join(dir, "cert.pem");
    Bun.spawnSync(
      [
        "openssl",
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-days",
        "1",
        "-subj",
        "/CN=accounts.google.com",
      ].concat(["-keyout", key, "-out", cert]),
      { stdout: "ignore", stderr: "ignore" },
    );
    const typed: string[] = [];
    const google = Bun.serve({
      port: 0,
      tls: { key: Bun.file(key), cert: Bun.file(cert) },
      async fetch(req) {
        const { pathname } = new URL(req.url);
        // Chrome asks this address things of its own too.
        if (pathname !== "/" && pathname !== "/enter") return new Response(null, { status: 404 });
        if (pathname === "/enter") {
          typed.push(new URLSearchParams(await req.text()).get("who") ?? "");
          return new Response("<body>Welcome", {
            headers: {
              "content-type": "text/html",
              "set-cookie": "SID=first; Domain=.google.com; Path=/; Max-Age=86400; Secure",
            },
          });
        }
        return new Response(
          `<body style="margin:0"><form method="post" action="/enter"><input name="who" style="width:100vw;height:90vh"></form>`,
          { headers: { "content-type": "text/html" } },
        );
      },
    });
    const accountFile = join(dir, "account", "google");
    const signIn = await startSignIn({
      port: 0,
      hostname: "127.0.0.1",
      accountFile,
      url: "https://accounts.google.com/",
      displayNum: 5200 + slot,
      writtenMs: 3000,
      flags: [`--host-resolver-rules=MAP accounts.google.com 127.0.0.1:${google.port}`, "--ignore-certificate-errors"],
    });
    const call = (path: string, body: unknown = {}, given = signIn.key) =>
      fetch(`http://127.0.0.1:${signIn.port}${path}`, {
        method: "POST",
        headers: { "x-key": given },
        body: JSON.stringify(body),
      });
    try {
      for (const path of ["/screen", "/do", "/done"]) expect((await call(path, {}, "wrong")).status).toBe(403);
      const image = await call("/screen");
      expect(image.headers.get("content-type")).toBe("image/jpeg");
      expect((await image.bytes()).length).toBeGreaterThan(1000);

      // Nobody signed in yet: nothing is kept, and the browser stays.
      await Bun.sleep(1500);
      expect(await (await call("/done")).json()).toEqual({ ok: false });
      expect(existsSync(accountFile)).toBe(false);

      const until = Date.now() + 15_000;
      while (typed.length === 0 && Date.now() < until) {
        await Bun.sleep(1500);
        await call("/do", { x: 0.5, y: 0.5 });
        await call("/do", { text: "Bot+notes@example.com" });
        await call("/do", { key: "Enter" });
        await Bun.sleep(500);
      }
      expect(typed[0]).toEndWith("Bot+notes@example.com");
      let kept = false;
      for (const until = Date.now() + 40_000; !kept && Date.now() < until; )
        kept = ((await (await call("/done")).json()) as { ok: boolean }).ok;
      expect(kept).toBe(true);
      expect(await signIn.finished).toBe(true);
      expect(statSync(accountFile).mode & 0o777).toBe(0o600);
    } finally {
      await signIn.stop();
      google.stop(true);
    }

    const meet = () =>
      launchMeetingBrowser({
        proxyUrl: "http://127.0.0.1:1",
        proxyUser: "u",
        proxyPass: "p",
        displayNum: 10_300 + slot,
        debugPort: 31_000 + slot,
        accountFile,
        fixturePages: (url) => (url.startsWith("https://meet.google.com/") ? meetPage({ account: "joins" }) : null),
      });
    const driver = createGoogleMeetDriver({ ...MEET_TIMINGS, pollMs: 20, settleMs: 80 });
    for (const [found, renewed] of [
      ["first", "second"],
      ["second", "third"],
    ]) {
      const browser = await meet();
      expect(browser.signedIn).toBe(true);
      const joined = await driver.joinAndWaitLobby(
        browser,
        {
          meetingUrl: "https://meet.google.com/abc-defg-hij",
          displayName: "DougBot Notes",
          transparencyNotice: "n",
          sessionCode: "a1b2c3",
          lobbyTimeoutSec: 10,
          useLogoCamera: true,
        },
        () => {},
        () => false,
      );
      expect(joined).toEqual({ ok: true });
      expect(await browser.eval("document.cookie")).toContain(`SID=${found}`);
      await browser.eval(`document.cookie = "SID=${renewed}; domain=.google.com; path=/; max-age=86400; secure"`);
      await browser.close();
    }
  }, 90_000);
});
