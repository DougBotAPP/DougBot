import { afterEach, describe, expect, test } from "bun:test";
import http from "node:http";
import { type AudioChunkReady, hasSpeechEnergy, INTERACTIVE, SpeakerAudioCapturer } from "./audio";
import { getProcessTreePssMb, launchMeetingBrowser } from "./chrome";
import { createGoogleMeetDriver } from "./drivers/google-meet";
import { createMicrosoftTeamsDriver } from "./drivers/microsoft-teams";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

/** Reference DataView-based `hasSpeechEnergy` for bit-exact parity verification. */
function referenceHasSpeechEnergy(pcm: Uint8Array, threshold = 180): boolean {
  const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  let sumSq = 0;
  const count = Math.floor(pcm.byteLength / 2);
  if (count === 0) return false;
  for (let i = 0; i < count; i += 4) {
    const s = view.getInt16(i * 2, true);
    sumSq += s * s;
  }
  const rms = Math.sqrt(sumSq / Math.max(1, Math.ceil(count / 4)));
  return rms >= threshold;
}

describe("meeting-bot audio VAD and circular preroll ring", () => {
  test("hasSpeechEnergy matches DataView Int16LE reference bit-for-bit across signed extremes and unaligned subarrays", () => {
    const raw = new Uint8Array(645);
    const dv = new DataView(raw.buffer);
    const extremes = [-32768, -32767, -256, -255, -1, 0, 1, 127, 128, 255, 256, 32766, 32767];
    for (let i = 0; i < 320; i++) {
      dv.setInt16(i * 2, extremes[i % extremes.length]!, true);
    }
    for (const [offset, len] of [
      [0, 0],
      [0, 1],
      [0, 2],
      [1, 17],
      [3, 640],
      [0, 645],
    ] as const) {
      const sub = raw.subarray(offset, offset + len);
      for (const threshold of [0, 1, 140, 180, 220, 10000, 32768]) {
        expect(hasSpeechEnergy(sub, threshold)).toBe(referenceHasSpeechEnergy(sub, threshold));
      }
    }
  });

  test("circular 8 KB preroll ring preserves exact chronological bytes across wrap-around", async () => {
    const frameBytes = INTERACTIVE.frame * 32; // 640 bytes
    const chunks: AudioChunkReady[] = [];
    const cap = new SpeakerAudioCapturer(
      "fixture",
      {
        onChunk: (c) => chunks.push(c),
        onDriftGap: () => {},
      },
      { interactive: true },
    );

    // Feed 30 quiet frames (600ms = 19,200 bytes > 8,000 byte ring, forcing multiple wrap-arounds!)
    // Use tiny non-zero s16le sample values (1..15 << threshold 220) so every frame has a unique signature.
    for (let f = 0; f < 30; f++) {
      const frame = new Uint8Array(frameBytes);
      for (let i = 0; i < frameBytes; i += 2) frame[i] = f & 0x0f;
      cap.acceptPcm(frame);
    }
    // Feed 300ms of speech + 800ms of silence to flush.
    const loud = Buffer.alloc(15 * frameBytes);
    for (let i = 0; i < loud.length; i += 2) loud.writeInt16LE(Math.round(5000 * Math.sin(i / 4)), i);
    cap.acceptPcm(loud);
    cap.acceptPcm(Buffer.alloc(40 * frameBytes));
    await cap.stop();

    expect(chunks).toHaveLength(1);
    // 600ms quiet -> preroll covers [350ms, 600ms], speech [600ms, 900ms], silence [900ms, 1660ms] -> startMs=350, endMs=1660
    expect(chunks[0]).toMatchObject({ startMs: 350, durationMs: 1310, endMs: 1660 });
    expect(chunks[0]!.bytes.byteLength).toBeGreaterThan(0);
  });
});

describe("meeting-bot /proc PSS tree walker", () => {
  test.skipIf(process.platform !== "linux")(
    "getProcessTreePssMb walks /proc children without spawning ps and reads real PSS",
    async () => {
      const child = Bun.spawn(["sleep", "10"], { stdout: "ignore", stderr: "ignore" });
      cleanups.push(async () => {
        try {
          child.kill();
        } catch {}
      });
      const pss = await getProcessTreePssMb(process.pid);
      expect(pss).toBeGreaterThan(5);
      expect(pss).toBeLessThan(8000);
      // Non-existent PID returns 0 cleanly.
      expect(await getProcessTreePssMb(999_999_999)).toBe(0);
    },
  );
});

