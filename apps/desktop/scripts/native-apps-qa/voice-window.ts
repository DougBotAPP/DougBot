import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { app, BrowserWindow, ipcMain, protocol, session } from "electron";
import { cueBounds, cueStyle } from "../../electron/main/point-cue";
import { appPage, installProtocol, privilegedScheme } from "../../electron/main/protocol";
import { CHANNELS } from "../../electron/shared/commands";

const compact = process.argv.includes("--compact");
const automatic = process.argv.includes("--automatic");
const width = compact ? 320 : 640;
const home = mkdtempSync(join(tmpdir(), "doug-voice-"));
process.on("exit", () => {
  // On Windows Chromium can still own the profile lock during Electron shutdown.
  try {
    rmSync(home, { recursive: true, force: true, maxRetries: 3 });
  } catch (error) {
    if (process.platform !== "win32") throw error;
    console.warn("Temporary voice profile still locked at shutdown");
  }
});
assert(!process.env.ELECTRON_RENDERER_URL);
app.setPath("userData", home);
app.setPath("sessionData", home);
app.commandLine.appendSwitch("autoplay-policy", "no-user-gesture-required");
app.commandLine.appendSwitch("disable-background-networking");
app.commandLine.appendSwitch("mute-audio");
app.disableHardwareAcceleration();
if (process.platform === "darwin") app.setActivationPolicy("prohibited");
protocol.registerSchemesAsPrivileged([privilegedScheme]);

const workspace = {
  server: "https://qa.invalid",
  orgId: "org",
  orgName: "QA",
  agents: [{ id: "doug", name: "Doug", handle: "doug", isRightHand: true }],
};
const target = {
  app: "Agenda",
  role: "button",
  label: compact ? "Aplicar" : "Apply",
  rect: { x: 50, y: 310, width: 120, height: 60 },
};
const missing = compact ? "Clique em Ausente." : "Click Missing.";
const token = crypto.randomUUID();
const screens: unknown[] = [];
const decisions: string[] = [];
let submitted = false;
let commandAt = 0;
let cardReadAt = 0;
let transcriptions = 0;
let missedRequest = "";
let replaced = false;
let selection = target;
let ended = 0;
const question = "Which meeting should I prepare for first?";
let asked = false;
let keyboardRequests = 0;
let nativeSidebar: unknown = null;
const channel = "dm";
function reply(cmd: string, args: Record<string, unknown>) {
  switch (cmd) {
    case "runners_list":
      return [];
    case "pointer_targets":
      return { workspaces: [workspace], defaultOrgId: "org", defaultServer: workspace.server, defaultAgentId: "doug" };
    case "pointer_hit":
      return replaced || automatic ? selection : { ...target, app: "Old window", label: "Previous text" };
    case "pointer_live_start":
      return {
        channelId: channel,
        session: {
          transport: "relay",
          id: "voice",
          path: "/api/live-voice/relay",
          ticket: "test",
          sampleRate: 24000,
          voice: "test",
          maxSeconds: 60,
          minSeconds: 1,
        },
      };
    case "pointer_visible":
      return true;
    case "pointer_live_screen":
      screens.push({ app: args.focusApp, pins: args.pins });
      return;
    case "pointer_local_input":
      // A desktop without the optional recognizer keeps the approval flow.
      assert.equal(args.sessionId, "voice");
      assert.equal(args.operation, "start");
      assert.equal(args.app, process.platform === "darwin" && automatic ? "@mac-desktop" : "Agenda");
      assert.equal(args.pcm, undefined);
      return null;
    case "pointer_cancel_decision":
      return;
    case "pointer_live_end":
      ended++;
      return;
    case "pointer_transcribe": {
      transcriptions++;
      assert(compact && !submitted);
      assert.equal(args.language, "pt");
      assert.match(String(args.mimeType), /^audio\/webm/);
      const bytes = Buffer.from(String(args.audioBase64), "base64");
      assert(bytes.length > 100 && Number(args.durationMs) >= 300);
      assert.equal(bytes.readUInt32BE(), 0x1a45dfa3);
      return { channelId: channel, text: "Clique em Aplicar." };
    }
    case "pointer_live_command":
      assert.equal(args.focusApp, "Agenda");
      if (args.text === missing) {
        assert(!missedRequest && typeof args.requestId === "string" && args.requestId);
        missedRequest = args.requestId;
        return true;
      }
      assert.equal(args.text, compact ? "Clique em Aplicar." : "Click Apply.");
      assert(!submitted && args.requestId !== missedRequest);
      submitted = true;
      commandAt = performance.now();
      return true;
    case "pointer_ask":
      assert.equal(args.text, question);
      assert.equal(args.agentId, "doug");
      asked = true;
      return { messageId: "question", channelId: channel, createdAt: new Date().toISOString() };
    case "pointer_poll":
      // Simulate a card ready after 100 ms without a relay push, even if a chat poll races the command.
      if (submitted && !cardReadAt && args.mode === "point" && performance.now() - commandAt >= 100)
        cardReadAt = performance.now();
      return {
        messages: asked
          ? [
              {
                id: "question",
                authorType: "person",
                authorId: "me",
                authorName: "",
                body: question,
                createdAt: new Date().toISOString(),
              },
              {
                id: "answer",
                authorType: "agent",
                authorId: "doug",
                authorName: "Doug",
                body: "Start with the prototype review at 11. Bring the latest mockups and your notes from Friday.",
                createdAt: new Date().toISOString(),
              },
            ]
          : [],
        statusText: null,
        working: false,
        ...(cardReadAt && decisions.length === 0
          ? {
              point: {
                token,
                approvalId: token,
                label: `button "${target.label}"`,
                until: Date.now() + 30000,
                click: { app: "Agenda", computer: "QA", button: automatic ? "Pesquisar" : target.label },
              },
            }
          : {}),
      };
    case "pointer_decide_click":
      assert.equal(args.token, token);
      decisions.push(String(args.decision));
      return;
    case "pointer_focus":
      if (process.platform === "darwin" && automatic) return;
      assert(nativeSidebar);
      keyboardRequests++;
      return;
    case "pointer_panel":
      nativeSidebar = args.sidebar === true && !args.voice ? args.rect : null;
      return;
    case "pointer_locked":
      return;
    default:
      throw new Error(`unexpected command ${cmd}`);
  }
}

