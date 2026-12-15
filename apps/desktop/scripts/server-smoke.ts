/**
 * Runs the server here the way the desktop app does (`electron/main/local-server.ts`), before the build ships:
 * the runner binary acting as Bun (`BUN_BE_BUN=1`) on the bundled `server/native.js`, with an unreachable
 * address relay. It must answer `/api/health`, let the owner sign in locally without exposing public signup, then
 * stop by itself, with exit 0, once its stdin closes (`--until-stdin-ends`, how the app stops it on Windows).
 *
 *   bun apps/desktop/scripts/server-smoke.ts <runner binary> <native folder>
 *
 * Run by the Desktop workflow on macOS, Windows and Linux. A missing or degraded memory probe fails the build.
 */
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const [runnerArg, nativeArg] = process.argv.slice(2);
if (!runnerArg || !nativeArg) {
  console.error("usage: bun apps/desktop/scripts/server-smoke.ts <runner binary> <native folder>");
  process.exit(2);
}
// The server starts in its own data folder (`cwd` below): paths given relative to where this script runs would point
// nowhere from there, so both are made absolute first.
const runner = resolve(runnerArg);
const native = resolve(nativeArg);

/** The variables `Launch::command` keeps (the Unix ones and `WINDOWS_ENV`). */
const KEPT = [
  "PATH",
  "USER",
  "LOGNAME",
  "LANG",
  "LC_ALL",
  "TMPDIR",
  "TZ",
  "SystemRoot",
  "SystemDrive",
  "windir",
  "ComSpec",
  "PATHEXT",
  "USERNAME",
  "HOMEDRIVE",
  "HOMEPATH",
  "APPDATA",
  "LOCALAPPDATA",
  "ProgramData",
  "TEMP",
  "TMP",
];
// Empty HOME / BUN_INSTALL + `--install=disable` ensure Bun never masks missing `server/node_modules` via global cache or npm.
const serverHome = mkdtempSync(join(tmpdir(), "agentes-smoke-home-"));
const ownerKey = randomBytes(32).toString("base64url");
const env: Record<string, string> = {
  BUN_BE_BUN: "1",
  WALLET_RELAY_URL: "off",
  TELEMETRY: "off",
  PUSH_SENDER: "off",
  DOUG_TEAM_TEXTS: "off",
  PUBLIC_TUNNEL: "on",
  TUNNEL_RELAY_URL: "https://127.0.0.1:1",
  PUBLIC_URL: "https://previous.teams.example",
  OWNER_KEY_SHA256: createHash("sha256").update(ownerKey).digest("hex"),
  HOME: serverHome,
  USERPROFILE: serverHome,
  BUN_INSTALL: join(serverHome, ".bun"),
  BUN_INSTALL_CACHE_DIR: join(serverHome, ".bun-cache"),
};
for (const key of KEPT) {
  const value = process.env[key];
  if (value !== undefined) env[key] = value;
}

const ANSWER_MS = 180_000;
const STOP_MS = 40_000;
const data = mkdtempSync(join(tmpdir(), "agentes-smoke-"));
const server = Bun.spawn(
  [runner, "--install=disable", join(native, "server", "native.js"), "--until-stdin-ends", "--data", data],
  {
    cwd: data,
    env,
    stdin: "pipe",
    stdout: "inherit",
    stderr: "inherit",
  },
);

const fail = (message: string): never => {
  console.error(`server smoke: ${message}`);
  const log = join(data, "logs", "server.log");
  if (existsSync(log)) console.error(readFileSync(log, "utf8").split("\n").slice(-40).join("\n"));
  server.kill();
  rmSync(serverHome, { recursive: true, force: true });
  rmSync(data, { recursive: true, force: true });
  process.exit(1);
};

const started = Date.now();
let url: string | null = null;
while (!url) {
  if (server.exitCode !== null) fail(`it stopped before it answered (exit ${server.exitCode})`);
  if (Date.now() - started > ANSWER_MS) fail("it didn't answer within 3 minutes");
  try {
    const ready = JSON.parse(readFileSync(join(data, "server.json"), "utf8")) as { pid?: number; url?: string };
    if (ready.pid === server.pid && ready.url) {
      const health = await fetch(`${ready.url}/api/health`);
      if (health.ok) {
        const { secondBrain } = (await health.json()) as { secondBrain?: string };
        if (secondBrain !== "qmd") fail(`memory probe: expected qmd, got ${secondBrain ?? "missing"}`);
        url = ready.url;
      }
    }
  } catch {
    // not written yet, or not listening yet
  }
  if (!url) await Bun.sleep(500);
}
console.log(`server smoke: QMD verified, answered at ${url} in ${Math.round((Date.now() - started) / 1000)} s`);

