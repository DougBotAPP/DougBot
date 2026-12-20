import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { promisify } from "node:util";
import { app, BrowserWindow, screen as desktop, protocol, session, WebContentsView } from "electron";
import { LinuxCall } from "../../electron/main/linux-call";
import { outsidePanel, SidebarRegion } from "../../electron/main/panel-hit";
import { configurePaths } from "../../electron/main/paths";
import { beginPointFlight, preparePointCue, showPointCue } from "../../electron/main/point-cue";
import { PointerShortcuts } from "../../electron/main/pointer-shortcuts";
import { appPage, installProtocol, privilegedScheme } from "../../electron/main/protocol";
import { CHANNELS } from "../../electron/shared/commands";

protocol.registerSchemesAsPrivileged([privilegedScheme]);
const xdo = (...args: string[]) => execFileSync("xdotool", args, { encoding: "utf8", timeout: 2000 }).trim();

async function testStop() {
  const home = mkdtempSync(resolve(tmpdir(), "doug-stop-"));
  configurePaths({ home, env: {} });
  let stops = 0;
  const keys = new PointerShortcuts(
    () => assert.fail("Pointing is off"),
    () => stops++,
  );
  try {
    keys.install();
    assert(keys.save(false).stopRegistered);
    for (const count of [1, 2]) {
      if (count === 2) {
        keys.uninstall();
        keys.load();
        keys.install();
      }
      assert(!keys.settings.on && keys.settings.stopRegistered);
      xdo("key", "--clearmodifiers", "ctrl+alt+shift+space");
      const deadline = AbortSignal.timeout(2000);
      while (stops < count) {
        deadline.throwIfAborted();
        await wait(10);
      }
      assert.equal(stops, count);
    }
    console.log("ok: emergency stop stays active with pointing off and after settings reload");
  } finally {
    keys.uninstall();
    configurePaths(null);
    rmSync(home, { recursive: true, force: true });
  }
}

async function testCue(owner: BrowserWindow) {
  owner.focus();
  await owner.webContents.executeJavaScript("window.hits=0; addEventListener('click',()=>window.hits++)");
  const windows = new Set(BrowserWindow.getAllWindows());
  const positions = [
    [680, 420],
    [680, 40],
    [2, 2],
    [1117, 697],
    [2, 697],
    [1117, 2],
  ] as const;
  for (const [index, [left, top]] of positions.entries()) {
    xdo("mousemove", "120", "180");
    preparePointCue(Date.now() + 5000);
    const cue = BrowserWindow.getAllWindows().find((win) => !windows.has(win));
    assert(cue && !cue.isVisible());
    if (cue.webContents.isLoading()) await once(cue.webContents, "did-finish-load");
    if (index === 0) beginPointFlight();
    xdo("mousemove", String(left), String(top));
    const deadline = AbortSignal.timeout(1000);
    while (desktop.getCursorScreenPoint().y !== top) {
      deadline.throwIfAborted();
      await wait(5);
    }
    await showPointCue({ x: left, y: top, ...(index === 0 ? { width: 320, height: 34 } : {}) });
    assert(cue.isVisible() && !cue.isFocusable());
    await wait(420);
    const shot = await cue.webContents.capturePage();
    if (process.env.QA_OUTPUT) {
      mkdirSync(process.env.QA_OUTPUT, { recursive: true });
      writeFileSync(resolve(process.env.QA_OUTPUT, `cue-${left}-${top}.png`), shot.toPNG());
    }
    const { width, height } = shot.getSize();
    const pixels = shot.toBitmap();
    const bounds = cue.getBounds();
    const alpha = (offset: number, column: number = left) =>
      pixels[4 * ((top - bounds.y + offset) * width + column - bounds.x) + 3] ?? 0;
    assert.equal(width, bounds.width);
    assert.equal(height, bounds.height);
    assert.equal(alpha(0), 0, "the destination must stay legible");
    if (index === 0) {
      assert(bounds.x <= 120 && bounds.y <= 180);
      for (const sign of [-1, 1]) {
        assert(alpha(-21, left + sign * 151) > 200, "wide target brackets");
        assert.equal(alpha(-21, left + sign * 105), 0);
      }
    }
    const center = Math.max(25, Math.min(1095, left));
    for (const delta of [-15, 0, 15]) {
      assert(alpha(top < 80 ? 49 : -49, center + delta) > 200, "Doug must fit on the visible side");
    }
    assert.equal(await owner.webContents.executeJavaScript("window.hits"), index);
    xdo("click", "1");
    await wait(60);
    assert.equal(await owner.webContents.executeJavaScript("window.hits"), index + 1);
    assert.equal(xdo("getactivewindow", "getwindowname"), "Agenda");
    xdo("mousemove", "200", "120");
    await wait(180);
    assert(cue.isDestroyed());
  }
  preparePointCue(Date.now() + 5000);
  const stale = BrowserWindow.getAllWindows().find((win) => !windows.has(win));
  assert(stale);
  await showPointCue({ x: 680, y: 40 });
  assert(stale.isDestroyed(), "The user moved before the runner reported the destination");
  console.log("ok: preloaded cursor cue stays transparent over target, passes clicks and disappears on movement");
}

