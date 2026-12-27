import { loadLanguage, reloadOnLanguageChange } from "./lang";
import { connectTyped, openServers } from "./server-check";
import { SERVER_KEY, type WorkerSnapshot } from "./settings";
import { DOUGBOT_SERVER, el, followTheme, t } from "./setup";
import { brandHeader, createStatusRelay, holdCaret, openSidePanelFromCurrentWindow } from "./status-ui";

/**
 * Guided first-run Onboarding page (`onboarding.html`):
 * A single calm card with a live stepped rail (1 → 2 → 3) whose numbers automatically become
 * checkmarks as the person connects their server, signs in, and opens the side panel.
 */

const root = document.getElementById("root") as HTMLElement;
document.documentElement.lang = chrome.i18n.getUILanguage();
document.title = `DougBot — ${t("onboardingPage")}`;
await loadLanguage();
reloadOnLanguageChange();
followTheme();

let editingServer = false;
/** What the person typed in the server field, kept while the card is drawn again (a status, a server found in a tab). */
let typedServer: string | null = null;
let serverInput: HTMLInputElement | null = null;
let serverNote = "";
let serverNoteTone: "neutral" | "ok" | "warn" = "neutral";

let lastRenderKey: string | null = null;
let signedOutPoll: ReturnType<typeof setInterval> | undefined;

const relay = createStatusRelay((snapshot) => render(snapshot));

// Automatically refresh session state when returning from the sign-in tab.
window.addEventListener("focus", () => relay.send({ type: "refresh" }));
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) relay.send({ type: "refresh" });
});

// Poll only while signed out so a sign-in completed in another window is picked up without keeping a timer alive once connected.
function syncSignedOutPoll(connection: WorkerSnapshot["connection"]) {
  if (connection === "signed-out") {
    if (signedOutPoll === undefined) {
      signedOutPoll = setInterval(() => {
        if (!document.hidden && relay.snapshot()?.connection === "signed-out") relay.send({ type: "refresh" });
      }, 3000);
    }
  } else if (signedOutPoll !== undefined) {
    clearInterval(signedOutPoll);
    signedOutPoll = undefined;
  }
}

window.addEventListener("pagehide", () => {
  if (signedOutPoll !== undefined) {
    clearInterval(signedOutPoll);
    signedOutPoll = undefined;
  }
});

function hostOf(url: string | null): string {
  if (!url) return "";
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

function stepItem(
  num: number,
  state: "pending" | "active" | "done",
  title: string,
  content: HTMLElement[],
): HTMLLIElement {
  const item = el(
    "li",
    { className: "step" },
    el(
      "div",
      { className: "step__rail" },
      el("span", { className: "step__num" }, state === "done" ? "✓" : String(num)),
    ),
    el("div", { className: "step__body" }, el("h2", { className: "step__title" }, title), ...content),
  );
  item.dataset.state = state;
  return item;
}

/** DougBot servers open in the person's tabs, looked up once: step 1 offers them before the field. */
let openTabsServers: string[] = [];
void openServers(null).then((origins) => {
  openTabsServers = origins;
  const snapshot = relay.snapshot();
  if (origins.length > 0 && snapshot) render(snapshot);
});

function renderServerForm(current: string | null): HTMLElement {
  const input: HTMLInputElement = el("input", {
    type: "text",
    className: "text-input",
    value: typedServer ?? (current && current !== DOUGBOT_SERVER ? current : ""),
    placeholder: "http://192.168.0.10:3000",
    spellcheck: false,
    inputMode: "url",
    oninput: () => {
      typedServer = input.value;
    },
  });
  serverInput = input;
  const note = el("p", { className: "note" }, serverNote);
  note.dataset.tone = serverNoteTone;
  const say = (text: string, tone: "neutral" | "ok" | "warn") => {
    serverNote = text;
    serverNoteTone = tone;
    note.textContent = text;
    note.dataset.tone = tone;
  };

  const go = (typed: string) => {
    const attempt = connectTyped(typed);
    if (!attempt) return say(t("setupBadAddress"), "warn");
    say(t("setupChecking"), "neutral");
    void attempt.found.then(async (result) => {
      if (result === "denied") return say(t("setupDenied"), "warn");
      if (!result.ok)
        return say(t(result.why === "not-dougbot" ? "setupNotDougbot" : "setupUnreachable", result.host), "warn");
      say("", "neutral");
      editingServer = false;
      typedServer = null;
      await chrome.storage.local.set({ [SERVER_KEY]: result.origin });
      relay.send({ type: "refresh" });
    });
  };

  const choice = (origin: string, primary: boolean) =>
    el(
      "button",
      { type: "button", className: `btn ${primary ? "btn--primary" : "btn--secondary"}`, onclick: () => go(origin) },
      t("setupUseHost", new URL(origin).host),
    );
  const offered = [...openTabsServers.filter((o) => o !== DOUGBOT_SERVER), DOUGBOT_SERVER];
  const submitBtn = el("button", { type: "submit", className: "btn btn--secondary" }, t("setupConnect"));
  const form = el(
    "form",
    { noValidate: true },
    el("div", { className: "action-strip" }, ...offered.map((o, i) => choice(o, i === 0))),
    el("p", { className: "step__lead step__lead--or" }, t("setupOwnServer")),
    el("div", { className: "inline-form" }, input, submitBtn),
    el("p", { className: "hint" }, t("setupExample")),
    note,
  );
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    go(input.value);
  });
  return form;
}

