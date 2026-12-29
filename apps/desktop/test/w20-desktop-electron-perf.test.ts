import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliDecompressSync } from "node:zlib";
import type { ControlBrowser, ControlJob, ControlStatus } from "@dougbot/adapters/runner-control";
import { provideApi } from "../electron/main/api";
import { setCookieJar } from "../electron/main/cookies";
import { downloadToastScript, keepDownload, revealDownload } from "../electron/main/downloads";
import { openPath, openUrl } from "../electron/main/external";
import { appRequest, runtimeRequest } from "../electron/main/home-widgets/remote";
import { offerMove, resetMoveOffer } from "../electron/main/move-to-applications";
import { configurePaths } from "../electron/main/paths";
import { appVersion, setAppVersion } from "../electron/main/version";
import {
  APP_BUSY_MS,
  appUsesOf,
  browserBadgeOf,
  browserRowState,
  browsersOf,
  helpRequestKeys,
  newHelpRequests,
} from "../src/control/browser";
import {
  BROWSER_BUSY_MS,
  finishedOf,
  type NotchHome,
  type NotchState,
  type NotchWork,
  notchStateOf,
  oldestStart,
  USING_MS,
} from "../src/control/notch";
import type { ScreenHitRect } from "../src/host/types";
import { inView, type Point, placePanel, type Size } from "../src/pointer/selection";

const DESKTOP_ROOT = join(import.meta.dir, "..");
const readDesktop = (rel: string) => readFileSync(join(DESKTOP_ROOT, rel), "utf8");

function makeStatus(over: Partial<ControlStatus> = {}): ControlStatus {
  return {
    paired: true,
    connection: "online",
    version: "0.8.0",
    protocol: 20,
    paused: { paused: false },
    executors: {},
    agents: [
      { id: "a1", handle: "dev", name: "Dev" },
      { id: "a2", handle: "ops", name: "Ops" },
      { id: "a1", handle: "dev-dup", name: "Duplicate" },
    ],
    org: { id: "o1", name: "Acme" },
    ...over,
  };
}

function refBrowserBadgeOf(
  statuses: readonly (ControlStatus | null | undefined)[],
  now: number,
): "needs" | "browsing" | null {
  const all = statuses.flatMap(browsersOf);
  if (all.some((b) => b.handoff?.status === "pending")) return "needs";
  return all.length > 0 || statuses.some((s) => appUsesOf(s, now).length > 0) ? "browsing" : null;
}

function refNotchStateOf(homes: readonly NotchHome[], now: number): NotchState {
  const work: NotchWork[] = [];
  const help: NotchState["help"] = [];
  const usingNowRef = (j: ControlJob) => {
    if (!j.using || !j.usingAt) return null;
    const at = Date.parse(j.usingAt);
    return Number.isFinite(at) && now - at < USING_MS ? j.using : null;
  };
  const busyRef = (b: ControlBrowser) => {
    if (b.handoff || b.mode === "control" || !b.actedAt) return true;
    const at = Date.parse(b.actedAt);
    return !Number.isFinite(at) || now - at < BROWSER_BUSY_MS;
  };
  for (const h of homes) {
    const macDesktop = h.status?.macDesktop;
    if (macDesktop?.active) {
      work.push({
        key: `${h.homeId}:macDesktop:${macDesktop.agentId}`,
        homeId: h.homeId,
        agent: { id: macDesktop.agentId, name: macDesktop.agentName },
        summary: "",
        startedAt: macDesktop.startedAt,
        macDesktop: true,
        use: "computer",
      });
    }
    const browsers = browsersOf(h.status).filter(busyRef);
    const inBrowser = new Set(browsers.map((b) => b.agentId));
    for (const b of browsers) {
      const state = browserRowState(b);
      const key = `${h.homeId}:browser:${b.agentId}`;
      if (state.kind === "needs") {
        help.push({
          key: `${key}:${state.request ?? ""}`,
          homeId: h.homeId,
          agentId: b.agentId,
          ...(state.request ? { request: state.request } : {}),
          ...(state.link ? { link: state.link } : {}),
          ...(b.host ? { host: b.host } : {}),
        });
      } else {
        const agent = h.status?.agents.find((a) => a.id === b.agentId);
        work.push({
          key,
          homeId: h.homeId,
          agent: { id: b.agentId, name: agent?.name ?? "" },
          summary: "",
          ...(b.host ? { where: b.host } : {}),
          browser: true,
          use: "browser",
        });
      }
    }
    for (const j of h.jobs) {
      if (j.kind === "brain" && j.agent && inBrowser.has(j.agent.id)) continue;
      const use = usingNowRef(j);
      work.push({
        key: `${h.homeId}:${j.id}`,
        homeId: h.homeId,
        ...(j.agent ? { agent: j.agent } : {}),
        summary: j.summary,
        ...(j.said ? { said: j.said } : {}),
        ...(j.where ? { where: j.where } : {}),
        ...(j.command ? { command: j.command } : {}),
        startedAt: j.startedAt,
        ...(use ? { use } : {}),
      });
    }
  }
  const paused = homes.some((h) => h.status?.paused.paused);
  const kind = help.length > 0 ? "needs" : work.length === 0 ? "idle" : paused ? "paused" : "working";
  return { kind, work, help };
}