type Press = { x: number; delay: number };

async function testSidebar(call: LinuxCall, main: BrowserWindow, view: WebContentsView, owner: BrowserWindow) {
  const panel = { x: 744, y: 12, width: 364, height: 676 };
  const display = { x: 0, y: 0, width: 1120, height: 700 };
  const region = new SidebarRegion(main);
  const observe =
    "window.presses=[];addEventListener('pointerdown',event=>window.presses.push({x:event.clientX,delay: performance.now()-event.timeStamp}))";
  await view.webContents.executeJavaScript(observe);
  await owner.webContents.executeJavaScript(observe);
  const burst = Array.from({ length: 60 }, (_, index) => (index % 2 === 0 ? 770 : 720));
  const compare = process.argv.includes("--compare-sidebar");
  const rounds = compare ? [false, true, true, false] : [true];
  for (const [round, native] of rounds.entries()) {
    let ignoring = false;
    const follow = () => {
      const next = outsidePanel(panel, display, desktop.getCursorScreenPoint());
      if (next === ignoring) return;
      main.setIgnoreMouseEvents(next, { forward: true });
      ignoring = next;
    };
    const interval = native ? undefined : setInterval(follow, 32);
    if (native) {
      assert(region.update(panel));
      call.dock(display, panel);
    } else follow();
    try {
      await wait(100);
      await promisify(execFile)(
        "xdotool",
        burst.flatMap((left) => ["mousemove", String(left), "300", "mousedown", "1", "mouseup", "1", "sleep", "0.008"]),
        { timeout: 4000 },
      );
      await wait(150);
      const inside: Press[] = await view.webContents.executeJavaScript("window.presses.splice(0)");
      const outside: Press[] = await owner.webContents.executeJavaScript("window.presses.splice(0)");
      const received = [...inside, ...outside];
      const delays = received.map((press) => press.delay).sort((left, right) => left - right);
      const hits = inside.filter((press) => press.x === 770).length + outside.filter((press) => press.x === 720).length;
      if (compare)
        console.log(
          JSON.stringify({
            round,
            mode: native ? "region" : "poll",
            sent: burst.length,
            received: received.length,
            hits,
            deliveryMs: delays,
          }),
        );
      if (native) {
        assert.deepEqual(
          inside.map((press) => press.x),
          burst.filter((left) => left === 770),
        );
        assert.deepEqual(
          outside.map((press) => press.x),
          burst.filter((left) => left === 720),
        );
      }
    } finally {
      clearInterval(interval);
      if (native) {
        call.dock(display, null);
        region.update(null);
      } else main.setIgnoreMouseEvents(false);
    }
    if (native) {
      await wait(100);
      xdo("mousemove", "700", "300", "click", "1");
      await wait(100);
      assert.equal(await view.webContents.executeJavaScript("window.presses.pop()?.x"), 700);
    }
  }
  console.log("ok: all 60 rapid presses reached the correct window and selection regained the full screen");
}

