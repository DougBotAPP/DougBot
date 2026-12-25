import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { type BrowserHandle, launchMeetingBrowser } from "./chrome";
import { createMicrosoftTeamsDriver, microsoftTeamsDriver, TEAMS_TIMINGS } from "./drivers/microsoft-teams";

interface TeamsScenario {
  /** Show "Continue on this browser" launcher first before pre-join. */
  launcher?: boolean;
  /** Delay (ms) before pre-join display-name input mounts. */
  prejoinDelayMs?: number;
  /** Lobby text variant. */
  lobbyText?: string;
  /** What happens after clicking Join now. */
  lobbyOutcome: "admit" | "denied" | "no_answer_banner" | "hang_forever";
  /** Delay (ms) in the lobby before lobbyOutcome fires. */
  lobbyDelayMs?: number;
  /** Delay (ms) after entering the call before the chat button mounts. */
  chatButtonDelayMs?: number;
  /** Delay (ms) after clicking the chat button before CKEditor mounts. */
  chatEditorDelayMs?: number;
  /** Chat disabled mode: banner in pane, disabled button, or normal enabled chat. */
  chatDisabled?: "banner" | "disabled_button" | false;
  /** Delay (ms) between Send click and clearing editor + showing message outside editor. */
  confirmDelayMs?: number;
  /** Clear editor immediately on Send click, then render message after confirmDelayMs. */
  clearEditorImmediately?: boolean;
  /** Never render message outside editor (stays stuck in editor). */
  neverConfirm?: boolean;
}