function refPlacePanel(targets: ScreenHitRect[], panel: Size, viewport: Size): Point {
  const EDGE = 12;
  const GAP = 12;
  const fit = (value: number, room: number) => Math.round(Math.max(EDGE, Math.min(value, room - EDGE)));
  const clamp = (point: Point): Point => ({
    x: fit(point.x, viewport.width - panel.width),
    y: fit(point.y, viewport.height - panel.height),
  });
  const anchor = targets.at(-1);
  if (!anchor) return clamp({ x: (viewport.width - panel.width) / 2, y: viewport.height * 0.22 });
  const centerX = anchor.x + (anchor.width - panel.width) / 2;
  const centerY = anchor.y + (anchor.height - panel.height) / 2;
  const choices: Point[] = [
    { x: centerX, y: anchor.y + anchor.height + GAP },
    { x: centerX, y: anchor.y - panel.height - GAP },
    { x: anchor.x + anchor.width + GAP, y: centerY },
    { x: anchor.x - panel.width - GAP, y: centerY },
  ];
  const overlap = (point: Point) =>
    targets.reduce((area, rect) => {
      const width = Math.min(point.x + panel.width, rect.x + rect.width + GAP) - Math.max(point.x, rect.x - GAP);
      const height = Math.min(point.y + panel.height, rect.y + rect.height + GAP) - Math.max(point.y, rect.y - GAP);
      return area + Math.max(0, width) * Math.max(0, height);
    }, 0);
  return choices.map(clamp).reduce((best, point) => (overlap(point) < overlap(best) ? point : best));
}