async function testTyping(owner: BrowserWindow, wayland: boolean) {
  assert(!process.env.ELECTRON_RENDERER_URL);
  const display = { x: 0, y: 0, width: 1120, height: 700 };
  const main = new BrowserWindow({
    ...display,
    title: "Doug",
    frame: false,
    transparent: true,
    alwaysOnTop: true,
    resizable: false,
    skipTaskbar: true,
  });
  const view = new WebContentsView({
    webPreferences: { sandbox: true, contextIsolation: true, preload: resolve("out/preload/app.cjs") },
  });
  view.setBackgroundColor("#00000000");
  const contents = view.webContents;
  const call = new LinuxCall(main, view, wayland);
  const region = new SidebarRegion(main);
  const workspace = {
    server: "https://qa.invalid",
    orgId: "org",
    orgName: "QA",
    agents: [{ id: "doug", name: "Doug", handle: "doug", isRightHand: true }],
  };
  const evaluate = (script: string) => contents.executeJavaScript(script, true);
  const unexpected: string[] = [];
  let focused = 0;
  let docked = false;
  contents.ipc.on(CHANNELS.windowLabel, (event) => {
    event.returnValue = "pointer";
  });
  contents.ipc.handle(CHANNELS.invoke, (_event, command, args) => {
    switch (command) {
      case "pointer_targets":
        return {
          ok: true,
          value: {
            wayland,
            workspaces: [workspace],
            defaultOrgId: "org",
            defaultServer: workspace.server,
            defaultAgentId: "doug",
          },
        };
      case "runners_list":
        return { ok: true, value: [] };
      case "pointer_panel":
        if (wayland) {
          docked = !!args.sidebar && !!args.rect;
          call.fitWayland(display, args.rect, docked);
          break;
        }
        docked = region.update(args.sidebar ? args.rect : null);
        call.dock(display, docked ? args.rect : null);
        break;
      case "pointer_focus":
        focused++;
        call.activateSidebar();
        break;
      case "pointer_visible":
        return { ok: true, value: call.window.isVisible() };
      case "pointer_locked":
        break;
      default:
        unexpected.push(command);
        return { ok: false, error: "unexpected" };
    }
    return { ok: true };
  });
  const click = async (x: number, y: number) => {
    await promisify(execFile)("xdotool", ["mousemove", String(x), String(y), "mousedown", "1", "mouseup", "1"], {
      timeout: 2000,
    });
    await wait(100);
  };
  const free = wayland && process.argv.includes("--windowed");
  const origin = async (x: number, y: number) => {
    await evaluate(
      "window.qaMove=null;addEventListener('pointermove',event=>window.qaMove=[event.clientX,event.clientY],{once:true})",
    );
    xdo("mousemove", String(x), String(y));
    for (let spin = 0; spin < 25; spin++) {
      const move = await evaluate("window.qaMove");
      if (move) return { left: x - move[0], top: y - move[1] };
      await wait(20);
    }
    throw new Error("The Wayland window did not receive the probe");
  };
  let position = { left: 0, top: 0 };
  const press = async (selector: string) => {
    const point = await evaluate(
      `(()=>{const bounds=document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();return [Math.floor(bounds.x+bounds.width/2),Math.floor(bounds.y+bounds.height/2)]})()`,
    );
    if (free || !wayland) {
      await click(point[0] + position.left, point[1] + position.top);
      return;
    }
    const viewport = view.getBounds();
    const bounds = main.getContentBounds();
    const left = Math.round((display.width - bounds.width) / 2);
    const top = Math.round((display.height - bounds.height) / 2);
    const x = point[0] + left + viewport.x;
    const y = point[1] + top + viewport.y;
    assert(x >= left && y >= top && x < left + bounds.width && y < top + bounds.height);
    await click(x, y);
  };
  const toggleSidebar = async (expected: boolean) => {
    const pressed = "document.querySelector('.pt-layout')?.getAttribute('aria-pressed')";
    assert.equal(await evaluate(pressed), String(!expected));
    await evaluate(
      "window.qaLayoutClicks=0;document.querySelector('.pt-layout').addEventListener('click',()=>window.qaLayoutClicks++,{once:true})",
    );
    const started = performance.now();
    await press(".pt-layout");
    const deadline = started + 800;
    while (docked !== expected && performance.now() < deadline) await wait(16);
    const clicks = await evaluate("window.qaLayoutClicks");
    const rendered = await evaluate(pressed);
    console.log("sidebar transition", {
      expected,
      clicks,
      rendered,
      docked,
      elapsed: Math.round(performance.now() - started),
    });
    assert.equal(clicks, 1, "The physical click missed the layout control");
    assert.equal(rendered, String(expected), "The layout control did not switch");
    assert.equal(docked, expected, "The native window did not follow the layout control");
  };
  try {
    await owner.webContents.executeJavaScript(
      "document.body.insertAdjacentHTML('beforeend','<input style=position:absolute;left:510px;top:355px;width:210px;height:40px>')",
    );
    await contents.loadURL(appPage());
    await evaluate("localStorage.setItem('agentes.desktop.pointer.sidebar','false')");
    await contents.loadURL(appPage());
    main.show();
    main.focus();
    call.focus();
    contents.send(CHANNELS.event, {
      event: "pointer://open",
      payload: { mode: "quick", display, cursor: { x: 120, y: 330 } },
    });
    for (let spin = 0; spin < 100 && !(await evaluate("!!document.querySelector('.pt-layout')")); spin++)
      await wait(30);
    await wait(350);
    if (free) position = await origin(310, 280);
    await toggleSidebar(true);
    if (wayland) {
      assert.equal(await evaluate("document.querySelector('.pt-layout').getAttribute('aria-pressed')"), "true");
      assert(await evaluate("!!document.querySelector('.pt-panel[data-wayland] .pt-grip')"));
      if (free) {
        position = await origin(192, 190);
        const grip = await evaluate(
          "(()=>{const bounds=document.querySelector('.pt-grip').getBoundingClientRect();return [Math.floor(bounds.x+bounds.width/2),Math.floor(bounds.y+bounds.height/2)]})()",
        );
        const startX = grip[0] + position.left;
        const startY = grip[1] + position.top;
        const endX = grip[0] - 20;
        await promisify(execFile)(
          "xdotool",
          [
            "mousemove",
            String(startX),
            String(startY),
            "sleep",
            "0.1",
            "mousedown",
            "1",
            "sleep",
            "0.15",
            "mousemove",
            String(startX + 48),
            String(startY),
            "sleep",
            "0.12",
            "mousemove",
            String(endX),
            String(startY),
            "sleep",
            "0.2",
            "mouseup",
            "1",
          ],
          { timeout: 3000 },
        );
        await wait(200);
        position = await origin(930, 180);
        assert(Math.abs(position.left + 20) < 4);
      }
      await evaluate("document.querySelector('.pt-input').blur()");
      await press(".pt-input");
      assert(await evaluate("document.activeElement===document.querySelector('.pt-input')"));
      xdo("type", "draft");
      await wait(100);
      assert.equal(await evaluate("document.querySelector('.pt-input').value"), "draft");
      await toggleSidebar(false);
      assert.equal(main.getContentBounds().width, display.width);
      assert.equal(view.getBounds().x, 0);
      assert.equal(focused, 0);
      await evaluate("document.querySelector('.pt-input').blur()");
      await wait(300);
      if (free) position = await origin(390, 260);
      await press(".pt-input");
      assert(await evaluate("document.activeElement===document.querySelector('.pt-input')"));
      assert.equal(await evaluate("document.querySelector('.pt-input').value"), "draft");
      assert.deepEqual(unexpected, []);
      console.log(
        free
          ? "ok: dragged the Wayland sidebar to the right, typed and recovered the floating draft"
          : "ok: Wayland seat opened the side panel, typed and recovered the floating draft",
      );
      return;
    }
    const turns = Array.from({ length: process.argv.includes("--compare-sidebar") ? 15 : 4 }, (_, index) =>
      String(index),
    );
    const draft = turns.map((digit) => `d${digit}`).join("");
    for (const digit of turns) {
      await click(560, 372);
      assert.equal(xdo("getactivewindow", "getwindowname"), "Agenda");
      assert.notEqual(call.window, main);
      xdo("key", "ctrl+End", "type", `a${digit}`);
      await press(".pt-input");
      assert.equal(call.window, main);
      assert(main.isFocused());
      xdo("key", "ctrl+End", "type", `d${digit}`);
      await wait(80);
    }
    assert.equal(focused, turns.length);
    assert.equal(
      await owner.webContents.executeJavaScript("document.querySelector('input').value"),
      turns.map((digit) => `a${digit}`).join(""),
    );
    assert.equal(await evaluate("document.querySelector('.pt-input').value"), draft);
    await toggleSidebar(false);
    assert.equal(await evaluate("document.querySelector('.pt-input').value"), draft);
    assert(owner.isFullScreen());
    assert.deepEqual(unexpected, []);
    console.log(
      `ok: fullscreen app and real sidebar kept separate keyboard input over ${turns.length} rounds and the draft survived undocking`,
    );
  } finally {
    call.dispose();
    main.destroy();
    await owner.webContents.executeJavaScript("document.querySelector('input')?.remove()");
  }
}