async function checkFallback(origin: string) {
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(origin)) fail("the fallback must stay on loopback");
  const instance = (await (await fetch(`${origin}/api/instance`)).json()) as {
    url: string;
    publicTunnel?: { status: string };
  };
  if (instance.url !== origin || instance.publicTunnel?.status !== "unavailable") fail("wrong fallback address");
  const auth = (await (await fetch(`${origin}/api/app/auth-config`)).json()) as {
    googleRelay: boolean;
    localOnly?: boolean;
    signupOpen: boolean;
    firstRun: boolean;
  };
  if (auth.googleRelay !== false || auth.signupOpen !== false || auth.firstRun !== false) fail("unsafe fallback login");
  if (!auth.localOnly) fail("fallback would offer an unreachable invitation");
  const email = "owner@example.test";
  const opened = await fetch(`${origin}/api/auth/owner-key`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ key: ownerKey, name: "Owner", email }),
    redirect: "error",
  });
  if (!opened.ok) fail(`owner key: ${opened.status}`);
  const { token, userId } = (await opened.json()) as { token: string; userId: string };
  const handover = () =>
    fetch(`${origin}/api/auth/sign-in/one-time-token`, {
      method: "POST",
      headers: { "content-type": "application/json", origin },
      body: JSON.stringify({ token }),
      redirect: "error",
    });
  const response = await handover();
  const cookie = response.headers
    .getSetCookie()
    .map((entry) => entry.split(";")[0])
    .join("; ");
  if (!response.ok || !cookie || cookie.includes("__Host-")) fail("local session missing or still HTTPS-only");
  const me = await fetch(`${origin}/api/app/me`, { headers: { cookie }, redirect: "error" });
  const { user, organizations } = (await me.json()) as {
    user?: { email: string; id: string };
    organizations?: Array<{ id: string }>;
  };
  if (!me.ok || !userId || user?.id !== userId || user.email !== email) fail("wrong owner after fallback");
  const waBin = join(dirname(runner), process.platform === "win32" ? "dougbot-whatsapp.exe" : "dougbot-whatsapp");
  if (existsSync(waBin)) {
    const created = await fetch(`${origin}/api/app/organizations`, {
      method: "POST",
      headers: { cookie, origin, "content-type": "application/json" },
      body: JSON.stringify({ name: "Smoke" }),
      redirect: "error",
    });
    const orgBody = (await created.json()) as { organization?: { id: string }; id?: string };
    const orgId = organizations?.[0]?.id ?? orgBody.organization?.id ?? orgBody.id;
    if (!orgId) fail(`bundled dougbot-whatsapp check: could not create organization (${created.status})`);
    const wa = await fetch(`${origin}/api/app/organizations/${orgId}/whatsapp`, {
      headers: { cookie },
      redirect: "error",
    });
    const overview = (await wa.json()) as { qr?: boolean };
    if (!wa.ok || overview.qr !== true) {
      fail(`bundled dougbot-whatsapp did not enable QR code (status ${wa.status}, qr=${String(overview.qr)})`);
    }
    console.log("server smoke: bundled dougbot-whatsapp local gateway verified (qr=true)");
  }
  if ((await handover()).ok) fail("a one-time handover worked twice");
  const pairing = await fetch(`${origin}/api/app/phone-sign-in`, {
    method: "POST",
    headers: { cookie, origin, "content-type": "application/json" },
    body: "{}",
    redirect: "error",
  });
  const answer = (await pairing.json()) as { error?: { code: string }; token?: string };
  if (pairing.status !== 409 || answer.error?.code !== "phone.local_only" || answer.token) fail("unsafe local pairing");
  console.log("server smoke: local fallback, owner sign-in, single use and pairing guard verified");
}
await checkFallback(url).catch(() => fail("could not check the owner's local session"));

server.stdin.end();
const deadline = setTimeout(() => fail(`it didn't stop within ${STOP_MS / 1000} s of its stdin closing`), STOP_MS);
const code = await server.exited;
clearTimeout(deadline);
if (code !== 0) fail(`it stopped with exit ${code}`);
if (existsSync(join(data, "server.json"))) fail("it left server.json behind");
console.log("server smoke: stopped when its stdin closed");
rmSync(serverHome, { recursive: true, force: true });
rmSync(data, { recursive: true, force: true });