describe("control hot-path parity: browserBadgeOf & notchStateOf", () => {
  const now = Date.parse("2026-12-27T12:00:00Z");
  const ago = (ms: number) => new Date(now - ms).toISOString();

  test("browserBadgeOf matches reference across empty, open, handoff, app-use and priority cases", () => {
    const cases: readonly (ControlStatus | null | undefined)[][] = [
      [],
      [null, undefined],
      [makeStatus({ browsers: [], apps: [] })],
      [makeStatus({ browsers: [{ agentId: "a1", open: false }] })],
      [makeStatus({ browsers: [{ agentId: "a1", open: false, handoff: { status: "active", controller: "Ana" } }] })],
      [makeStatus({ browsers: [{ agentId: "a1", open: false, handoff: { status: "pending", request: "2FA" } }] })],
      [
        makeStatus({ apps: [{ agentId: "a1", app: "Mail", actedAt: ago(1_000) }] }),
        makeStatus({ browsers: [{ agentId: "a2", open: true, handoff: { status: "pending", request: "Login" } }] }),
      ],
      [
        makeStatus({ browsers: [{ agentId: "a1", open: true }] }),
        makeStatus({ apps: [{ agentId: "a2", app: "Mail", actedAt: ago(1_000) }] }),
      ],
      [makeStatus({ apps: [{ agentId: "a1", app: "Mail", actedAt: ago(APP_BUSY_MS - 1) }] })],
      [makeStatus({ apps: [{ agentId: "a1", app: "Mail", actedAt: ago(APP_BUSY_MS) }] })],
      [makeStatus({ apps: [{ agentId: "a1", app: "Mail", actedAt: "not-a-date" }] })],
    ];

    for (const statuses of cases) {
      expect(browserBadgeOf(statuses, now)).toBe(refBrowserBadgeOf(statuses, now));
    }

    const pending = makeStatus({
      org: { id: "o9", name: "Nine" },
      browsers: [
        { agentId: "a1", open: false },
        { agentId: "a2", open: false, handoff: { status: "pending", request: "OTP" } },
      ],
    });
    const keys = helpRequestKeys([null, pending]);
    expect([...keys]).toEqual(["o9:a2:OTP"]);
    expect(newHelpRequests(new Set(), [null, pending]).map((r) => r.key)).toEqual(["o9:a2:OTP"]);
    expect(newHelpRequests(keys, [null, pending])).toEqual([]);
  });

  test("notchStateOf, finishedOf, and oldestStart match reference across multi-home matrices", () => {
    const homesList: NotchHome[][] = [
      [],
      [{ homeId: "h0", status: null, jobs: [] }],
      [
        {
          homeId: "h1",
          status: makeStatus({
            paused: { paused: true, until: null },
            macDesktop: { active: true, agentId: "a1", agentName: "Dev", startedAt: ago(30_000) },
            browsers: [
              { agentId: "a1", open: true, host: "one.example", actedAt: ago(10_000) },
              { agentId: "a2", open: true, host: "two.example", actedAt: ago(BROWSER_BUSY_MS) },
              { agentId: "a2", open: true, mode: "control", host: "ctrl.example", actedAt: ago(BROWSER_BUSY_MS * 2) },
              { agentId: "a3", open: false },
            ],
          }),
          jobs: [
            {
              id: "j1",
              kind: "brain",
              agent: { id: "a1", name: "Dev" },
              summary: "suppressed by browser",
              startedAt: ago(20_000),
              using: "browser",
              usingAt: ago(5_000),
            },
            {
              id: "j2",
              kind: "exec",
              agent: { id: "a1", name: "Dev" },
              summary: "exec stays visible",
              where: "repo",
              command: "bun test",
              startedAt: ago(45_000),
              using: "computer",
              usingAt: ago(USING_MS - 1),
            },
            {
              id: "j3",
              kind: "brain",
              agent: { id: "a4", name: "QA" },
              summary: "expired using",
              startedAt: ago(12_000),
              using: "computer",
              usingAt: ago(USING_MS),
            },
            {
              id: "j4",
              kind: "brain",
              agent: { id: "a5", name: "InvalidDate" },
              summary: "bad date",
              startedAt: "invalid-date",
              using: "browser",
              usingAt: "invalid-date",
            },
          ],
        },
        {
          homeId: "h2",
          status: makeStatus({
            browsers: [
              {
                agentId: "a1",
                open: false,
                host: "bank.example",
                link: "/org/o1/c/c1",
                handoff: { status: "pending", request: "Code", link: "/org/o1/c/c1?m=1" },
              },
              { agentId: "a9", open: true, host: "unknown-agent.example", actedAt: "invalid-date" },
            ],
          }),
          jobs: [],
        },
      ],
      [
        {
          homeId: "h-large",
          status: makeStatus({
            agents: Array.from({ length: 20 }, (_, i) => ({ id: `ag-${i}`, handle: `bot${i}`, name: `Bot ${i}` })),
            browsers: [
              { agentId: "ag-0", open: true, host: "zero.example", actedAt: ago(1_000) },
              { agentId: "ag-19", open: true, host: "last.example", actedAt: ago(1_000) },
            ],
          }),
          jobs: [
            {
              id: "j-suppressed",
              kind: "brain",
              agent: { id: "ag-19", name: "Bot 19" },
              summary: "suppressed",
              startedAt: ago(2_000),
            },
          ],
        },
      ],
    ];

    for (const homes of homesList) {
      expect(notchStateOf(homes, now)).toEqual(refNotchStateOf(homes, now));
      // Second call exercises the ISO timestamp cache and returns identical state.
      expect(notchStateOf(homes, now)).toEqual(refNotchStateOf(homes, now));
    }

    const populated = homesList[2];
    expect(populated).toBeDefined();
    const work = notchStateOf(populated ?? [], now).work;
    const j2Work = work.find((w) => w.key === "h1:j2");
    expect(j2Work).toBeDefined();
    expect(oldestStart(work)).toBe(Date.parse(ago(45_000)));
    expect(finishedOf(work, [], now)).toEqual({
      work: j2Work as NotchWork,
      ms: 45_000,
    });
  });
});