function buildTeamsFixtureHtml(scenario: TeamsScenario): string {
  const cfg = JSON.stringify(scenario);
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Microsoft Teams Fixture</title>
  <style>
    body { font-family: sans-serif; margin: 0; padding: 16px; }
    .hidden { display: none; }
    .btn { padding: 6px 12px; margin: 4px; display: inline-block; }
    [contenteditable="true"] { min-height: 24px; min-width: 240px; border: 1px solid #888; padding: 4px; }
    [data-tid="chat-pane"] { border: 1px solid #ccc; padding: 8px; margin-top: 8px; width: 340px; }
  </style>
</head>
<body>
  <!-- Decoys that previously broke the driver: hidden textarea, unrelated contenteditable, unrelated Retry/denied copy -->
  <textarea id="g-recaptcha-response" style="display:none"></textarea>
  <div id="decoys">
    <div id="meeting-meta">Meeting: Denied claims — if you can't join, check audio. Video quality low — Retry.</div>
    <button type="button" class="btn" aria-label="Leave feedback" id="decoy-leave-feedback">Leave feedback</button>
    <div contenteditable="true" aria-label="Meeting notes" id="decoy-notes">Shared notes</div>
  </div>
  <div id="app"></div>

  <script>
    const cfg = ${cfg};
    const app = document.getElementById("app");
    window.__metrics = {
      joinClicks: 0,
      chatButtonClicks: 0,
      sendClicks: 0,
      reactionClicks: 0,
      leaveClicks: 0,
      displayName: "",
      micChecked: true,
      camChecked: false,
      postedMessages: [],
      phase: "boot",
    };

    function el(tag, attrs, text) {
      const node = document.createElement(tag);
      for (const [k, v] of Object.entries(attrs || {})) {
        if (k === "disabled" && v) node.disabled = true;
        else if (v !== false && v !== null && v !== undefined) node.setAttribute(k, String(v));
      }
      if (text !== undefined) node.textContent = text;
      return node;
    }

    function renderLauncher() {
      window.__metrics.phase = "launcher";
      app.innerHTML = "";
      const btn = el("button", { class: "btn", "data-tid": "joinOnWeb" }, "Continue on this browser");
      btn.addEventListener("click", () => {
        setTimeout(renderPrejoin, cfg.prejoinDelayMs || 30);
      });
      app.appendChild(btn);
    }

    function renderPrejoin() {
      window.__metrics.phase = "prejoin";
      app.innerHTML = "";
      const wrap = el("div", { "data-tid": "prejoin-screen" });

      const mic = el("button", {
        class: "btn",
        role: "switch",
        "data-tid": "toggle-mute",
        "aria-label": "Microphone",
        "aria-checked": "true",
      }, "Mic");
      mic.addEventListener("click", () => {
        window.__metrics.micChecked = !window.__metrics.micChecked;
        mic.setAttribute("aria-checked", String(window.__metrics.micChecked));
      });

      const cam = el("button", {
        class: "btn",
        role: "switch",
        "data-tid": "toggle-video",
        "aria-label": "Camera",
        "aria-checked": "false",
      }, "Cam");
      cam.addEventListener("click", () => {
        window.__metrics.camChecked = !window.__metrics.camChecked;
        cam.setAttribute("aria-checked", String(window.__metrics.camChecked));
      });

      const inp = el("input", {
        type: "text",
        "data-tid": "prejoin-display-name-input",
        placeholder: "Type your name",
      });
      const joinBtn = el("button", {
        class: "btn",
        "data-tid": "prejoin-join-button",
        disabled: true,
      }, "Join now");

      inp.addEventListener("input", () => {
        window.__metrics.displayName = inp.value;
        joinBtn.disabled = inp.value.trim().length === 0;
      });
      joinBtn.addEventListener("click", () => {
        window.__metrics.joinClicks++;
        renderLobby();
      });

      wrap.append(mic, cam, inp, joinBtn);
      app.appendChild(wrap);
    }

    function renderLobby() {
      window.__metrics.phase = "lobby";
      app.innerHTML = "";
      const lobby = el("div", { "data-tid": "lobby-screen" });
      lobby.appendChild(
        el("p", {}, cfg.lobbyText || "Someone will let you in shortly. When the meeting starts, we'll let people know you're waiting."),
      );
      // Real Teams lobby renders a Leave button!
      const leaveBtn = el("button", {
        class: "btn",
        "data-tid": "call-hangup",
        "aria-label": "Leave",
      }, "Leave");
      leaveBtn.addEventListener("click", () => { window.__metrics.leaveClicks++; });
      lobby.appendChild(leaveBtn);
      app.appendChild(lobby);

      const delay = cfg.lobbyDelayMs ?? 150;
      if (cfg.lobbyOutcome === "admit") {
        setTimeout(renderCall, delay);
      } else if (cfg.lobbyOutcome === "denied") {
        setTimeout(() => {
          window.__metrics.phase = "denied";
          app.innerHTML = '<div data-tid="lobby-denied"><h2>Sorry, but you were denied access to the meeting.</h2></div>';
        }, delay);
      } else if (cfg.lobbyOutcome === "no_answer_banner") {
        setTimeout(() => {
          window.__metrics.phase = "no_answer";
          app.innerHTML = '<div data-tid="lobby-timeout"><h2>Sorry, no one let you in.</h2></div>';
        }, delay);
      }
    }

    function renderCall() {
      window.__metrics.phase = "in_call";
      app.innerHTML = "";
      const screen = el("div", { "data-tid": "calling-screen" });

      const toolbar = el("div", { "data-tid": "calling-toolbar" });
      const peopleBtn = el("button", {
        class: "btn",
        "data-tid": "roster-button",
        "aria-label": "People",
      }, "People");
      const reactBtn = el("button", {
        class: "btn",
        "data-tid": "reactions-button",
        "aria-label": "Send a reaction",
      }, "Send a reaction");
      reactBtn.addEventListener("click", () => { window.__metrics.reactionClicks++; });

      const hangupBtn = el("button", {
        class: "btn",
        "data-tid": "call-hangup",
        "aria-label": "Leave",
      }, "Leave");
      hangupBtn.addEventListener("click", () => { window.__metrics.leaveClicks++; });

      const mic = el("button",{id:"microphone-button","data-tid":"toggle-mute","aria-label":"Unmute"});
      mic.onclick=()=>{
        window.__metrics.micChecked=!window.__metrics.micChecked;
        mic.ariaLabel=window.__metrics.micChecked?"Mute":"Unmute";
      };
      const share = el("button",{"data-tid":"share-button","aria-label":"Share"});
      let display;
      share.onclick=()=>{
        if (display) {
          display.getTracks().forEach(t=>t.stop());
          display=null;
          share.ariaLabel="Share";
          return;
        }
        const screen=el("button",{"data-tid":"share-screen"},"Screen");
        screen.onclick=async()=>{
          screen.remove();
          display=await navigator.mediaDevices.getDisplayMedia();
          share.ariaLabel="Stop sharing";
        };
        toolbar.append(screen);
      };
      toolbar.append(peopleBtn, reactBtn, hangupBtn,mic,share);

      const stage = el("div", { "data-tid": "call-stage" });
      const p1 = el("div", {
        "data-tid": "roster-participant",
        "data-participant-id": "p-host",
        "aria-label": "Host Person",
      }, "Host Person");
      stage.appendChild(p1);

      const chatHost = el("div", { id: "chat-host" });
      screen.append(toolbar, stage, chatHost);
      app.appendChild(screen);

      const mountChatBtn = () => {
        const chatBtn = el("button", {
          class: "btn",
          "data-tid": "chat-button",
          "aria-label": "Chat",
          "aria-pressed": "false",
          disabled: cfg.chatDisabled === "disabled_button",
        }, "Chat");
        chatBtn.addEventListener("click", () => {
          window.__metrics.chatButtonClicks++;
          const pressed = chatBtn.getAttribute("aria-pressed") === "true";
          chatBtn.setAttribute("aria-pressed", String(!pressed));
          if (!pressed) openChatPane(chatHost);
          else chatHost.innerHTML = "";
        });
        toolbar.insertBefore(chatBtn, peopleBtn);
      };

      if (cfg.chatButtonDelayMs && cfg.chatButtonDelayMs > 0) {
        setTimeout(mountChatBtn, cfg.chatButtonDelayMs);
      } else {
        mountChatBtn();
      }

      window.__injectChatMessage = (sender, text) => {
        const list = document.querySelector("[data-tid='chat-pane-list']");
        if (!list) return false;
        const item = el("div", { "data-tid": "chat-pane-item", role: "listitem" });
        const author = el("div", { "data-tid": "message-author-name" }, sender);
        const body = el("div", { "data-tid": "message-body" }, text);
        item.append(author, body);
        list.appendChild(item);
        return true;
      };

      window.__disableChatNow = () => {
        chatHost.innerHTML = "";
        const pane = el("div", { "data-tid": "chat-pane" });
        pane.appendChild(el("div", { "data-tid": "chat-disabled-banner" }, "Chat is turned off for this meeting."));
        chatHost.appendChild(pane);
      };

      window.__removeFromCall = () => {
        window.__metrics.phase = "removed";
        app.innerHTML = '<div data-tid="removed-from-meeting"><h2>You were removed from the meeting.</h2></div>';
      };
    }

    function openChatPane(chatHost) {
      chatHost.innerHTML = "";
      const pane = el("div", { "data-tid": "chat-pane" });
      if (cfg.chatDisabled === "banner") {
        pane.appendChild(el("div", { "data-tid": "chat-disabled-banner" }, "Chat is turned off for this meeting."));
        chatHost.appendChild(pane);
        return;
      }

      const list = el("div", { "data-tid": "chat-pane-list", role: "list" });
      pane.appendChild(list);
      chatHost.appendChild(pane);

      const mountCompose = () => {
        const compose = el("div", { "data-tid": "chat-pane-compose" });
        const ck = el("div", { "data-tid": "ckeditor" });
        const editor = el("div", {
          role: "textbox",
          contenteditable: "true",
          "aria-label": "Type a new message",
        });
        ck.appendChild(editor);

        const sendBtn = el("button", {
          class: "btn",
          "data-tid": "newMessageCommands-send",
          "aria-label": "Send",
          disabled: true,
        }, "Send");

        const syncSendState = () => {
          sendBtn.disabled = (editor.innerText || "").trim().length === 0;
        };
        editor.addEventListener("input", syncSendState);
        editor.addEventListener("keyup", syncSendState);

        sendBtn.addEventListener("click", () => {
          const txt = (editor.innerText || "").trim();
          if (!txt) return;
          window.__metrics.sendClicks++;
          if (cfg.neverConfirm) return;
          if (cfg.clearEditorImmediately) {
            editor.textContent = "";
            syncSendState();
          }
          const deliver = () => {
            editor.textContent = "";
            syncSendState();
            window.__metrics.postedMessages.push(txt);
            const item = el("div", { "data-tid": "chat-pane-item", role: "listitem" });
            const body = el("div", { "data-tid": "message-body" }, txt);
            item.appendChild(body);
            list.appendChild(item);
          };
          if (cfg.confirmDelayMs && cfg.confirmDelayMs > 0) {
            setTimeout(deliver, cfg.confirmDelayMs);
          } else {
            deliver();
          }
        });

        compose.append(ck, sendBtn);
        pane.appendChild(compose);
      };

      if (cfg.chatEditorDelayMs && cfg.chatEditorDelayMs > 0) {
        setTimeout(mountCompose, cfg.chatEditorDelayMs);
      } else {
        mountCompose();
      }
    }

    if (cfg.launcher) {
      renderLauncher();
    } else if (cfg.prejoinDelayMs && cfg.prejoinDelayMs > 0) {
      setTimeout(renderPrejoin, cfg.prejoinDelayMs);
    } else {
      renderPrejoin();
    }
  </script>
</body>
</html>`;
}

describe("microsoftTeamsDriver (real Chrome scripted Teams fixtures)", () => {
  test("exports TEAMS_TIMINGS defaults and singleton microsoftTeamsDriver", () => {
    expect(TEAMS_TIMINGS).toEqual({
      prejoinMs: 90_000,
      pollMs: 1_000,
      settleMs: 1_500,
      chatMs: 20_000,
      confirmMs: 15_000,
      noticeTries: 3,
    });
    expect(microsoftTeamsDriver.platform).toBe("microsoft_teams");
  });

  const scenarios = new Map<string, TeamsScenario>();
  let browser: BrowserHandle | null = null;
  let available = false;

  // Pick a display/port pair inside 180-189 and 19380-19389
  const slot = Math.floor(Math.random() * 10);
  const displayNum = 180 + slot;
  const debugPort = 19380 + slot;

  const fastTimings = {
    prejoinMs: 5_000,
    pollMs: 60,
    settleMs: 80,
    chatMs: 2_500,
    confirmMs: 2_000,
    noticeTries: 2,
  };

  beforeAll(async () => {
    const hasChrome =
      (await Bun.spawn(["which", "google-chrome"], { stdout: "ignore", stderr: "ignore" }).exited) === 0;
    const hasXvfb = (await Bun.spawn(["which", "Xvfb"], { stdout: "ignore", stderr: "ignore" }).exited) === 0;
    if (!hasChrome || !hasXvfb) return;

    browser = await launchMeetingBrowser({
      proxyUrl: "http://127.0.0.1:1",
      proxyUser: "u",
      proxyPass: "p",
      displayNum,
      debugPort,
      interactive: true,
      fixturePages: (url) => {
        try {
          const u = new URL(url);
          if (u.hostname !== "teams.live.com") return null;
          const id = u.searchParams.get("case");
          if (!id) return null;
          const scenario = scenarios.get(id);
          return scenario ? buildTeamsFixtureHtml(scenario) : null;
        } catch {
          return null;
        }
      },
    });
    available = true;
  }, 30_000);

  afterAll(async () => {
    await browser?.close();
    browser = null;
  });

  const urlFor = (id: string, scenario: TeamsScenario) => {
    scenarios.set(id, scenario);
    return `https://teams.live.com/light-meetings/launch?case=${encodeURIComponent(id)}`;
  };

  test("controls the in-call Teams microphone and Screen tray", async () => {
    if (!browser) return;
    const driver = createMicrosoftTeamsDriver(fastTimings);
    const res = await driver.joinAndWaitLobby(
      browser,
      {
        meetingUrl: urlFor("media", { lobbyOutcome: "admit" }),
        displayName: "DougBot",
        transparencyNotice: "Notes",
        sessionCode: "media",
        lobbyTimeoutSec: 5,
        useLogoCamera: true,
      },
      () => {},
      () => false,
    );
    expect(res.ok).toBe(true);
    expect(await driver.setMicrophone(browser, true)).toBe(true);
    expect((await driver.observeMedia(browser)).micEnabled).toBe(true);
    expect(await driver.setMicrophone(browser, false)).toBe(true);
    expect(await browser.eval('__dougMedia.armScreen("teams")')).toBe(true);
    expect(await driver.startPresentation(browser, "teams")).toBe(true);
    expect((await driver.observeMedia(browser)).presenting).toBe(true);
    await driver.stopPresentation(browser, "teams");
    expect((await driver.observeMedia(browser)).presenting).toBe(false);
  }, 10000);

  test("lobby with a Leave button is never the call, waits for late admission, then gates cleanly", async () => {
    if (!available || !browser) return;
    const driver = createMicrosoftTeamsDriver(fastTimings);
    const states: string[] = [];
    const startedAt = Date.now();
    const url = urlFor("lobby-late-admit", {
      launcher: true,
      prejoinDelayMs: 80,
      lobbyOutcome: "admit",
      lobbyDelayMs: 650,
    });

    const joinRes = await driver.joinAndWaitLobby(
      browser,
      {
        meetingUrl: url,
        displayName: "DougBot Notes",
        transparencyNotice: "DougBot Notes transcribing. Send notes stop [code-admit]",
        sessionCode: "code-admit",
        lobbyTimeoutSec: 6,
        useLogoCamera: true,
      },
      (s) => states.push(s),
      () => false,
    );

    const elapsedMs = Date.now() - startedAt;
    expect(joinRes).toEqual({ ok: true });
    expect(states).toEqual(["joining", "in_lobby", "gating"]);
    // Must have waited out the 650 ms lobby despite the lobby's Leave button!
    expect(elapsedMs).toBeGreaterThanOrEqual(650);

    const metrics = await browser.eval<{
      phase: string;
      micChecked: boolean;
      camChecked: boolean;
      displayName: string;
      reactionClicks: number;
    }>("window.__metrics");
    expect(metrics.phase).toBe("in_call");
    expect(metrics.micChecked).toBe(false);
    expect(metrics.camChecked).toBe(true);
    expect(metrics.displayName).toBe("DougBot Notes");

    const gateRes = await driver.postAndConfirmNotice(
      browser,
      "DougBot Notes transcribing. Send notes stop [code-admit]",
      "code-admit",
    );
    expect(gateRes).toEqual({ ok: true });

    const postMetrics = await browser.eval<{ sendClicks: number; reactionClicks: number; postedMessages: string[] }>(
      "window.__metrics",
    );
    expect(postMetrics.sendClicks).toBe(1);
    expect(postMetrics.reactionClicks).toBe(0);
    expect(postMetrics.postedMessages).toHaveLength(1);
  }, 20_000);

  test("refused by a person in the lobby returns denied", async () => {
    if (!available || !browser) return;
    const driver = createMicrosoftTeamsDriver(fastTimings);
    const url = urlFor("refused-by-person", {
      lobbyOutcome: "denied",
      lobbyDelayMs: 250,
    });

    const res = await driver.joinAndWaitLobby(
      browser,
      {
        meetingUrl: url,
        displayName: "DougBot Notes",
        transparencyNotice: "Notice [code-denied]",
        sessionCode: "code-denied",
        lobbyTimeoutSec: 5,
        useLogoCamera: false,
      },
      () => {},
      () => false,
    );
    expect(res).toEqual({ ok: false, reason: "denied" });
  }, 15_000);

  test("nobody answers returns lobby_timeout (both Teams banner and local deadline)", async () => {
    if (!available || !browser) return;
    const driver = createMicrosoftTeamsDriver(fastTimings);

    // (a) Teams displays its own "Sorry, no one let you in" screen
    const bannerRes = await driver.joinAndWaitLobby(
      browser,
      {
        meetingUrl: urlFor("nobody-answers-banner", {
          lobbyOutcome: "no_answer_banner",
          lobbyDelayMs: 250,
        }),
        displayName: "DougBot Notes",
        transparencyNotice: "Notice [code-noans1]",
        sessionCode: "code-noans1",
        lobbyTimeoutSec: 10,
        useLogoCamera: false,
      },
      () => {},
      () => false,
    );
    expect(bannerRes).toEqual({ ok: false, reason: "lobby_timeout" });

    // (b) Lobby hangs forever with a Leave button present until lobbyTimeoutSec expires
    const timeoutRes = await driver.joinAndWaitLobby(
      browser,
      {
        meetingUrl: urlFor("nobody-answers-timeout", {
          lobbyOutcome: "hang_forever",
        }),
        displayName: "DougBot Notes",
        transparencyNotice: "Notice [code-noans2]",
        sessionCode: "code-noans2",
        lobbyTimeoutSec: 0.6,
        useLogoCamera: false,
      },
      () => {},
      () => false,
    );
    expect(timeoutRes).toEqual({ ok: false, reason: "lobby_timeout" });
  }, 20_000);

  test("slow chat button and slow editor hydration still post and confirm notice", async () => {
    if (!available || !browser) return;
    const driver = createMicrosoftTeamsDriver(fastTimings);
    const url = urlFor("slow-chat", {
      lobbyOutcome: "admit",
      lobbyDelayMs: 120,
      chatButtonDelayMs: 450,
      chatEditorDelayMs: 450,
    });

    const joinRes = await driver.joinAndWaitLobby(
      browser,
      {
        meetingUrl: url,
        displayName: "DougBot Notes",
        transparencyNotice: "DougBot Notes active [code-slowchat]",
        sessionCode: "code-slowchat",
        lobbyTimeoutSec: 5,
        useLogoCamera: false,
      },
      () => {},
      () => false,
    );
    expect(joinRes).toEqual({ ok: true });

    const gateRes = await driver.postAndConfirmNotice(browser, "DougBot Notes active [code-slowchat]", "code-slowchat");
    expect(gateRes).toEqual({ ok: true });

    const metrics = await browser.eval<{ chatButtonClicks: number; sendClicks: number; reactionClicks: number }>(
      "window.__metrics",
    );
    expect(metrics.chatButtonClicks).toBe(1);
    expect(metrics.sendClicks).toBe(1);
    expect(metrics.reactionClicks).toBe(0);
  }, 20_000);

  test("slow confirmation waits without double-posting and never confirms while text is only in the editor", async () => {
    if (!available || !browser) return;
    const driver = createMicrosoftTeamsDriver({
      ...fastTimings,
      confirmMs: 2_500,
      noticeTries: 3,
    });

    // (a) Slow confirmation: editor clears immediately, message appears outside editor 800 ms later -> posted ONCE
    const url = urlFor("slow-confirm", {
      lobbyOutcome: "admit",
      lobbyDelayMs: 100,
      clearEditorImmediately: true,
      confirmDelayMs: 800,
    });
    const joinRes = await driver.joinAndWaitLobby(
      browser,
      {
        meetingUrl: url,
        displayName: "DougBot Notes",
        transparencyNotice: "DougBot Notes active [code-slowconf]",
        sessionCode: "code-slowconf",
        lobbyTimeoutSec: 5,
        useLogoCamera: false,
      },
      () => {},
      () => false,
    );
    expect(joinRes).toEqual({ ok: true });

    const t0 = Date.now();
    const firstGate = await driver.postAndConfirmNotice(
      browser,
      "DougBot Notes active [code-slowconf]",
      "code-slowconf",
    );
    expect(firstGate).toEqual({ ok: true });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(800);

    // Late-joiner repost also posts once and waits for a second message
    const secondGate = await driver.postAndConfirmNotice(
      browser,
      "DougBot Notes active [code-slowconf]",
      "code-slowconf",
    );
    expect(secondGate).toEqual({ ok: true });

    const metrics = await browser.eval<{ sendClicks: number; postedMessages: string[] }>("window.__metrics");
    expect(metrics.sendClicks).toBe(2);
    expect(metrics.postedMessages).toHaveLength(2);

    // (b) Stuck in editor (never renders outside editor) -> fails closed with notice_unconfirmed
    const strictDriver = createMicrosoftTeamsDriver({
      ...fastTimings,
      confirmMs: 250,
      noticeTries: 1,
    });
    const stuckUrl = urlFor("stuck-in-editor", {
      lobbyOutcome: "admit",
      lobbyDelayMs: 80,
      neverConfirm: true,
    });
    expect(
      await strictDriver.joinAndWaitLobby(
        browser,
        {
          meetingUrl: stuckUrl,
          displayName: "DougBot Notes",
          transparencyNotice: "DougBot Notes [code-stuck]",
          sessionCode: "code-stuck",
          lobbyTimeoutSec: 5,
          useLogoCamera: false,
        },
        () => {},
        () => false,
      ),
    ).toEqual({ ok: true });
    expect(await strictDriver.postAndConfirmNotice(browser, "DougBot Notes [code-stuck]", "code-stuck")).toEqual({
      ok: false,
      reason: "notice_unconfirmed",
    });
  }, 25_000);

  test("chat disabled returns chat_closed (both banner and disabled chat button)", async () => {
    if (!available || !browser) return;
    const driver = createMicrosoftTeamsDriver({
      ...fastTimings,
      chatMs: 500,
    });

    // (a) Chat opens to a "Chat is turned off for this meeting" banner
    const bannerUrl = urlFor("chat-disabled-banner", {
      lobbyOutcome: "admit",
      lobbyDelayMs: 100,
      chatDisabled: "banner",
    });
    expect(
      await driver.joinAndWaitLobby(
        browser,
        {
          meetingUrl: bannerUrl,
          displayName: "DougBot Notes",
          transparencyNotice: "Notice [code-nchat1]",
          sessionCode: "code-nchat1",
          lobbyTimeoutSec: 5,
          useLogoCamera: false,
        },
        () => {},
        () => false,
      ),
    ).toEqual({ ok: true });
    expect(await driver.postAndConfirmNotice(browser, "Notice [code-nchat1]", "code-nchat1")).toEqual({
      ok: false,
      reason: "chat_closed",
    });

    // (b) Chat button is disabled
    const btnUrl = urlFor("chat-disabled-btn", {
      lobbyOutcome: "admit",
      lobbyDelayMs: 100,
      chatDisabled: "disabled_button",
    });
    expect(
      await driver.joinAndWaitLobby(
        browser,
        {
          meetingUrl: btnUrl,
          displayName: "DougBot Notes",
          transparencyNotice: "Notice [code-nchat2]",
          sessionCode: "code-nchat2",
          lobbyTimeoutSec: 5,
          useLogoCamera: false,
        },
        () => {},
        () => false,
      ),
    ).toEqual({ ok: true });
    expect(await driver.postAndConfirmNotice(browser, "Notice [code-nchat2]", "code-nchat2")).toEqual({
      ok: false,
      reason: "chat_closed",
    });
  }, 20_000);

  test("notes stop triggers only on another participant's message outside the editor, not on own notice", async () => {
    if (!available || !browser) return;
    const driver = createMicrosoftTeamsDriver(fastTimings);
    const url = urlFor("notes-stop", {
      lobbyOutcome: "admit",
      lobbyDelayMs: 100,
    });

    expect(
      await driver.joinAndWaitLobby(
        browser,
        {
          meetingUrl: url,
          displayName: "DougBot Notes",
          transparencyNotice: "DougBot Notes transcribing.\nSend notes stop to end [code-stop1]",
          sessionCode: "code-stop1",
          lobbyTimeoutSec: 5,
          useLogoCamera: false,
        },
        () => {},
        () => false,
      ),
    ).toEqual({ ok: true });

    expect(
      await driver.postAndConfirmNotice(
        browser,
        "DougBot Notes transcribing.\nSend notes stop to end [code-stop1]",
        "code-stop1",
      ),
    ).toEqual({ ok: true });

    // Own notice + text typed into editor must NOT trigger stopRequested
    await browser.eval(`(() => {
      const ed = document.querySelector("div[data-tid='ckeditor'] [contenteditable='true']");
      if (ed) ed.textContent = "notes stop";
    })()`);
    const before = await driver.observeRoom(browser, "code-stop1", Date.now());
    expect(before.inCall).toBe(true);
    expect(before.chat.chatReadable).toBe(true);
    expect(before.chat.stopRequested).toBe(false);

    // Another participant posts the advertised code-qualified command "notes stop [code-stop1]" -> stopRequested becomes true
    await browser.eval(`window.__injectChatMessage("Participant", "notes stop [code-stop1]")`);
    const afterCode = await driver.observeRoom(browser, "code-stop1", Date.now());
    expect(afterCode.inCall).toBe(true);
    expect(afterCode.chat.chatReadable).toBe(true);
    expect(afterCode.chat.stopRequested).toBe(true);

    // Bare "@Notes STOP" also remains accepted
    await browser.eval(`window.__injectChatMessage("Participant", "  @Notes   STOP  ")`);
    const after = await driver.observeRoom(browser, "code-stop1", Date.now());
    expect(after.inCall).toBe(true);
    expect(after.chat.chatReadable).toBe(true);
    expect(after.chat.stopRequested).toBe(true);
  }, 20_000);

  test("removed from the call is detected by observeRoom (inCall becomes false)", async () => {
    if (!available || !browser) return;
    const driver = createMicrosoftTeamsDriver(fastTimings);
    const url = urlFor("removed-from-call", {
      lobbyOutcome: "admit",
      lobbyDelayMs: 100,
    });

    expect(
      await driver.joinAndWaitLobby(
        browser,
        {
          meetingUrl: url,
          displayName: "DougBot Notes",
          transparencyNotice: "DougBot Notes active [code-rem1]",
          sessionCode: "code-rem1",
          lobbyTimeoutSec: 5,
          useLogoCamera: false,
        },
        () => {},
        () => false,
      ),
    ).toEqual({ ok: true });

    expect(await driver.postAndConfirmNotice(browser, "DougBot Notes active [code-rem1]", "code-rem1")).toEqual({
      ok: true,
    });

    const liveSnap = await driver.observeRoom(browser, "code-rem1", Date.now());
    expect(liveSnap.inCall).toBe(true);
    expect(liveSnap.chat.chatReadable).toBe(true);
    // One person and the bot: two, whether or not Teams draws the bot's own tile. Read as one, it left for an empty room.
    expect(liveSnap).toMatchObject({ totalCount: 2, participants: [{ name: "Host Person" }] });
    await browser.eval(`(() => {
      const own = document.createElement("div");
      own.setAttribute("data-tid", "roster-participant");
      own.setAttribute("data-is-speaking", "true");
      own.setAttribute("aria-label", "DougBot Notes (Guest)");
      own.textContent = "DougBot Notes (Guest)";
      document.querySelector("[data-tid='call-stage']").appendChild(own);
    })()`);
    expect(await driver.observeRoom(browser, "code-rem1", Date.now())).toMatchObject({
      totalCount: 2,
      participants: [{ name: "Host Person" }],
      activeSpeaker: "",
    });

    // Chat disabled mid-call flips chatReadable to false while still in call
    await browser.eval("window.__disableChatNow()");
    const chatLostSnap = await driver.observeRoom(browser, "code-rem1", Date.now());
    expect(chatLostSnap.inCall).toBe(true);
    expect(chatLostSnap.chat.chatReadable).toBe(false);

    // Host removes bot from the call -> inCall becomes false
    await browser.eval("window.__removeFromCall()");
    const removedSnap = await driver.observeRoom(browser, "code-rem1", Date.now());
    expect(removedSnap.inCall).toBe(false);
  }, 20_000);
});