async function testCall() {
  const display = /^:(99|[1-9]\d{2,})$/.exec(process.env.DISPLAY ?? "");
  assert(display);
  const pid = readFileSync(`/tmp/.X${display[1]}-lock`, "utf8").trim();
  assert(/^\d+$/.test(pid));
  assert.equal(readFileSync(`/proc/${pid}/comm`, "utf8").trim(), "Xvfb");
  await app.whenReady();
  session.defaultSession.webRequest.onBeforeRequest((request, done) =>
    done({ cancel: /^(https?|wss?):/.test(request.url) }),
  );
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, answer) => answer(false));
  session.defaultSession.setPermissionCheckHandler(() => false);
  installProtocol({ root: resolve("out/renderer") });
  const wayland = process.env.WAYLAND_DISPLAY === "doug-call";
  const screen = { x: 0, y: 0, width: 1120, height: 700 };
  const free = wayland && process.argv.includes("--windowed");
  const owner = new BrowserWindow({ ...screen, frame: false, fullscreen: !free });
  await owner.loadURL("data:text/html,<title>Agenda</title><body>Agenda");
  if (free) {
    await testTyping(owner, wayland);
    return;
  }
  const main = new BrowserWindow({ ...screen, frame: false, transparent: true, alwaysOnTop: true });
  const view = new WebContentsView({ webPreferences: { sandbox: true } });
  const call = new LinuxCall(main, view, wayland);
  await view.webContents.loadURL(
    "data:text/html,<body style='margin:0'><button style='position:absolute;left:480px;top:80px;width:160px;height:60px'>Mute</button>",
  );
  await view.webContents.executeJavaScript(
    "window.hits=0; document.querySelector('button').addEventListener('click',()=>window.hits++)",
  );
  for (const step of [1, 2]) {
    xdo("mousemove", "50", "50");
    const panel = { x: 480, y: 80, width: 160, height: 60 };
    if (wayland) {
      await wait(200);
      call.fitWayland(screen, panel);
    } else {
      main.setAlwaysOnTop(false);
      call.restore("inactive");
      owner.focus();
      await wait(200);
      assert.equal(xdo("getactivewindow", "getwindowname"), "Agenda");
      call.float(screen, panel);
    }
    await wait(250);
    xdo("mousemove", step === 1 ? "540" : "580", wayland ? "350" : "110");
    await wait(100);
    xdo("click", "1");
    await wait(100);
    assert.equal(await view.webContents.executeJavaScript("window.hits"), step);
    if (wayland) call.fitWayland(screen, null);
    else assert.equal(xdo("getactivewindow", "getwindowname"), "Agenda");
  }
  if (!wayland) {
    const panel = { x: 406, y: 0, width: 308, height: 150 };
    const face = { x: 530, y: 8, width: 60, height: 60 };
    const dock = { x: 480, y: 80, width: 160, height: 60 };
    await owner.webContents.executeJavaScript("window.passed=0; addEventListener('click',()=>window.passed++)");
    call.fit(screen, panel);
    await wait(150);
    for (const [left, top, expected] of [
      [450, 40, 1],
      [450, 110, 2],
      [540, 110, 2],
    ] as const) {
      xdo("mousemove", String(left), String(top));
      await wait(80);
      call.window.setIgnoreMouseEvents(outsidePanel(panel, screen, desktop.getCursorScreenPoint(), [face, dock]), {
        forward: true,
      });
      await wait(60);
      xdo("click", "1");
      await wait(80);
      assert.equal(await owner.webContents.executeJavaScript("window.passed"), expected);
    }
    assert.equal(await view.webContents.executeJavaScript("window.hits"), 3);
    assert.equal(xdo("getactivewindow", "getwindowname"), "Agenda");
    console.log("ok: exposed app beside Doug and voice controls receives clicks, mute stays interactive");
    assert(owner.isFullScreen());
    await wait(180);
    call.restore("active");
    main.setAlwaysOnTop(true, "pop-up-menu");
    main.moveTop();
    await testSidebar(call, main, view, owner);
    main.hide();
    assert(owner.isFullScreen());
    await wait(180);
  }
  if (wayland) main.hide();
  else call.restore("hidden");
  assert(!main.isVisible());
  const contents = view.webContents;
  const destroyed = once(contents, "destroyed");
  call.dispose();
  await destroyed;
  assert(contents.isDestroyed());
  if (!wayland) await testCue(owner);
  await testTyping(owner, wayland);
  if (!wayland) await testStop();
  console.log(
    wayland
      ? "ok: Wayland seat reached both live controls after resizing"
      : "ok: two clicks over fullscreen, same live view, keyboard stays with Agenda",
  );
}

testCall().then(
  () => app.exit(0),
  (error) => {
    console.error(error);
    app.exit(1);
  },
);