describe("pointer placePanel & inView exact coordinate parity", () => {
  test("matches reference implementation across empty, single, multi-pin, edge, and tie-break layouts", () => {
    const viewports: Size[] = [
      { width: 1280, height: 800 },
      { width: 640, height: 480 },
      { width: 320, height: 240 },
    ];
    const panels: Size[] = [
      { width: 464, height: 144 },
      { width: 280, height: 120 },
    ];
    const targetSets: ScreenHitRect[][] = [
      [],
      [{ x: 200, y: 200, width: 120, height: 60 }],
      [{ x: 200, y: 650, width: 200, height: 110 }],
      [
        { x: 200, y: 445, width: 200, height: 110 },
        { x: 200, y: 600, width: 200, height: 110 },
      ],
      [
        { x: 0, y: 0, width: 600, height: 350 },
        { x: 620, y: 0, width: 660, height: 350 },
        { x: 0, y: 370, width: 600, height: 430 },
        { x: 620, y: 370, width: 660, height: 430 },
        { x: 400, y: 300, width: 300, height: 160 },
      ],
      [
        { x: -50, y: -30, width: 180, height: 90 },
        { x: 1150, y: 720, width: 160, height: 100 },
      ],
    ];

    for (const viewport of viewports) {
      for (const panel of panels) {
        for (const targets of targetSets) {
          expect(placePanel(targets, panel, viewport)).toEqual(refPlacePanel(targets, panel, viewport));
        }
        expect(inView({ x: -100, y: 9999 }, panel, viewport)).toEqual(
          refPlacePanel([], panel, viewport) && {
            x: Math.round(Math.max(12, Math.min(-100, viewport.width - panel.width - 12))),
            y: Math.round(Math.max(12, Math.min(9999, viewport.height - panel.height - 12))),
          },
        );
      }
    }
  });
});