function render(snapshot: WorkerSnapshot) {
  syncSignedOutPoll(snapshot.connection);
  const renderKey = `${snapshot.server ?? ""}\u0000${snapshot.connection}\u0000${editingServer ? "1" : "0"}\u0000${openTabsServers.join(",")}`;
  if (renderKey === lastRenderKey) return;
  lastRenderKey = renderKey;
  const putCaret = holdCaret(serverInput);
  const step1Done =
    Boolean(snapshot.server) &&
    snapshot.connection !== "unconfigured" &&
    snapshot.connection !== "permission-needed" &&
    !editingServer;
  const step2Done = step1Done && snapshot.connection === "connected";

  // Step 1 — Server connection
  const step1Body: HTMLElement[] = step1Done
    ? [
        el(
          "div",
          { className: "step__done-row" },
          el("span", { className: "step__done-pill" }, t("onboardingServerConnected", hostOf(snapshot.server))),
          el(
            "button",
            {
              type: "button",
              className: "btn btn--ghost",
              onclick: () => {
                editingServer = true;
                render(snapshot);
              },
            },
            t("changeServer"),
          ),
        ),
      ]
    : [el("p", { className: "step__lead" }, t("setupLead")), renderServerForm(snapshot.server)];

  // Step 2 — Sign in
  const step2Body: HTMLElement[] = !step1Done
    ? [el("p", { className: "step__lead" }, t("onboardingSignInWait"))]
    : step2Done
      ? [
          el(
            "div",
            { className: "step__done-row" },
            el("span", { className: "step__done-pill" }, t("onboardingSignedIn")),
          ),
        ]
      : snapshot.connection === "offline"
        ? [
            el("p", { className: "step__lead" }, t("offline", hostOf(snapshot.server))),
            el(
              "div",
              { className: "action-strip" },
              el(
                "button",
                { type: "button", className: "btn btn--primary", onclick: () => relay.send({ type: "refresh" }) },
                t("retry"),
              ),
            ),
          ]
        : [
            el("p", { className: "step__lead" }, t("signInLeadAt", hostOf(snapshot.server))),
            el(
              "div",
              { className: "action-strip" },
              el(
                "button",
                {
                  type: "button",
                  className: "btn btn--primary",
                  onclick: () => {
                    if (snapshot.server) void chrome.tabs.create({ url: `${snapshot.server}/login` });
                  },
                },
                t("signInOpen"),
              ),
              el(
                "button",
                { type: "button", className: "btn btn--secondary", onclick: () => relay.send({ type: "refresh" }) },
                t("signInDone"),
              ),
            ),
          ];

  // Step 3 — Start using the side panel
  const openPanelBtn = el(
    "button",
    {
      type: "button",
      className: "btn btn--primary",
      disabled: !step2Done,
      onclick: () => void openSidePanelFromCurrentWindow(),
    },
    t("onboardingOpenPanel"),
  );
  const openSettingsBtn = el("a", { className: "btn btn--secondary", href: "options.html" }, t("settingsPage"));
  openSettingsBtn.style.textDecoration = "none";

  const tip1 = el("li", {}, el("strong", {}, `${t("onboardingTipReadTitle")}: `), t("onboardingTipReadBody"));
  const tip2 = el("li", {}, el("strong", {}, `${t("onboardingTipAnnotateTitle")}: `), t("onboardingTipAnnotateBody"));
  const tip3 = el("li", {}, el("strong", {}, `${t("onboardingTipAgentsTitle")}: `), t("onboardingTipAgentsBody"));

  const step3Body: HTMLElement[] = [
    el("p", { className: "step__lead" }, t("onboardingReadyLead")),
    el("ul", { className: "tips" }, tip1, tip2, tip3),
    el("div", { className: "action-strip" }, openPanelBtn, openSettingsBtn),
  ];

  const card = el(
    "section",
    { className: "card" },
    el("div", { className: "onboard-head" }, el("h1", {}, t("onboardingTitle")), el("p", {}, t("onboardingSubtitle"))),
    el(
      "ol",
      { className: "steps" },
      stepItem(1, step1Done ? "done" : "active", t("onboardingStep1"), step1Body),
      stepItem(2, step2Done ? "done" : step1Done ? "active" : "pending", t("onboardingStep2"), step2Body),
      stepItem(3, step2Done ? "active" : "pending", t("onboardingStep3"), step3Body),
    ),
  );

  root.replaceChildren(brandHeader(t("onboardingPage"), { label: t("settingsPage"), href: "options.html" }), card);
  putCaret(serverInput);
}