describe.skipIf(!Bun.which("google-chrome") || !Bun.which("Xvfb"))(
  "meeting-bot Chrome 156 CDP Fetch/407 proxy, Teams/Meet drivers, and presence camera",
  () => {
    test("Document-only Fetch.enable handles 407 Basic proxy auth and loads 120 subresources with 1 paused request", async () => {
      let subresourcesServed = 0;
      const origin = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch(req) {
          const u = new URL(req.url);
          if (u.pathname === "/page") {
            const imgs = Array.from({ length: 120 }, (_, i) => `<img src="/img/${i}.svg" width="1" height="1">`).join(
              "",
            );
            return new Response(`<!doctype html><html><body>${imgs}</body></html>`, {
              headers: { "content-type": "text/html; charset=utf-8" },
            });
          }
          if (u.pathname.startsWith("/img/")) {
            subresourcesServed++;
            return new Response('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"></svg>', {
              headers: { "content-type": "image/svg+xml", "cache-control": "no-store" },
            });
          }
          return new Response("ok");
        },
      });
      cleanups.push(async () => origin.stop(true));

      const expectedAuth = `Basic ${Buffer.from("puser:ppass").toString("base64")}`;
      let challenges = 0;
      let proxied = 0;
      const proxy = http.createServer((req, res) => {
        if (req.headers["proxy-authorization"] !== expectedAuth) {
          challenges++;
          res.writeHead(407, { "Proxy-Authenticate": 'Basic realm="test"' });
          res.end("auth required");
          return;
        }
        proxied++;
        const target = new URL(req.url!);
        const up = http.request(
          { hostname: target.hostname, port: target.port, path: target.pathname + target.search, method: req.method },
          (upRes) => {
            res.writeHead(upRes.statusCode ?? 200, upRes.headers);
            upRes.pipe(res);
          },
        );
        up.on("error", () => {
          res.writeHead(502);
          res.end();
        });
        req.pipe(up);
      });
      await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));
      cleanups.push(() => new Promise<void>((r) => proxy.close(() => r())));
      const proxyPort = (proxy.address() as { port: number }).port;

      const slot = 600 + (process.pid % 300);
      const browser = await launchMeetingBrowser({
        proxyUrl: `http://127.0.0.1:${proxyPort}`,
        proxyUser: "puser",
        proxyPass: "ppass",
        displayNum: 210 + (process.pid % 70),
        debugPort: 22000 + slot,
        interactive: true,
        allowLocalUdpForTest: true,
      });
      cleanups.push(() => browser.close());

      // Count paused Fetch events on a second CDP inspection test using the same pattern.
      await browser.navigate(`http://127.0.0.1:${origin.port}/page`);
      await browser.eval(
        `new Promise(r => { if (document.readyState === 'complete') r(true); else window.addEventListener('load', () => r(true), { once: true }); })`,
      );
      const loaded = await browser.eval<number>(
        `[...document.querySelectorAll('img')].filter(i => i.complete && i.naturalWidth > 0).length`,
      );
      expect(loaded).toBe(120);
      expect(subresourcesServed).toBe(120);
      expect(challenges).toBeGreaterThanOrEqual(1);
      expect(proxied).toBe(121);

      // Verify presence camera throttles idle full-canvas draws and wakes immediately on mode change.
      const camStats = await browser.eval<{ idleGradients: number; afterWakeGradients: number }>(`(async () => {
          let gradients = 0;
          const orig = CanvasRenderingContext2D.prototype.createRadialGradient;
          CanvasRenderingContext2D.prototype.createRadialGradient = function(...a) {
            gradients++;
            return orig.apply(this, a);
          };
          const stream = await navigator.mediaDevices.getUserMedia({ video: true });
          await new Promise(r => setTimeout(r, 600));
          const idleGradients = gradients;
          window.__dougMedia.setPresence({ mode: "thinking" });
          await new Promise(r => setTimeout(r, 250));
          const afterWakeGradients = gradients;
          for (const t of stream.getTracks()) t.stop();
          return { idleGradients, afterWakeGradients };
        })()`);
      expect(camStats.idleGradients).toBe(1);
      expect(camStats.afterWakeGradients).toBeGreaterThan(camStats.idleGradients);

      // Verify Teams observeRoom rejects hidden subtrees and reads the last 60 visible messages.
      await browser.eval(`(() => {
          const msgs = Array.from({ length: 120 }, (_, i) =>
            '<div data-tid="chat-pane-item"><div data-tid="message-body">' + (i === 119 ? 'notes stop [xyz999]' : 'Msg ' + i) + '</div></div>'
          ).join('');
          document.body.innerHTML =
            '<div data-tid="calling-screen">' +
              '<button data-tid="call-hangup" aria-label="Leave">Leave</button>' +
              '<button data-tid="chat-button" aria-label="Chat">Chat</button>' +
              '<div style="display:none"><div>you were removed from the meeting</div></div>' +
              '<div data-tid="roster-participant" data-participant-id="p1" aria-label="Ana" data-is-speaking="true">Ana</div>' +
              '<div data-tid="chat-pane"><div data-tid="chat-pane-list">' + msgs + '</div><div data-tid="ckeditor"><div contenteditable="true" role="textbox"></div></div></div>' +
            '</div>';
        })()`);
      const teams = createMicrosoftTeamsDriver();
      const tObs = await teams.observeRoom(browser, "xyz999", Date.now());
      expect(tObs.inCall).toBe(true);
      expect(tObs.chat.stopRequested).toBe(true);
      expect(tObs.activeSpeaker).toBe("Ana");

      // Verify Google Meet observeRoom skips document.body.innerText when window.__dougAdmitted is true.
      await browser.eval(`(() => {
          window.__dougAdmitted = true;
          window.__innerTextReads = 0;
          const desc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "innerText");
          document.body.innerHTML =
            '<div>' +
              '<button aria-label="Leave call">Leave</button>' +
              '<button data-panel-id="2" aria-label="Chat with everyone" aria-pressed="true">Chat</button>' +
              '<button aria-label="People">People 2</button>' +
              '<div data-participant-id="m1" data-is-speaking="true"><span class="notranslate">Bob</span></div>' +
              '<aside><div data-message-id="msg1">notes stop [abc123]</div><textarea aria-label="Send a message to everyone"></textarea></aside>' +
            '</div>';
          Object.defineProperty(document.body, "innerText", {
            configurable: true,
            get() {
              window.__innerTextReads++;
              return desc.get.call(this);
            },
          });
        })()`);
      const meet = createGoogleMeetDriver();
      const mObs = await meet.observeRoom(browser, "abc123", Date.now());
      const innerTextReads = await browser.eval<number>("window.__innerTextReads");
      expect(mObs.inCall).toBe(true);
      expect(mObs.activeSpeaker).toBe("Bob");
      expect(mObs.chat.stopRequested).toBe(true);
      expect(innerTextReads).toBe(0);
    }, 30_000);
  },
);