describe("electron main optimizations: version, remote, downloads, external, move-to-applications, start", () => {
  const dirs: string[] = [];
  const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
  const originalMoveOffer = process.env.DOUGBOT_MOVE_OFFER;

  const makeDir = (prefix: string) => {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    dirs.push(dir);
    return dir;
  };

  afterEach(() => {
    setAppVersion(null);
    configurePaths(null);
    provideApi(null);
    setCookieJar(null);
    resetMoveOffer();
    if (originalPlatform) Object.defineProperty(process, "platform", originalPlatform);
    if (originalMoveOffer === undefined) delete process.env.DOUGBOT_MOVE_OFFER;
    else process.env.DOUGBOT_MOVE_OFFER = originalMoveOffer;
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  test("appVersion memoizes disk reads and fallback until reset by setAppVersion", () => {
    const dir = makeDir("dougbot-ver-");
    writeFileSync(join(dir, "package.json"), JSON.stringify({ version: "1.2.3" }));
    configurePaths({ appRoot: dir });
    setAppVersion(null);

    expect(appVersion()).toBe("1.2.3");
    // Mutating the file on disk does not re-read until explicitly reset.
    writeFileSync(join(dir, "package.json"), JSON.stringify({ version: "9.9.9" }));
    expect(appVersion()).toBe("1.2.3");

    setAppVersion(null);
    expect(appVersion()).toBe("9.9.9");

    setAppVersion("2.0.0");
    expect(appVersion()).toBe("2.0.0");

    // Missing package.json caches the "0.0.0" fallback as well.
    const empty = makeDir("dougbot-ver-empty-");
    configurePaths({ appRoot: empty });
    setAppVersion(null);
    expect(appVersion()).toBe("0.0.0");
    writeFileSync(join(empty, "package.json"), JSON.stringify({ version: "3.0.0" }));
    expect(appVersion()).toBe("0.0.0");
  });

  test("remote.ts skips response.text() on 304/204, cancels streams, and parses 200 JSON normally", async () => {
    let textCalls = 0;
    let cancelCalls = 0;
    const seenUrls: string[] = [];

    const mockFetch = (async (input: RequestInfo | URL) => {
      seenUrls.push(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      if (seenUrls.length <= 2) {
        const status = seenUrls.length === 1 ? 304 : 204;
        return {
          status,
          headers: new Headers({ etag: '"e1"' }),
          body: {
            cancel: async () => {
              cancelCalls += 1;
            },
          },
          text: async () => {
            textCalls += 1;
            throw new Error("text() must not be called on 304/204");
          },
        } as unknown as Response;
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { etag: '"e2"' } });
    }) as typeof fetch;

    const r304 = await runtimeRequest(
      "https://app.example",
      "GET",
      "/api/home-widgets/v1/tok/snapshot",
      undefined,
      '"e1"',
      {
        fetch: mockFetch,
      },
    );
    expect(r304).toEqual({ status: 304, body: null, etag: '"e1"' });

    const r204 = await runtimeRequest(
      "https://app.example",
      "GET",
      "/api/home-widgets/v1/tok/snapshot",
      undefined,
      null,
      {
        fetch: mockFetch,
      },
    );
    expect(r204).toEqual({ status: 204, body: null, etag: '"e1"' });
    expect(textCalls).toBe(0);
    expect(cancelCalls).toBe(2);
    expect(seenUrls[0]).toBe("https://app.example/api/home-widgets/v1/tok/snapshot");
    expect(seenUrls[1]).toBe(seenUrls[0]);

    setCookieJar({ get: async () => [], remove: async () => {} });
    const r200 = await appRequest("https://app.example", "GET", "/api/app/me", undefined, { fetch: mockFetch });
    expect(r200).toEqual({ status: 200, body: { ok: true }, etag: '"e2"' });
  });

  test("downloads.ts and external.ts route through api().shell without dynamic electron import", async () => {
    const shown: string[] = [];
    const openedUrls: string[] = [];
    const openedPaths: string[] = [];
    let pathError = "";

    provideApi({
      shell: {
        showItemInFolder: (p: string) => void shown.push(p),
        openExternal: async (u: string) => void openedUrls.push(u),
        openPath: async (p: string) => {
          openedPaths.push(p);
          return pathError;
        },
      },
    } as never);

    expect(downloadToastScript("tok", 'f"name\\x', "Downloads")).toBe(
      'window.__agentesDownloaded?.("tok","f\\"name\\\\x","Downloads") === true',
    );
    const token = keepDownload("/tmp/report.pdf");
    await revealDownload(token);
    expect(shown).toEqual(["/tmp/report.pdf"]);
    await expect(revealDownload("00000000-0000-0000-0000-000000000000")).rejects.toBe("unknown download");

    await openUrl("https://dougbot.app");
    expect(openedUrls).toEqual(["https://dougbot.app"]);

    await openPath("/tmp/folder");
    expect(openedPaths).toEqual(["/tmp/folder"]);

    pathError = "ENOENT";
    await expect(openPath("/tmp/missing")).rejects.toBe("ENOENT");

    expect(readDesktop("electron/main/downloads.ts")).not.toContain('import("electron")');
    expect(readDesktop("electron/main/external.ts")).not.toContain('import("electron")');
  });

  test("move-to-applications short-circuits before api() and isInApplicationsFolder(), and uses async fs", async () => {
    // Non-macOS returns not-needed without touching Electron api().
    Object.defineProperty(process, "platform", { value: "linux" });
    provideApi(null);
    expect(await offerMove({}, 0, "/tmp")).toBe("not-needed");

    // DOUGBOT_MOVE_OFFER=off short-circuits on macOS without touching api().
    resetMoveOffer();
    Object.defineProperty(process, "platform", { value: "darwin" });
    process.env.DOUGBOT_MOVE_OFFER = "off";
    expect(await offerMove({}, 0, "/tmp")).toBe("not-needed");

    // Unpackaged macOS skips isInApplicationsFolder() native call.
    resetMoveOffer();
    delete process.env.DOUGBOT_MOVE_OFFER;
    let checkedFolder = 0;
    provideApi({
      app: {
        isPackaged: false,
        isInApplicationsFolder: () => {
          checkedFolder += 1;
          return false;
        },
      },
      dialog: { showMessageBox: async () => ({ response: 1, checkboxChecked: false }) },
    } as never);
    expect(await offerMove({}, 0, "/tmp")).toBe("not-needed");
    expect(checkedFolder).toBe(0);

    const src = readDesktop("electron/main/move-to-applications.ts");
    expect(src).toContain('from "node:fs/promises"');
    expect(src).not.toMatch(/readFileSync|writeFileSync/);
  });

  test("start.ts acquires single-instance lock before crashReporter, sandbox, scheme registration, and graphics load", () => {
    const src = readDesktop("electron/main/start.ts");
    const code = src
      .split("\n")
      .filter((line) => !/^\s*(\/\/|\/?\*)/.test(line))
      .join("\n");
    const setNameIdx = code.indexOf('app.setName("DougBot")');
    const userDataIdx = code.indexOf('app.setPath("userData"');
    const lockIdx = code.indexOf("app.requestSingleInstanceLock()");
    const crashIdx = code.indexOf("crashReporter.start(");
    const sandboxIdx = code.indexOf("app.enableSandbox()");
    const schemeIdx = code.indexOf("protocol.registerSchemesAsPrivileged(");
    const switchIdx = code.indexOf('app.commandLine.appendSwitch("disable-features"');

    expect(setNameIdx).toBeGreaterThan(-1);
    expect(userDataIdx).toBeGreaterThan(setNameIdx);
    expect(lockIdx).toBeGreaterThan(userDataIdx);
    expect(crashIdx).toBeGreaterThan(lockIdx);
    expect(sandboxIdx).toBeGreaterThan(lockIdx);
    expect(schemeIdx).toBeGreaterThan(lockIdx);
    expect(switchIdx).toBeGreaterThan(lockIdx);
    expect(code).not.toMatch(/^import[^\n]*from "\.\/graphics"/m);
    expect(code).toContain('import("./graphics")');
  });
});

const WOFF2_KNOWN_TAGS = [
  "cmap",
  "head",
  "hhea",
  "hmtx",
  "maxp",
  "name",
  "OS/2",
  "post",
  "cvt ",
  "fpgm",
  "glyf",
  "loca",
  "prep",
  "CFF ",
  "VORG",
  "EBDT",
  "EBLC",
  "gasp",
  "hdmx",
  "kern",
  "LTSH",
  "PCLT",
  "VDMX",
  "vhea",
  "vmtx",
  "BASE",
  "GDEF",
  "GPOS",
  "GSUB",
  "EBSC",
  "JSTF",
  "MATH",
  "CBDT",
  "CBLC",
  "COLR",
  "CPAL",
  "SVG ",
  "sbix",
  "acnt",
  "avar",
  "bdat",
  "bloc",
  "bsln",
  "cvar",
  "fdsc",
  "feat",
  "fmtx",
  "fvar",
  "gvar",
  "hsty",
  "just",
  "lcar",
  "mort",
  "morx",
  "opbd",
  "prop",
  "trak",
  "Zapf",
  "Silf",
  "Glat",
  "Gloc",
  "Feat",
  "Sill",
];

function readBase128(buf: Buffer, off: number): [number, number] {
  let accum = 0;
  let pos = off;
  for (let i = 0; i < 5; i += 1) {
    const b = buf[pos++];
    if (b === undefined) throw new Error("unexpected EOF in WOFF2 UIntBase128");
    accum = (accum << 7) | (b & 0x7f);
    if ((b & 0x80) === 0) return [accum, pos];
  }
  throw new Error("invalid WOFF2 UIntBase128");
}

function inspectWoff2(filePath: string) {
  const buf = readFileSync(filePath);
  expect(buf.subarray(0, 4).toString("ascii")).toBe("wOF2");
  expect(buf.readUInt32BE(8)).toBe(buf.byteLength);
  const numTables = buf.readUInt16BE(12);
  const totalCompressedSize = buf.readUInt32BE(20);
  let off = 48;
  const tables: { tag: string; origLength: number; transformLength?: number }[] = [];
  for (let i = 0; i < numTables; i += 1) {
    const flags = buf[off++];
    if (flags === undefined) throw new Error("unexpected EOF in WOFF2 table directory");
    const tagIdx = flags & 0x3f;
    const transformVer = (flags >> 6) & 0x03;
    let tag: string;
    if (tagIdx === 63) {
      tag = buf.subarray(off, off + 4).toString("ascii");
      off += 4;
    } else {
      const known = WOFF2_KNOWN_TAGS[tagIdx];
      if (!known) throw new Error(`unknown WOFF2 table index ${tagIdx}`);
      tag = known;
    }
    const [origLength, nextOff] = readBase128(buf, off);
    off = nextOff;
    const isTransformed = tag === "glyf" || tag === "loca" ? transformVer !== 3 : transformVer !== 0;
    let transformLength: number | undefined;
    if (isTransformed) {
      const [tl, nextOff2] = readBase128(buf, off);
      transformLength = tl;
      off = nextOff2;
    }
    tables.push({ tag, origLength, transformLength });
  }
  const stream = brotliDecompressSync(buf.subarray(off, off + totalCompressedSize));
  let sOff = 0;
  const slices = new Map<string, Buffer>();
  for (const t of tables) {
    const len = t.transformLength ?? t.origLength;
    slices.set(t.tag, stream.subarray(sOff, sOff + len));
    sOff += len;
  }
  const cmapBuf = slices.get("cmap");
  const headBuf = slices.get("head");
  const hheaBuf = slices.get("hhea");
  const maxpBuf = slices.get("maxp");
  if (!cmapBuf || !headBuf || !hheaBuf || !maxpBuf) throw new Error("missing core SFNT table in WOFF2");
  const numSubtables = cmapBuf.readUInt16BE(2);
  const codepoints = new Set<number>();
  for (let i = 0; i < numSubtables; i += 1) {
    const subOff = cmapBuf.readUInt32BE(4 + i * 8 + 4);
    const format = cmapBuf.readUInt16BE(subOff);
    if (format === 4) {
      const segCount = cmapBuf.readUInt16BE(subOff + 6) / 2;
      const endOff = subOff + 14;
      const startOff = endOff + segCount * 2 + 2;
      const deltaOff = startOff + segCount * 2;
      const rangeOff = deltaOff + segCount * 2;
      for (let s = 0; s < segCount; s += 1) {
        const end = cmapBuf.readUInt16BE(endOff + s * 2);
        const start = cmapBuf.readUInt16BE(startOff + s * 2);
        if (start === 0xffff && end === 0xffff) continue;
        const delta = cmapBuf.readInt16BE(deltaOff + s * 2);
        const ro = cmapBuf.readUInt16BE(rangeOff + s * 2);
        for (let cp = start; cp <= end; cp += 1) {
          let gid: number;
          if (ro === 0) {
            gid = (cp + delta) & 0xffff;
          } else {
            const addr = rangeOff + s * 2 + ro + (cp - start) * 2;
            gid = cmapBuf.readUInt16BE(addr);
            if (gid !== 0) gid = (gid + delta) & 0xffff;
          }
          if (gid !== 0) codepoints.add(cp);
        }
      }
    } else if (format === 12) {
      const nGroups = cmapBuf.readUInt32BE(subOff + 12);
      for (let g = 0; g < nGroups; g += 1) {
        const base = subOff + 16 + g * 12;
        const start = cmapBuf.readUInt32BE(base);
        const end = cmapBuf.readUInt32BE(base + 4);
        for (let cp = start; cp <= end; cp += 1) codepoints.add(cp);
      }
    }
  }
  return {
    bytes: buf.byteLength,
    tables: tables.map((t) => t.tag),
    glyphs: maxpBuf.readUInt16BE(4),
    unitsPerEm: headBuf.readUInt16BE(18),
    ascent: hheaBuf.readInt16BE(4),
    descent: hheaBuf.readInt16BE(6),
    codepoints: [...codepoints].sort((a, b) => a - b),
  };
}

describe("cover GPU layers, HTML color-scheme, and desktop font assets", () => {
  test("cover.css does not set permanent will-change on static .cover__stage or .cover__doug", () => {
    const css = readDesktop("src/cover/cover.css");
    const stageStatic = css.split("\n.cover__stage {")[1]?.split("}")[0] ?? "";
    const dougStatic = css.split("\n.cover__doug {")[1]?.split("}")[0] ?? "";
    expect(stageStatic).not.toContain("will-change");
    expect(dougStatic).not.toContain("will-change");
    expect(css).toContain(".cover[data-fading] .cover__stage {\n  will-change: opacity;\n}");
    expect(css).toContain(".cover[data-fading] .cover__doug {\n  will-change: transform, opacity;\n}");
  });

  test("index.html and cover.html declare dark light color-scheme", () => {
    for (const file of ["index.html", "cover.html"]) {
      expect(readDesktop(file)).toContain('<meta name="color-scheme" content="dark light" />');
    }
  });

  test("dead Funnel Display font files and @font-face declarations are removed", () => {
    const fontsCss = readDesktop("src/fonts.css");
    expect(fontsCss).not.toContain("Funnel Display");
    expect(fontsCss).not.toContain("funnel-display");
    expect(fontsCss).toContain('font-family: "Doto"');
    expect(existsSync(join(DESKTOP_ROOT, "src/fonts/funnel-display-latin.woff2"))).toBe(false);
    expect(existsSync(join(DESKTOP_ROOT, "src/fonts/funnel-display-latin-ext.woff2"))).toBe(false);
  });

  test("repacked Doto WOFF2 fonts preserve 100% cmap, glyph count, metrics, and variable axes", () => {
    for (const [file, expectedGlyphs, expectedCmapLen] of [
      ["doto-latin.woff2", 206, 205],
      ["doto-latin-ext.woff2", 113, 112],
    ] as const) {
      const desktop = inspectWoff2(join(DESKTOP_ROOT, "src/fonts", file));
      const web = inspectWoff2(join(DESKTOP_ROOT, "../web/src/fonts", file));
      expect(desktop.glyphs).toBe(expectedGlyphs);
      expect(desktop.codepoints.length).toBe(expectedCmapLen);
      expect(desktop.tables).toContain("fvar");
      expect(desktop.tables).toContain("gvar");
      expect(desktop.glyphs).toBe(web.glyphs);
      expect(desktop.unitsPerEm).toBe(web.unitsPerEm);
      expect(desktop.ascent).toBe(web.ascent);
      expect(desktop.descent).toBe(web.descent);
      expect(desktop.codepoints).toEqual(web.codepoints);
    }
  });
});