const media = `(()=>{
window.framesSent=0;
window.nonSilent=0;
const context=new AudioContext();
const mic=context.createMediaStreamDestination();
const tone=context.createOscillator();
tone.frequency.value=350;
window.qaGain=context.createGain();
tone.connect(window.qaGain).connect(mic);
tone.start();
window.qaTrack=mic.stream.getAudioTracks()[0];
const clone=window.qaTrack.clone.bind(window.qaTrack);
window.qaTrack.clone=()=>{window.earlyTrack=clone();window.earlyAt=performance.now();return window.earlyTrack};
Object.defineProperty(navigator.mediaDevices,'getUserMedia',{value:async()=>{
 if(!window.callStarted){window.callStarted=true;return mic.stream}
 const stream=mic.stream.clone();
 window.draftTrack=stream.getAudioTracks()[0];
 window.draftTrack.enabled=true;
 return stream;
}});
window.WebSocket=class extends EventTarget{
 static OPEN=1;
 readyState=0;
 constructor(){super();window.qaSocket=this;setTimeout(()=>{this.readyState=1;this.dispatchEvent(new Event('open'));this.dispatchEvent(new MessageEvent('message',{data:JSON.stringify({type:'session.started'})}))},20)}
 send(data){
   if(data instanceof ArrayBuffer){
     window.framesSent++;
     if(new Int16Array(data).some(sample=>Math.abs(sample)>100))window.nonSilent++;
   }
   else if(JSON.parse(data).type==='session.close') queueMicrotask(()=>{this.readyState=3;this.dispatchEvent(new Event('close'))});
 }
 close(){this.readyState=3}
};
})()`;

async function checkCorners() {
  const display = { x: -1280, y: -720, width: 1280, height: 720 };
  const cue = new BrowserWindow({
    width: 168,
    height: 168,
    show: false,
    frame: false,
    transparent: true,
    focusable: false,
    webPreferences: { offscreen: true, javascript: false, sandbox: true, backgroundThrottling: false },
  });
  try {
    await cue.loadURL(appPage("point.html"));
    for (const x of [-1278, -3]) {
      for (const y of [-718, -3]) {
        const start = { x, y };
        const bounds = cueBounds(start, display);
        assert(
          bounds.x >= display.x &&
            bounds.y >= display.y &&
            bounds.x + bounds.width <= 0 &&
            bounds.y + bounds.height <= 0,
        );
        const style = await cue.webContents.insertCSS(
          `${cueStyle(start, display, bounds)}main, main * { animation: none !important; }`,
        );
        const deadline = performance.now() + 1000;
        for (;;) {
          await wait(40);
          assert(!cue.isVisible() && !cue.isFocused());
          const image = await cue.webContents.capturePage(undefined, { stayHidden: true });
          const pixels = image.toBitmap();
          const size = Math.sqrt(pixels.length / 4);
          assert(Number.isInteger(size) && size >= 168);
          const pixel = (dip: number) => Math.floor(((dip + 0.5) * size) / 168);
          const alpha = (left: number, top: number) => pixels[4 * (pixel(top) * size + pixel(left)) + 3] ?? 0;
          // The arrow tip stays at the target. Both the arrow and its 78×32
          // badge flip inward independently on the two axes.
          const left = x - bounds.x;
          const top = y - bounds.y;
          const dx = x === -3 ? -1 : 1;
          const dy = y === -3 ? -1 : 1;
          const badgeX = left + dx * 62;
          const badgeY = top + (dy === 1 ? 40 : -38);
          const arrowX = left + dx * 8;
          const arrowY = top + dy * 8;
          const arrow = 4 * (pixel(arrowY) * size + pixel(arrowX));
          const green = (pixels[arrow + 1] ?? 0) > 205 && (pixels[arrow] ?? 255) < 90 && alpha(arrowX, arrowY) > 200;
          if (
            green &&
            [-34, 0, 34].every((offset) => alpha(badgeX + offset, badgeY) > 200) &&
            [-13, 13].every((offset) => alpha(badgeX, badgeY + offset) > 200)
          )
            break;
          assert(performance.now() < deadline, `arrow or badge clipped at corner ${x},${y}`);
        }
        await cue.webContents.removeInsertedCSS(style);
      }
    }
    console.log("PASS cursor marker at 4 corners on a negative-origin display");
  } finally {
    cue.destroy();
  }
}

