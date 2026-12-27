import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { type BrowserHandle, launchMeetingBrowser } from "./chrome";
import { createGoogleMeetDriver, MEET_TIMINGS, type MeetTimings } from "./drivers/google-meet";
import type { DriverJoinInput } from "./drivers/types";
import { type MeetPage, meetPage } from "./fixtures/meet-page";

const input: DriverJoinInput = {
  meetingUrl: "https://meet.google.com/abc-defg-hij",
  displayName: "DougBot Notes",
  transparencyNotice: "DougBot Notes entrou para transcrever esta reunião. Para encerrar, envie: notes stop [a1b2c3]",
  sessionCode: "a1b2c3",
  lobbyTimeoutSec: 2,
  useLogoCamera: true,
};

const timings: MeetTimings = {
  prejoinMs: 1200,
  pollMs: 20,
  signInMs: 700,
  settleMs: 80,
  refusalRetryDelaysMs: [60, 100],
  throttledRetryDelaysMs: [80],
  chatMs: 600,
  confirmMs: 500,
  noticeTries: 2,
  leaveMs: 2000,
  sendErrorMs: 120,
};
const driver = createGoogleMeetDriver(timings);

describe.skipIf(!Bun.which("google-chrome") || !Bun.which("Xvfb"))("Google Meet guest in Chrome", () => {
  let browser: BrowserHandle;
  let page: (attempt: number) => MeetPage;
  let visits: number;
  let states: string[];
  let joinedAt: number;

  beforeAll(async () => {
    const slot = process.pid % 10000;
    browser = await launchMeetingBrowser({
      proxyUrl: "http://127.0.0.1:1",
      proxyUser: "u",
      proxyPass: "p",
      displayNum: 200 + slot,
      debugPort: 20000 + slot,
      interactive: true,
      fixturePages(url) {
        if (url.split("?")[0] === input.meetingUrl) return meetPage(page(++visits));
        if (url === "https://accounts.google.com/") return "<!doctype html><body>Sign in</body>";
        if (url === "https://accounts.google.com/through")
          return `<!doctype html><body><script>setTimeout(() => location.replace("${input.meetingUrl}"), 250)</script></body>`;
        if (url === "https://consent.google.com/m")
          return `<!doctype html><body><button onclick='location.replace("${input.meetingUrl}")'>Reject all</button></body>`;
        return null;
      },
    });
  }, 20_000);
  afterAll(async () => {
    await browser?.close();
  });

  async function join(
    scenario: MeetPage | ((attempt: number) => MeetPage) = {},
    options: Partial<DriverJoinInput> = {},
    cancelled = () => false,
  ) {
    page = typeof scenario === "function" ? scenario : () => scenario;
    visits = 0;
    states = [];
    const result = await driver.joinAndWaitLobby(
      browser,
      { ...input, ...options },
      (state) => states.push(state),
      cancelled,
    );
    joinedAt = Date.now();
    return result;
  }

  const post = () => driver.postAndConfirmNotice(browser, input.transparencyNotice, input.sessionCode);
  const observe = () => driver.observeRoom(browser, input.sessionCode, joinedAt);
  const state = () => browser.eval("window.meet.state");

  async function admitted(scenario: MeetPage = {}) {
    expect(await join(scenario)).toEqual({ ok: true });
    expect(await state()).toMatchObject({
      admitted: true,
      name: input.displayName,
      microphone: false,
      camera: true,
      wrongClicks: [],
    });
    expect(states.at(-1)).toBe("gating");
  }

  async function postedOnce() {
    const result = await post();
    expect(await state()).toMatchObject({
      wrongClicks: [],
      attempts: [input.transparencyNotice],
      sent: [input.transparencyNotice],
    });
    expect(result).toEqual({ ok: true });
    expect(await browser.eval(`document.querySelector("#g-recaptcha-response").value`)).toBe("");
    expect(await browser.eval(`document.querySelector("aside textarea").value`)).toBe("");
  }

  for (const presentation of ["direct", "menu"] as const)
    test(`in-call mic, repost and presentation via ${presentation}`, async () => {
      await admitted({ presentation });
      await postedOnce();
      expect(await driver.setMicrophone(browser, true)).toBe(true);
      expect(
        await driver.postAndConfirmNotice(browser, input.transparencyNotice, input.sessionCode, { keepMicOpen: true }),
      ).toEqual({ ok: true });
      expect((await driver.observeMedia(browser)).micEnabled).toBe(true);
      await browser.eval('__dougMedia.startSpeech("active",24000)');
      expect(await post()).toEqual({ ok: true });
      expect((await driver.observeMedia(browser)).micEnabled).toBe(true);
      await browser.eval('__dougMedia.stopSpeech("active");meet.organizerMute()');
      expect((await driver.observeMedia(browser)).micEnabled).toBe(false);
      expect(await browser.eval('__dougMedia.armScreen("deck")')).toBe(true);
      expect(await driver.startPresentation(browser, "deck")).toBe(true);
      expect((await driver.observeMedia(browser)).presenting).toBe(true);
      if (presentation === "menu") await browser.eval("meet.takeover()");
      else await browser.eval('__dougMedia.stopScreen("deck")');
      expect((await driver.observeMedia(browser)).presenting).toBe(false);
      await driver.stopPresentation(browser, "deck");
      expect(await browser.eval(`!!document.querySelector("[aria-label='Present now']")`)).toBe(true);
      expect(await state()).toMatchObject({ wrongClicks: [] });
    });

  test("media calls stay in their original document and sign-in pages never receive the bus", async () => {
    await admitted();
    const before = (await driver.observeMedia(browser)).documentId;
    const pending = browser
      .callOnPage("async function(){await new Promise(r=>setTimeout(r,1500));return true;}", [])
      .catch(() => false);
    await browser.reload();
    expect(await pending).toBe(false);
    const until = Date.now() + 2000;
    let after = before;
    while (Date.now() < until && after === before) {
      await Bun.sleep(40);
      after = await driver.observeMedia(browser).then(
        (s) => s.documentId,
        () => before,
      );
    }
    expect(after).toBeTruthy();
    expect(after).not.toBe(before);
    expect(await browser.eval("window.__dougMedia.getState().presenting")).toBe(false);
    await join({ onLoad: "signin" });
    expect(await browser.eval("location.hostname")).toBe("accounts.google.com");
    expect(await browser.eval("typeof window.__dougMedia")).toBe("undefined");
  });

  test("waits for a slow guest form and mutes the mic before asking", async () => {
    expect(MEET_TIMINGS.prejoinMs).toBeGreaterThan(8000);
    await admitted({ formMs: 400, micOn: true });
  });

  test("asks for the English page and waits for delayed send errors by default", async () => {
    expect(MEET_TIMINGS.sendErrorMs).toBeGreaterThanOrEqual(3000);
    await admitted();
    expect(await browser.eval("new URL(location.href).searchParams.get('hl')")).toBe("en");
  });

  for (const account of ["asks", "joins"] as const) {
    test(`signed in to its own account, where the room ${account}`, async () => {
      expect(await join({ account })).toEqual({ ok: true });
      expect(await state()).toMatchObject({ admitted: true, name: "Account", microphone: false, wrongClicks: [] });
      await postedOnce();
    });
  }

  for (const scenario of [{ onLoad: "blocked" }, { reply: "blocked" }] as const) {
    test(`a server whose guests were just turned down knocks once: ${JSON.stringify(scenario)}`, async () => {
      expect(await join(scenario, { knockOnce: true })).toEqual({ ok: false, reason: "bot_blocked" });
      expect(visits).toBe(1);
    });
  }

  for (const guestPrompt of ["beforeName", "withName"] as const) {
    test(`Continue as guest with an arrow icon ${guestPrompt}`, async () => {
      await admitted({ guestPrompt });
    });
  }

  test("turns off the camera when the logo is unavailable", async () => {
    expect(await join({}, { useLogoCamera: false })).toEqual({ ok: true });
    expect(await state()).toMatchObject({ microphone: false, camera: false });
  });

  for (const language of ["en", "pt", "es", "fr"] as const) {
    test(`immediate admission, notice, chat and exit in ${language}`, async () => {
      await admitted({ language });
      await postedOnce();
      expect(await observe()).toMatchObject({ inCall: true, chat: { chatReadable: true, stopRequested: false } });
      await driver.leaveCall(browser);
      expect(await state()).toMatchObject({ admitted: false });
    });
  }

  for (const waitingText of [
    "Asking to be let in...",
    "You'll join the call when someone lets you in",
    "Please wait until a meeting host brings you into the call",
  ]) {
    test(`Leave call and Chat with everyone are both present while waiting: ${waitingText}`, async () => {
      await admitted({ waitingText, lobbyMs: 500 });
      expect(states).toEqual(["joining", "in_lobby", "gating"]);
      expect(visits).toBe(1);
    });
  }

  for (const joinNotice of ["beforeLobby", "afterLobby"] as const) {
    test(`accepts the note-taking dialog ${joinNotice} and waits for admission`, async () => {
      await admitted({ joinNotice, lobbyMs: 250 });
      expect(states).toEqual(["joining", "in_lobby", "gating"]);
      expect(visits).toBe(1);
    }, 8000);
  }

  test("a one-on-one room counts the bot but lists only the other participant", async () => {
    await admitted();
    const room = await observe();
    expect(room.totalCount).toBe(2);
    expect(room.participants).toEqual([{ id: "spaces/x/devices/406", name: "Host" }]);
  });

  test("when everyone leaves, the bot alone counts as one", async () => {
    await admitted();
    await browser.eval(
      `document.querySelector('[data-participant-id="spaces/x/devices/406"]').remove(); meet.people.textContent = "1"`,
    );
    const room = await observe();
    expect(room.inCall).toBe(true);
    expect(room.totalCount).toBe(1);
    expect(room.participants ?? []).toEqual([]);
  });

  test("People counts attendees whose tiles are off screen", async () => {
    await admitted();
    await browser.eval('meet.people.textContent = "12"');
    expect((await observe()).totalCount).toBe(12);
    await browser.eval('meet.people.textContent = "1"');
    expect((await observe()).totalCount).toBe(2);
  });

  for (const [scenario, reason] of [
    [{ reply: "deny", lobbyMs: 220 }, "denied"],
    [{ reply: "noAnswer", lobbyMs: 220 }, "lobby_timeout"],
    [{ reply: "pending" }, "lobby_timeout"],
    [{ onLoad: "captcha" }, "captcha"],
    [{ onLoad: "signin" }, "signin_required"],
    [{ onLoad: "inPageSignin" }, "signin_required"],
    [{ onLoad: "callError" }, "network"],
    [{ onLoad: "unknown" }, "platform_changed"],
  ] as const) {
    test(`${JSON.stringify(scenario)} ends with ${reason} without retrying or gating`, async () => {
      expect(await join(scenario, { lobbyTimeoutSec: 1 })).toMatchObject({ ok: false, reason });
      expect(states).not.toContain("gating");
      expect(visits).toBe(1);
    });
  }

  test("Google's sign-in page passed through on the way to the call is no refusal", async () => {
    expect(await join((visit) => (visit === 1 ? { onLoad: "through" } : { account: "asks" }))).toEqual({ ok: true });
    expect(visits).toBe(2);
  });

  test("Google consent bounce, pre-join device modal, Switch here re-entry, and localized recording modal all join cleanly", async () => {
    // 1. consent.google.com interstitial -> dismissed -> returns to Meet -> joins!
    expect(await join((visit) => (visit === 1 ? { onLoad: "consent" } : { account: "joins" }))).toEqual({ ok: true });
    expect(visits).toBe(2);

    // 2. "Continue without microphone and camera" modal shown before prejoin form -> dismissed while loading!
    expect(await join({ prejoinModal: true })).toEqual({ ok: true });
    expect(await state()).toMatchObject({ admitted: true, name: input.displayName });

    // 3. Re-entry with "Switch here" + localized Portuguese recording notice ("Participar agora").
    expect(await join({ account: "switchHere", joinNotice: "ptRecording" })).toEqual({ ok: true });
    expect(await state()).toMatchObject({ admitted: true, name: "Account" });
  });

  test("leaving ends only once the page is out of the call", async () => {
    await admitted({ leaveMs: 400 });
    await driver.leaveCall(browser);
    expect(await browser.eval("document.body.innerText")).toContain("You left the meeting");
  });

  test("cancellation during the wait never opens the gate", async () => {
    expect(await join({ reply: "pending" }, {}, () => states.includes("in_lobby"))).toEqual({
      ok: false,
      reason: "denied",
    });
    expect(states).toEqual(["joining", "in_lobby"]);
    expect(visits).toBe(1);
  });

  test("does not schedule another attempt beyond the lobby deadline", async () => {
    const driver = createGoogleMeetDriver({ ...timings, throttledRetryDelaysMs: [2000] });
    visits = 0;
    page = () => ({ onLoad: "blocked" });
    expect(
      await driver.joinAndWaitLobby(
        browser,
        { ...input, lobbyTimeoutSec: 1 },
        () => {},
        () => false,
      ),
    ).toEqual({ ok: false, reason: "bot_blocked" });
    expect(visits).toBe(1);
  });

  test("Google refuses once and a fresh attempt reaches the room", async () => {
    expect(await join((attempt) => ({ reply: attempt === 1 ? "blocked" : "admit" }))).toEqual({ ok: true });
    expect(visits).toBe(2);
    expect(await state()).toMatchObject({ admitted: true, name: input.displayName });
  });

  for (const scenario of [{ onLoad: "blocked" }, { reply: "blocked" }] as const) {
    test(`Google refusal ${JSON.stringify(scenario)} exhausts only the configured retries`, async () => {
      expect(await join(scenario)).toEqual({ ok: false, reason: "bot_blocked" });
      expect(visits).toBe(
        1 + ("onLoad" in scenario ? timings.throttledRetryDelaysMs : timings.refusalRetryDelaysMs).length,
      );
      expect(states).not.toContain("gating");
    });
  }

  for (const scenario of [{ chatMs: 280 }, { noticeMs: 300 }, { dialog: true }] as const) {
    test(`posts once despite ${JSON.stringify(scenario)}`, async () => {
      await admitted(scenario);
      // The worker seeds its roster before the gate. Chat may still be opening when the notice is ready.
      await observe();
      await postedOnce();
    });
  }

  for (const chat of ["absent", "disabled"] as const) {
    test(`${chat} chat is unreadable even with reCAPTCHA in the DOM`, async () => {
      await admitted({ chat });
      expect(await post()).toEqual({ ok: false, reason: "chat_closed" });
      if (chat === "disabled")
        expect(await browser.eval('document.querySelector("aside textarea").disabled')).toBe(true);
      expect((await observe()).chat.chatReadable).toBe(false);
      expect(await state()).toMatchObject({ wrongClicks: [], attempts: [] });
    });
  }

  test("a failed send may be retried", async () => {
    await admitted({ send: "failOnce" });
    expect(await post()).toEqual({ ok: true });
    expect(await state()).toMatchObject({
      wrongClicks: [],
      attempts: [input.transparencyNotice, input.transparencyNotice],
      sent: [input.transparencyNotice],
    });
  });

  for (const send of ["keepDraft", "noEcho", "lateError", "immediateError", "unrelated"] as const) {
    test(`${send} cannot confirm delivery`, async () => {
      await admitted({ send });
      expect(await post()).toEqual({ ok: false, reason: "notice_unconfirmed" });
      expect(await state()).toMatchObject({
        wrongClicks: [],
        attempts: expect.arrayContaining([input.transparencyNotice]),
        sent: [],
      });
    });
  }

  test("a late arrival gets a fresh notice even when the panel was closed", async () => {
    await admitted();
    await postedOnce();
    const before = await observe();
    await browser.eval('meet.addParticipant("Guest")');
    expect((await observe()).totalCount).toBe(before.totalCount + 1);
    await browser.eval(`document.querySelector('[data-panel-id="2"]').click()`);
    expect(await browser.eval('document.querySelector("aside") === null')).toBe(true);
    // A real repost comes at least a minute later. Allow the initial panel click's cooldown here.
    const repost = createGoogleMeetDriver({ ...timings, chatMs: 4000 });
    expect(await repost.postAndConfirmNotice(browser, input.transparencyNotice, input.sessionCode)).toEqual({
      ok: true,
    });
    expect(await state()).toMatchObject({
      wrongClicks: [],
      attempts: [input.transparencyNotice, input.transparencyNotice],
      sent: [input.transparencyNotice, input.transparencyNotice],
    });
  }, 8000);

  test("a previous notice with the same code cannot confirm a lost repost", async () => {
    await admitted();
    await postedOnce();
    await browser.eval('meet.scenario.send = "noEcho"');
    expect(await post()).toEqual({ ok: false, reason: "notice_unconfirmed" });
    expect(await state()).toMatchObject({ sent: [input.transparencyNotice] });
  });

  test("notes stop in a chat line (bare or code-qualified) stops the meeting, the notice itself does not", async () => {
    await admitted();
    await postedOnce();
    await browser.eval('meet.message("please notes stop now")');
    expect((await observe()).chat.stopRequested).toBe(false);
    await browser.eval(`meet.message("notes stop [${input.sessionCode}]")`);
    expect((await observe()).chat.stopRequested).toBe(true);
  });

  test("own presentation tile is excluded from participant count and speaker roster", async () => {
    await admitted();
    await postedOnce();
    await browser.eval(`(() => {
      for (const el of document.querySelectorAll("[data-participant-id]")) {
        if (!el.querySelector("button[aria-label='Backgrounds and effects']")) el.remove();
      }
      meet.people.textContent = "1";
      for (const [id, text] of [
        ["pres-en", "You are presenting"],
        ["pres-pt", "Você está apresentando"],
        ["pres-comma", "You, presenting"],
      ]) {
        const pres = document.createElement("div");
        pres.setAttribute("data-participant-id", id);
        pres.innerHTML = '<span class="notranslate">' + text + '</span>';
        document.body.appendChild(pres);
      }
    })()`);
    const snap = await observe();
    expect(snap.participants).toBeNull();
    expect(snap.totalCount).toBe(1);
  });

  test("localized ES/FR microphone and presentation controls work without data-is-muted", async () => {
    await admitted();
    // Spanish mic without data-is-muted attribute
    await browser.eval(`(() => {
      const m = document.querySelector('[data-is-muted]');
      if (m) {
        m.removeAttribute('data-is-muted');
        m.setAttribute('aria-label', 'Activar micrófono');
        m.onclick = () => {
          const on = m.getAttribute('aria-label') === 'Activar micrófono';
          m.setAttribute('aria-label', on ? 'Desactivar micrófono' : 'Activar micrófono');
        };
      }
    })()`);
    expect((await driver.observeMedia(browser)).micEnabled).toBe(false);
    expect(await driver.setMicrophone(browser, true)).toBe(true);
    expect((await driver.observeMedia(browser)).micEnabled).toBe(true);
    expect(await driver.setMicrophone(browser, false)).toBe(true);
    expect((await driver.observeMedia(browser)).micEnabled).toBe(false);
    // French presentation button + picker + stop
    await browser.eval(`(() => {
      const s = [...document.querySelectorAll('button')].find(b => /present now|share/i.test(b.getAttribute('aria-label') || b.innerText));
      if (s) {
        s.setAttribute('aria-label', 'Présenter maintenant');
        s.textContent = 'Présenter maintenant';
        s.onclick = () => {
          const pick = document.createElement('button');
          pick.setAttribute('role', 'menuitem');
          pick.textContent = 'Tout votre écran';
          pick.onclick = async () => {
            pick.remove();
            await navigator.mediaDevices.getDisplayMedia({ video: true });
            s.style.display = 'none';
            const stop = document.createElement('button');
            stop.id = 'fr-stop';
            stop.textContent = 'Arrêter de présenter';
            stop.onclick = () => {
              stop.remove();
              s.style.display = '';
              window.__dougMedia.stopScreen('fr-share');
            };
            document.body.appendChild(stop);
          };
          document.body.appendChild(pick);
        };
      }
    })()`);
    expect(await browser.eval('window.__dougMedia.armScreen("fr-share")')).toBe(true);
    expect(await driver.startPresentation(browser, "fr-share")).toBe(true);
    expect((await driver.observeMedia(browser)).presenting).toBe(true);
    expect(await driver.stopPresentation(browser, "fr-share")).toBe(true);
    expect((await driver.observeMedia(browser)).presenting).toBe(false);
  }, 10_000);

  test("a participant's display name is not a stop command", async () => {
    await admitted();
    await postedOnce();
    await browser.eval('meet.addParticipant("notes stop")');
    expect((await observe()).chat.stopRequested).toBe(false);
  });

  test("quoting the waiting room in chat cannot end the call", async () => {
    await admitted();
    await postedOnce();
    await browser.eval('meet.message("Asking to be let in...")');
    expect((await observe()).inCall).toBe(true);
  });

  test("a feedback field cannot take the place of chat", async () => {
    await admitted({ chat: "absent" });
    await browser.eval(
      `document.body.insertAdjacentHTML("beforeend", '<textarea aria-label="Share feedback"></textarea>')`,
    );
    expect((await observe()).chat.chatReadable).toBe(false);
    expect(await post()).toEqual({ ok: false, reason: "chat_closed" });
  });

  test("removal ends observation even though the hidden textarea stays", async () => {
    await admitted();
    expect((await observe()).inCall).toBe(true);
    await browser.eval("meet.remove()");
    expect(await observe()).toMatchObject({ inCall: false, chat: { chatReadable: false } });
  });
});