async function check() {
  console.log("Starting voice QA", { compact, automatic });
  await app.whenReady();
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, answer) => answer(false));
  session.defaultSession.setPermissionCheckHandler(() => false);
  session.defaultSession.webRequest.onBeforeRequest((request, done) =>
    done({ cancel: /^(https?|wss?):/.test(request.url) }),
  );
  installProtocol({ root: resolve("out/renderer") });
  const win = new BrowserWindow({
    show: false,
    focusable: false,
    frame: false,
    transparent: true,
    width,
    height: 540,
    webPreferences: {
      offscreen: true,
      backgroundThrottling: false,
      contextIsolation: true,
      sandbox: true,
      preload: resolve("out/preload/app.cjs"),
    },
  });
  let failure: unknown;
  const contents = win.webContents;
  ipcMain.on(CHANNELS.windowLabel, (event) => {
    event.returnValue = event.sender === contents ? "pointer" : null;
  });
  ipcMain.handle(CHANNELS.invoke, (event, cmd, args) => {
    try {
      assert.equal(event.sender, contents);
      return { ok: true, value: reply(cmd, args) };
    } catch (error) {
      console.error(error);
      failure = error;
      return { ok: false, error: "unexpected" };
    }
  });
  const run = (source: string) => contents.executeJavaScript(source, true);
  const until = async (name: string, source: string) => {
    for (let turn = 0; turn < 150; turn++) {
      if (failure) throw failure;
      if (await run(source)) return;
      await wait(40);
    }
    throw new Error(`${name} ${await run("document.body.innerText.slice(0,200)")}`);
  };
  const click = async (selector: string) => {
    const element = `document.querySelector(${JSON.stringify(selector)})`;
    await until(selector, `${element} && !${element}.disabled`);
    await run(`${element}.click()`);
  };
  const capture = async (name: string, selector = ".pt-console") => {
    assert(!win.isVisible());
    assert(!win.isFocused());
    await wait(180);
    const rect = await run(
      `(()=>{const panel=document.querySelector(${JSON.stringify(selector)});const bounds=panel.getBoundingClientRect();return {x:Math.floor(bounds.x),y:Math.floor(bounds.y),width:Math.ceil(bounds.width),height:Math.ceil(bounds.height),fits:bounds.x>=0&&bounds.y>=0&&bounds.right<=innerWidth+1&&bounds.bottom<=innerHeight+1&&panel.scrollWidth<=panel.clientWidth+1}})()`,
    );
    assert(rect.fits, `${name} overflow`);
    const image = await contents.capturePage(rect, { stayHidden: true });
    assert(!image.isEmpty());
    assert(
      image.toBitmap().some((byte, index) => index % 4 === 3 && byte > 200),
      "transparent capture",
    );
    if (process.env.QA_OUTPUT) {
      mkdirSync(process.env.QA_OUTPUT, { recursive: true });
      writeFileSync(join(process.env.QA_OUTPUT, `${name}.png`), image.toPNG());
    }
    console.log(name, rect.width, rect.height);
  };
  try {
    if (compact) {
      console.log("Checking corner markers");
      await checkCorners();
    }
    await win.loadURL(appPage());
    await run(`localStorage.setItem("agentes.desktop.locale",JSON.stringify("${compact ? "pt-BR" : "en"}"))`);
    await win.loadURL(appPage());
    await until("preload", "window.__dougbotElectron?.window==='pointer'");
    await run(media);
    contents.send(CHANNELS.event, {
      event: "pointer://open",
      payload: {
        mode: automatic ? "automatic" : "quick",
        display: { x: 0, y: 0, width, height: 540 },
        cursor: { x: 100, y: 330 },
      },
    });
    if (automatic) {
      await until(
        "automatic shortcut",
        process.platform === "darwin"
          ? "!!document.querySelector('.pt-automatic button[aria-label]')"
          : "document.querySelector('.pt-automatic button')?.getAttribute('aria-pressed')==='true'",
      );
      if (process.platform === "darwin") {
        assert.deepEqual(screens, [{ app: undefined, pins: [] }]);
        await capture("automatic-mac");
        await click(".pt-live__face");
        await until("floating logo", "!!document.querySelector('.pt-companion__logo[data-mic]')");
        await capture("floating-mac", ".pt-companion");
        await click(".pt-companion__logo");
        await until("resumed control", "!!document.querySelector('.pt-automatic button')");
        assert.equal(screens.length, 1);
        await click(".pt-automatic button");
        await until("closed Mac control", "window.qaTrack.readyState==='ended'");
        console.log("PASS automatic Mac control", process.platform);
        return;
      }
      assert.deepEqual(screens, [{ app: "Agenda", pins: [] }]);
      await capture("automatic-shortcut");
      for (const event of [
        { type: "session.speech.started" },
        { type: "session.input_transcript.delta", delta: "Clique em Pesquisar." },
      ])
        await run(
          `window.qaSocket.dispatchEvent(new MessageEvent('message',{data:${JSON.stringify(JSON.stringify(event))}}))`,
        );
      submitted = true;
      commandAt = performance.now() - 150;
      for (const event of [
        { type: "session.point.changed" },
        { type: "session.point.ready", app: "Agenda", approvalId: token },
      ])
        await run(
          `window.qaSocket.dispatchEvent(new MessageEvent('message',{data:${JSON.stringify(JSON.stringify(event))}}))`,
        );
      await until("automatic decision", "!!document.querySelector('.pt-action-notice')");
      assert.deepEqual(decisions, ["approve"]);
      await click(".pt-automatic button");
      await until(
        "stopped automatic",
        "document.querySelector('.pt-automatic button')?.getAttribute('aria-pressed')==='false'",
      );
      await click(".pt-live .pt-dock > button:last-child");
      await until("closed automatic", "window.qaTrack.readyState==='ended'");
      console.log("PASS automatic navigation", process.platform);
      return;
    }
    await until("compose", "!!document.querySelector('.pt-call')");
    assert.equal(await run("!!document.querySelector('.pt-layout')"), !compact);
    if (!compact) {
      await capture("quick", ".pt-panel");
      await click(".pt-layout");
      await until(
        "right edge",
        "document.querySelector('.pt-panel[data-side]')?.getBoundingClientRect().right===innerWidth-12",
      );
      await capture("side-empty", ".pt-panel");
      await run(
        `document.querySelector('.pt-input').dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,button:0}))`,
      );
      await wait(100);
      assert.equal(keyboardRequests, process.platform === "linux" ? 1 : 0);
      assert.deepEqual(
        nativeSidebar,
        await run(
          "(({x,y,width,height})=>({x,y,width,height}))(document.querySelector('.pt-panel').getBoundingClientRect())",
        ),
      );
    }
    await click(".pt-call");
    const power = "Number(document.querySelector('.ac-voice-halo')?.style.getPropertyValue('--voice-level'))";
    await until("audio", "window.nonSilent>2");
    const reduced = await run("matchMedia('(prefers-reduced-motion: reduce)').matches");
    if (!reduced) await until("wave", `${power}>0.1`);
    await capture("listening");
    assert.equal(nativeSidebar, null);
    const relay = (type: string, delta = "") =>
      run(
        `window.qaSocket.dispatchEvent(new MessageEvent('message',{data:${JSON.stringify(JSON.stringify({ type, delta }))}}))`,
      );
    await relay("session.input_transcript.delta", compact ? "Onde eu clico?" : "Where do I click?");
    await until("my caption", "!!document.querySelector('[data-speaker=me]')");
    await capture("question", ".pt-live");
    const captionWidth = await run("document.querySelector('.pt-live__caption').clientWidth");
    await relay("session.output_transcript.delta", compact ? "Na Agenda, " : "In Calendar, ");
    await until("agent caption", "!!document.querySelector('[data-speaker=agent]')");
    await relay(
      "session.output_transcript.delta",
      compact ? "abra a revisão do protótipo às 11h." : "open the prototype review at 11 AM.",
    );
    await until("continued caption", "document.querySelector('.pt-live__lines')?.textContent.endsWith('.')");
    await capture("answer", ".pt-live");
    await relay("session.output_transcript.delta", `${"x".repeat(240)} FIM`);
    await until("long caption", "document.querySelector('.pt-live__lines')?.textContent.endsWith(' FIM')");
    assert.equal(await run("document.querySelector('.pt-live__caption').clientWidth"), captionWidth);
    assert(
      await run(`(() => {
      const lines = document.querySelector('.pt-live__lines');
      return lines.scrollWidth <= lines.clientWidth + 1 &&
        lines.firstChild.clientHeight > lines.clientHeight &&
        Math.abs(lines.firstChild.getBoundingClientRect().bottom - lines.getBoundingClientRect().bottom) < 1;
    })()`),
      "latest caption words hidden",
    );
    await relay("session.speech.started");
    await until("interruption", "!document.querySelector('.pt-live__caption')");
    const shape = "document.querySelector('.pt-wave path')?.getAttribute('d')";
    const listeningShape = await run(shape);
    assert(listeningShape?.startsWith("M") && listeningShape.endsWith("Z"));
    assert(
      await run(`(() => {
        const face = document.querySelector('.pt-live__face').getBoundingClientRect();
        const wave = document.querySelector('.pt-wave path').getBoundingClientRect();
        return wave.width >= 30 && wave.left >= face.left + 1 && wave.right <= face.right - 1
          && wave.top >= face.top + 1 && wave.bottom <= face.bottom - 1;
      })()`),
      "wave clipped",
    );
    const muteStart = await run("performance.now()");
    await click(".pt-live button[aria-pressed=false]");
    await until("mute", "!window.qaTrack.enabled");
    await until("wave settled", `${power}===0`);
    const muteMs = (await run("performance.now()")) - muteStart;
    const mutedShape = await run(shape);
    await wait(250);
    const silent = await run("window.nonSilent");
    await wait(160);
    assert.equal(await run("window.nonSilent"), silent);
    assert.equal((await run(shape)) === listeningShape, reduced);
    const quietShape = await run(shape);
    assert.equal(mutedShape, quietShape, "a muted microphone left a moving contour");
    const playbackStart = await run(`(() => {
      const pcm = Int16Array.from({length:24000},(_,index)=>Math.round(1550*Math.sin(index*Math.PI*880/24000)));
      window.qaSocket.dispatchEvent(new MessageEvent('message',{data:pcm.buffer}));
      return performance.now();
    })()`);
    await until("reply while muted", "!!document.querySelector('.pt-live[data-speaking]')");
    if (!reduced) {
      await until("reply wave", `${power}>0.1 && ${shape}!==${JSON.stringify(quietShape)}`);
    }
    const playbackMs = (await run("performance.now()")) - playbackStart;
    if (reduced) assert.equal(await run(shape), quietShape);
    assert.equal(await run("window.qaTrack.enabled"), false);
    assert.equal(await run("window.nonSilent"), silent);
    const resumeStart = await run("performance.now()");
    await relay("session.speech.started");
    await click(".pt-live button[aria-pressed=true]");
    await until("unmute", `window.qaTrack.enabled && window.nonSilent>${silent}`);
    if (!reduced) await until("interruption wave", `${power}>0.8`);
    console.log(
      "voice timing",
      JSON.stringify({ muteMs, playbackMs, resumeMs: (await run("performance.now()")) - resumeStart, reduced }),
    );
    await click(".pt-live .pt-dock button[title]:not([aria-pressed])");
    await until("targeting", "!!document.querySelector('.pt-targeting')");
    for (const type of ["mousemove", "mousedown", "mouseup"]) {
      if (type === "mousedown") {
        await until("old hover", "document.querySelector('.pt-tag__app')?.textContent==='Old window'");
        replaced = true;
      }
      await run(
        `document.querySelector('.pt-targeting').dispatchEvent(new MouseEvent('${type}',{bubbles:true,clientX:100,clientY:330}))`,
      );
      await wait(130);
    }
    await click(".pt-context__preview");
    await until("current window", "document.querySelector('.pt-context')?.innerText.includes('Agenda')");
    assert(await run("!document.body.innerText.includes('Previous text')"));
    await capture("preview");
    assert.equal(screens.length, 0);
    await click(".pt-context > button:first-of-type");
    await until("focus", "!!document.querySelector('.pt-live__focus')");
    assert.deepEqual(screens, [{ app: "Agenda", pins: [] }]);
    await click(".pt-automatic button");
    await until("automatic on", "document.querySelector('.pt-automatic button').getAttribute('aria-pressed')==='true'");
    await capture("automatic");
    await click(".pt-automatic button");
    await relay("session.command.ambiguous", "Click Apply.");
    await until("clarification", "!!document.querySelector('.pt-live__delay button')");
    await capture("ambiguous", ".pt-live");
    await click(".pt-live__delay button:last-child");
    await until("dismissed hint", "!document.querySelector('.pt-live__delay')");
    await relay("session.command.ambiguous");
    await until("second hint", "!!document.querySelector('.pt-live__delay')");
    await relay("session.speech.started");
    await until("new utterance", "!document.querySelector('.pt-live__delay')");
    await relay("session.command.ambiguous", "Click Apply.");
    await until("new hint", "!!document.querySelector('.pt-live__delay')");
    await click(".pt-live__delay button");
    await until("blank retry", "document.querySelector('.pt-command textarea')?.value===''");
    assert(!submitted && !missedRequest && !transcriptions);
    await run(
      "document.querySelector('.pt-command textarea').dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',cancelable:true,bubbles:true}))",
    );
    await until("dismissed", "window.qaTrack.enabled && !document.querySelector('.pt-command,.pt-live__delay')");
    for (const point of [true, false]) {
      await relay("session.speech.started");
      await relay(
        "session.input_transcript.delta",
        compact ? "Aponte para o botão Aplicar-se e clicar. " : "Point to the Apply button and click.",
      );
      await relay("session.command.ambiguous", "Click Send.");
      await relay(
        "session.output_transcript.delta",
        compact ? "Quer que eu aponte ou clique?" : "Should I point or click?",
      );
      await until("suggestion", "!!document.querySelector('[data-suggestion] fieldset')");
      const label = compact ? "Aplicar" : "Apply";
      assert.equal(await run("document.querySelector('[data-suggestion] bdi').textContent"), label);
      assert(
        await run(`(() => {
        const group = document.querySelector('[data-suggestion] fieldset');
        const [left, right] = group.querySelectorAll('button');
        const color = button => getComputedStyle(button.querySelector('svg')).color;
        return color(left) !== color(right) && Math.abs(left.offsetWidth-right.offsetWidth) <= 1 &&
          Math.abs(right.getBoundingClientRect().right-group.getBoundingClientRect().right) <= 1;
      })()`),
        "unbalanced action buttons",
      );
      if (point) await capture("suggestion", ".pt-live");
      await click(`[data-suggestion] fieldset button:${point ? "first" : "last"}-of-type`);
      await until("review command", "!!document.querySelector('.pt-command textarea')");
      const prefix = compact ? (point ? "Aponte para " : "Clique em ") : point ? "Point to " : "Click ";
      assert.equal(await run("document.querySelector('.pt-command textarea').value"), prefix + label);
      assert.equal(await run("window.getSelection().toString()"), label);
      assert(!submitted && !missedRequest && !transcriptions);
      if (point) await capture("suggestion-review", ".pt-live");
      await run(
        "document.querySelector('.pt-command textarea').dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',cancelable:true,bubbles:true}))",
      );
      await until(
        "discarded suggestion",
        "window.qaTrack.enabled && !document.querySelector('.pt-command,.pt-live__delay')",
      );
    }
    if (compact) {
      await relay("session.speech.started");
      await run("window.qaGain.gain.value=0");
      await until("slow voice", "!!document.querySelector('.pt-live__delay button')");
      await capture("slow", ".pt-live");
      assert(
        await run(`(() => {
        const label = document.querySelector('.pt-live__delay [role=status]');
        return label.offsetHeight <= Math.ceil(parseFloat(getComputedStyle(label).lineHeight));
      })()`),
        "delay label wrapped",
      );
      await click(".pt-live__delay button");
      await until("manual command", "document.querySelector('.pt-command textarea')?.value===''");
      assert(!submitted && !missedRequest && !transcriptions);
      await run(
        "document.querySelector('.pt-command textarea').dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',cancelable:true,bubbles:true}))",
      );
      await run("window.qaGain.gain.value=1");
      await until("voice resumed", "window.qaTrack.enabled && !document.querySelector('.pt-command,.pt-live__delay')");
    }
    const press = async () => {
      await until("bolt", "!!document.querySelector('.pt-live .pt-dock button[aria-description]')");
      await run(`(()=>{
        const panel=document.querySelector('.pt-console');
        panel.setPointerCapture=()=>{};
        window.earlyTrack=null;
        window.downAt=performance.now();
        document.querySelector('.pt-live .pt-dock button[aria-description]').dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,isPrimary:true,pointerId:31}));
      })()`);
    };
    const release = (type: string) => run(`window.dispatchEvent(new PointerEvent('${type}',{pointerId:31}))`);
    await press();
    await until("early audio", "window.earlyTrack?.enabled && !window.qaTrack.enabled");
    const delay = await run("window.earlyAt-window.downAt");
    assert(delay < 280);
    await release("pointerup");
    await until(
      "tap discarded",
      "window.earlyTrack.readyState==='ended' && !!document.querySelector('.pt-command textarea')",
    );
    await run(
      "document.querySelector('.pt-command textarea').dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',cancelable:true,bubbles:true}))",
    );
    await until("resumed", "window.qaTrack.enabled");
    await press();
    await until("clone active", "window.earlyTrack?.enabled && !window.qaTrack.enabled");
    await wait(340);
    await release("pointercancel");
    await until("discarded", "window.earlyTrack.readyState==='ended' && window.qaTrack.enabled");
    await click(".pt-live button[aria-pressed=false]");
    await until("muted", "!window.qaTrack.enabled");
    await press();
    await release("pointerup");
    await until("muted tap", "!!document.querySelector('.pt-command textarea')");
    await run(
      "document.querySelector('.pt-command textarea').dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',cancelable:true,bubbles:true}))",
    );
    await until(
      "still muted",
      "!window.qaTrack.enabled && !window.earlyTrack && !window.draftTrack && !!document.querySelector('.pt-live .pt-dock button[aria-description]')",
    );
    await click(".pt-live button[aria-pressed=true]");
    await until("resume after tap", "window.qaTrack.enabled");
    assert.equal(transcriptions, 0);
    console.log("PASS quick audio start, tap, cancel and mute", delay);
    await click(".pt-live .pt-dock button[aria-description]");
    await until("command", "!!document.querySelector('.pt-command textarea')");
    assert.equal(
      await run("document.querySelector('.pt-command textarea').placeholder"),
      compact ? "Aponte para Aplicar" : "Point to Apply",
    );
    const typeCommand = (text: string) =>
      run(
        `(()=>{const field=document.querySelector('.pt-command textarea');Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value").set.call(field,${JSON.stringify(text)});field.dispatchEvent(new Event('input',{bubbles:true}))})()`,
      );
    await capture("choices");
    await click(".pt-command__starts button:first-child");
    assert.equal(
      await run("document.querySelector('.pt-command textarea').value"),
      compact ? "Aponte para " : "Point to ",
    );
    assert(await run("document.querySelector('.pt-command button[type=submit]').disabled"));
    await click(".pt-command__starts button:last-child");
    assert.equal(await run("document.querySelector('.pt-command textarea').value"), compact ? "Clique em " : "Click ");
    assert(!missedRequest && !submitted);
    assert(
      await run(
        `(()=>{const field=document.querySelector('.pt-command textarea');return document.activeElement===field && field.selectionStart===field.value.length && field.selectionEnd===field.value.length})()`,
      ),
    );
    await typeCommand(missing);
    await click(".pt-command button[type=submit]");
    await until(
      "finding",
      "!!document.querySelector('.pt-action-notice[data-status=finding]') && window.qaTrack.enabled",
    );
    assert(missedRequest);
    await run(
      `window.qaSocket.dispatchEvent(new MessageEvent('message',{data:JSON.stringify({type:'session.command.unavailable', requestId:${JSON.stringify(missedRequest)},text:'remote-label'})}))`,
    );
    await until("missing control", "!!document.querySelector('.pt-action-notice[data-status=unavailable]')");
    assert(await run("!document.querySelector('.pt-confirm') && !document.body.innerText.includes('remote-label')"));
    assert(!submitted && !decisions.length);
    await capture("unavailable");
    assert(
      await run(
        `(()=>{const label=document.querySelector(".pt-action-notice > span");return label.clientHeight <= parseFloat(getComputedStyle(label).lineHeight)+1})()`,
      ),
    );
    await click(".pt-action-notice button");
    await until(
      "retry",
      `document.querySelector('.pt-command textarea')?.value===${JSON.stringify(missing)} && !window.qaTrack.enabled`,
    );
    assert(!submitted && !decisions.length);
    assert.equal(
      await run(
        `(()=>{const field=document.querySelector('.pt-command textarea');return field.value.slice(field.selectionStart,field.selectionEnd)})()`,
      ),
      compact ? "Ausente" : "Missing",
    );
    await capture("edit");
    if (compact) {
      await click(".pt-command button[aria-pressed=false]");
      await until("recording", "!!document.querySelector('.pt-command__audio canvas') && !window.qaTrack.enabled");
      assert(await run("!document.querySelector('.pt-command button[type=submit]')"));
      if (!reduced)
        await until(
          "draft wave",
          "document.querySelector('.pt-command__audio canvas').getContext('2d').getImageData(0,0,720,22).data.some((byte,index)=>index%4===3 && byte>0)",
        );
      await wait(550);
      await capture("recording");
      await click(".pt-command button[aria-pressed=true]");
      await until(
        "draft",
        "document.querySelector('.pt-command textarea')?.value==='Clique em Aplicar.' && window.draftTrack.readyState==='ended' && !window.qaTrack.enabled",
      );
      await capture("draft");
      assert(!submitted);
    } else await typeCommand("Click Apply.");
    await click(".pt-command button[type=submit]");
    await until("confirmation", `document.querySelector('.pt-confirm__target>bdi')?.textContent==='${target.label}'`);
    console.log("card without push", { readMs: cardReadAt - commandAt, visibleMs: performance.now() - commandAt });
    await capture("approval");
    assert.equal(
      await run("document.querySelector('.pt-confirm button:first-of-type').innerText"),
      compact ? "Recusar" : "Refuse",
    );
    assert.equal(decisions.length, 0);
    await click(".pt-confirm button:first-of-type");
    await until("refusal", "!!document.querySelector('.pt-action-notice[data-status=refused]')");
    await capture("refused");
    assert(
      await run(
        "Array.from(document.querySelectorAll('.pt-live__focus bdi')).some(name=>name.textContent==='Agenda' && name.scrollWidth<=name.clientWidth+1)",
      ),
      "pinned app clipped",
    );
    await until("call resumed", "window.qaTrack.enabled");
    assert.deepEqual(decisions, ["refuse"]);
    await click(".pt-live__focus");
    await until("unpin", "!document.querySelector('.pt-live__focus')");
    await click(".pt-live .pt-dock button[title]:not([aria-pressed])");
    await until("new selection", "!!document.querySelector('.pt-targeting')");
    const note = {
      ...target,
      app: "Notas",
      role: "text",
      label: compact ? "Reunião às 14h" : "Meeting at 2pm",
      rect: { ...target.rect, x: 180 },
    };
    for (const item of [target, note]) {
      selection = item;
      for (const type of ["mousemove", "mousedown", "mouseup"]) {
        await run(
          `document.querySelector('.pt-targeting').dispatchEvent(new MouseEvent('${type}',{bubbles:true,clientX:${item.rect.x + 30},clientY:330,shiftKey:${item === target}}))`,
        );
        await wait(110);
      }
    }
    await click(".pt-context > button");
    await click(".pt-live__focus[data-shared]");
    await click(".pt-context--shared .pt-context__item:nth-child(2) .pt-context__preview");
    await until("review", `document.querySelector('.pt-context__text')?.textContent===${JSON.stringify(note.label)}`);
    await capture("shared");
    await click(".pt-context--shared .pt-context__item > .ac-btn");
    await until(
      "remaining selection",
      "document.querySelectorAll('.pt-context__item').length===1 && window.qaTrack.enabled",
    );
    await capture("remaining");
    assert(
      await run(
        "Array.from(document.querySelectorAll('.pt-live__focus[data-shared] bdi')).some(label => label.clientWidth > 0 && label.scrollWidth <= label.clientWidth)",
      ),
      "shared text label clipped",
    );
    await click(".pt-live__clear");
    await until("clear shared", "!document.querySelector('.pt-live__shared, .pt-context')");
    assert.deepEqual(
      screens.slice(1),
      [[], [target, note], [note], []].map((pins) => ({ app: undefined, pins })),
    );
    await click(".pt-live .pt-dock > button:last-child");
    await until("stopped", "window.qaTrack.readyState==='ended'");
    for (let attempt = 0; attempt < 50 && !ended; attempt++) await wait(20);
    assert.equal(ended, 1);
    if (!compact) {
      await until("restored sidebar", "!!document.querySelector('.pt-panel[data-side] .pt-input')");
      await run(
        `window.draftBox=document.querySelector('.pt-input');Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value").set.call(window.draftBox,${JSON.stringify(question)});window.draftBox.dispatchEvent(new Event('input',{bubbles:true}))`,
      );
      await click(".pt-layout");
      await until("float", "!document.querySelector('.pt-panel[data-side]')");
      await click(".pt-layout");
      assert(
        await run(
          `document.querySelector('.pt-panel[data-side] .pt-input')===window.draftBox && window.draftBox.value===${JSON.stringify(question)}`,
        ),
      );
      await click(".pt-send");
      await until("reply", "!!document.querySelector('.pt-response')");
      assert(await run(`document.querySelector('.pt-question')?.textContent===${JSON.stringify(question)}`));
      assert(
        await run(
          "document.querySelector('.pt-identity b').scrollWidth <= document.querySelector('.pt-identity b').clientWidth+1",
        ),
        "agent name clipped",
      );
      await capture("side-chat", ".pt-panel");
      if (process.platform === "darwin" && automatic) return;
      assert(nativeSidebar);
      await click(".pt-layout");
      await until("float chat", "!!document.querySelector('.pt-panel:not([data-side]) .pt-response')");
      await wait(50);
      assert.equal(nativeSidebar, null);
    }
    if (failure) throw failure;
    console.log("PASS", process.platform, process.arch, process.versions.electron, await run("window.framesSent"));
  } finally {
    win.destroy();
  }
}
void check().then(
  () => app.exit(0),
  (error) => {
    console.error(error);
    app.exit(1);
  },
);
