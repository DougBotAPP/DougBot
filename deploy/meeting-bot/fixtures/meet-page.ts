/** Guest controls and transitions seen by the browser. No driver selectors or timing constants are shared. */
const labels = {
  en: {
    name: "Enter your name",
    ask: "Ask to join",
    leave: "Leave call",
    chat: "Chat with everyone",
    send: "Send a message",
    reaction: "Send a reaction",
    waiting: "Please wait until a meeting host brings you into the call",
    mic: ["Turn on microphone", "Turn off microphone"],
    camera: ["Turn on camera", "Turn off camera"],
  },
  pt: {
    name: "Digite seu nome",
    ask: "Pedir para participar",
    leave: "Sair da chamada",
    chat: "Conversar com todos",
    send: "Enviar uma mensagem",
    reaction: "Enviar uma reação",
    waiting: "Pedindo para participar...",
    mic: ["Ativar microfone", "Desativar microfone"],
    camera: ["Ativar câmera", "Desativar câmera"],
  },
  es: {
    name: "Introduce tu nombre",
    ask: "Solicitar unirse",
    leave: "Salir de la llamada",
    chat: "Chatear con todos",
    send: "Enviar un mensaje",
    reaction: "Enviar una reacción",
    waiting: "Solicitando unirse...",
    mic: ["Activar micrófono", "Desactivar micrófono"],
    camera: ["Activar cámara", "Desactivar cámara"],
  },
  fr: {
    name: "Saisissez votre nom",
    ask: "Demander à participer",
    leave: "Quitter l'appel",
    chat: "Discuter avec tous les participants",
    send: "Envoyer un message",
    reaction: "Envoyer une réaction",
    waiting: "Demande de participation en cours...",
    mic: ["Activer le micro", "Désactiver le micro"],
    camera: ["Activer la caméra", "Désactiver la caméra"],
  },
} as const;

export interface MeetPage {
  language?: keyof typeof labels;
  formMs?: number;
  /** Signed in: the account's own name, no name field, "Join now", or "Switch here" when already in the call. */
  account?: "asks" | "joins" | "switchHere";
  guestPrompt?: "beforeName" | "withName";
  /** Modal shown before the pre-join form renders (e.g. "Continue without microphone and camera"). */
  prejoinModal?: boolean;
  /** "signin" / "inPageSignin" / "consent" / "callError" / "through" / "unknown". */
  onLoad?: "blocked" | "captcha" | "signin" | "inPageSignin" | "consent" | "callError" | "through" | "unknown";
  reply?: "admit" | "deny" | "noAnswer" | "blocked" | "pending";
  lobbyMs?: number;
  waitingText?: string;
  micOn?: boolean;
  chat?: "absent" | "disabled";
  chatMs?: number;
  noticeMs?: number;
  send?: "failOnce" | "noEcho" | "keepDraft" | "lateError" | "immediateError" | "unrelated";
  leaveMs?: number;
  dialog?: boolean;
  presentation?: "direct" | "menu";
  joinNotice?: "beforeLobby" | "afterLobby" | "ptRecording";
}

// Serialized into the fixture document. Chrome runs the timers, inputs, toggles and modal itself.
function guestPage(scenario: MeetPage, label: (typeof labels)[keyof typeof labels]) {
  const root = document.createElement("main");
  document.body.append(root);
  const log = document.createElement("div");
  log.setAttribute("role", "log");
  const panel = document.createElement("aside");
  const state = {
    admitted: false,
    name: "",
    microphone: scenario.micOn ?? false,
    camera: true,
    wrongClicks: [] as string[],
    attempts: [] as string[],
    sent: [] as string[],
  };
  function button(label: string, click: () => void, parent: HTMLElement = root) {
    const b = document.createElement("button");
    b.ariaLabel = label;
    b.onclick = click;
    parent.append(b);
    return b;
  }
  function toggle(kind: "microphone" | "camera", names: readonly [string, string]) {
    const b = button("", () => {
      state[kind] = !state[kind];
      update();
    });
    function update() {
      b.dataset.isMuted = String(!state[kind]);
      b.ariaLabel = names[state[kind] ? 1 : 0];
    }
    update();
  }
  function end(text: string) {
    state.admitted = false;
    root.textContent = text;
  }
  function blocked() {
    end("You can't join this video call");
    button("Return to home screen", () => {}).textContent = "Return to home screen";
    button("Submit feedback", () => {}).textContent = "Submit feedback";
    root.append(
      "Your meeting is safe. No one can join a meeting unless invited or admitted by the host. Returning to home screen in 60 seconds",
    );
  }
  const people = document.createElement("div");
  let nextId = 405;
  function addParticipant(name: string, self = false) {
    const tile = document.createElement("div");
    tile.dataset.participantId = `spaces/x/devices/${self ? 405 : ++nextId}`;
    tile.innerHTML = `<span class="notranslate"></span><div role="tooltip" aria-hidden="true"></div>
      <i class="google-material-icons notranslate" aria-hidden="true">devices</i>`;
    for (const node of tile.querySelectorAll("span, [role=tooltip]")) node.textContent = name;
    if (self) {
      const effects = button("Backgrounds and effects", () => state.wrongClicks.push("Effects"), tile);
      effects.innerHTML = '<i class="google-symbols">visual_effects</i>';
    }
    root.append(tile);
    people.textContent = String(root.querySelectorAll("[data-participant-id]").length);
  }
  function message(text: string, sender = "Host") {
    const line = document.createElement("div");
    line.dataset.messageId = `spaces/x/messages/${log.childElementCount + 1}`;
    if (sender !== "self") log.append(sender);
    const body = document.createElement("div");
    body.textContent = text;
    line.append(body);
    line.insertAdjacentHTML("beforeend", "<div>Hover over a message to pin it<i>keep</i></div>");
    button("Pin message", () => state.wrongClicks.push("Pin"), line).dataset.messageId = line.dataset.messageId;
    log.append(line);
  }
  function openChat() {
    panel.replaceChildren(log);
    root.append(panel);
    const input = document.createElement("textarea");
    input.ariaLabel = input.placeholder = label.send;
    panel.append(input);
    if (scenario.chat === "disabled") {
      input.disabled = true;
      panel.append("Chat is turned off by the host");
    }
    const error = document.createElement("div");
    error.setAttribute("role", "alert");
    panel.append(error);
    const send = button(
      label.send,
      () => {
        const text = input.value;
        state.attempts.push(text);
        if (scenario.send === "failOnce" && state.attempts.length === 1) {
          error.textContent = "Failed to send. Retry";
          return;
        }
        error.textContent = "";
        if (scenario.send === "keepDraft") {
          message(text, "self");
          return;
        }
        input.value = "";
        send.disabled = true;
        if (scenario.send === "noEcho") return;
        if (scenario.send === "lateError" || scenario.send === "immediateError") {
          message(text, "self");
          const fail = () => {
            error.textContent = "Failed to send. Retry";
          };
          if (scenario.send === "lateError") setTimeout(fail, 40);
          else fail();
          return;
        }
        if (scenario.send === "unrelated") {
          message(`Does ${text.slice(-8)} look right?`);
          return;
        }
        setTimeout(() => {
          state.sent.push(text);
          message(text, "self");
        }, scenario.noticeMs ?? 0);
      },
      panel,
    );
    send.disabled = true;
    input.oninput = () => {
      send.disabled = input.disabled || !input.value.trim();
    };
  }
  function leave() {
    button(label.leave, () => setTimeout(() => end("You left the meeting"), scenario.leaveMs ?? 0));
  }
  function joinNotice(next: () => void) {
    const dialog = document.createElement("dialog");
    dialog.setAttribute("role", "dialog");
    dialog.append(
      scenario.joinNotice === "ptRecording"
        ? "Esta reunião está sendo gravada"
        : scenario.joinNotice === "beforeLobby"
          ? "Gemini is taking notes"
          : "Meeting content will be shared with a note taker",
    );
    const enterLabel = scenario.joinNotice === "ptRecording" ? "Participar agora" : "Join now";
    button("Leave", () => end("You left the meeting"), dialog).textContent = "Leave";
    button(
      enterLabel,
      () => {
        dialog.close();
        dialog.remove();
        next();
      },
      dialog,
    ).textContent = enterLabel;
    root.append(dialog);
    dialog.showModal();
  }
  let display: MediaStream | null = null;
  function takeover() {
    for (const t of display?.getTracks() ?? []) t.stop();
    display = null;
  }
  function organizerMute() {
    root.querySelector<HTMLButtonElement>('button[data-is-muted="false"][aria-label*="micro" i]')?.click();
  }
  function admit() {
    state.admitted = true;
    root.replaceChildren();
    addParticipant(state.name, true);
    addParticipant("Host");
    const count = document.createElement("div");
    count.setAttribute("role", "button");
    count.innerHTML = "<span>People</span>";
    count.append(people);
    root.append(count);
    leave();
    for (const name of [label.reaction, "Let participants send messages", "Raise hand"]) {
      button(name, () => state.wrongClicks.push(name));
    }
    button("Meeting details", () => {}).dataset.panelId = "5";
    button("Meeting tools", () => {}).dataset.panelId = "10";
    const dialog = document.createElement("dialog");
    if (scenario.dialog) {
      dialog.setAttribute("role", "dialog");
      dialog.append("Your meeting is safe");
      button("Got it", () => dialog.close(), dialog).textContent = "Got it";
      root.append(dialog);
      dialog.showModal();
    }
    toggle("microphone", label.mic);
    const start = async () => {
      display = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
      if (display.getTracks().some((t) => t.readyState === "live")) {
        present.ariaLabel = "Stop presenting";
      }
    };
    const present = button("Present now", () => {
      if (display || present.ariaLabel === "Stop presenting") {
        takeover();
        present.ariaLabel = "Present now";
      } else if (scenario.presentation === "menu") {
        const menu = document.createElement("section");
        menu.setAttribute("role", "dialog");
        root.append(menu);
        button("Close", () => state.wrongClicks.push("Close presentation"), menu);
        button(
          "Your entire screen",
          () => {
            menu.remove();
            void start();
          },
          menu,
        ).setAttribute("role", "menuitem");
      } else void start();
    });
    if (scenario.chat === "absent") return;
    let timer: number;
    const chat = button(label.chat, () => {
      if (dialog.open) return;
      if (chat.ariaExpanded === "true") {
        clearTimeout(timer);
        panel.remove();
        chat.ariaExpanded = "false";
      } else {
        chat.ariaExpanded = "true";
        timer = window.setTimeout(openChat, scenario.chatMs ?? 0);
      }
    });
    chat.dataset.panelId = "2";
    chat.ariaExpanded = "false";
  }
  function ask() {
    if (scenario.reply === "blocked") return blocked();
    root.textContent = scenario.waitingText ?? label.waiting;
    leave();
    addParticipant(state.name, true);
    const chat = button(label.chat, () => state.wrongClicks.push("Lobby chat"));
    chat.dataset.panelId = "2";
    chat.ariaExpanded = "false";
    button("Meeting details", () => {}).dataset.panelId = "5";
    if (scenario.reply === "pending") return;
    const reply = () => {
      if (scenario.reply === "deny") return end("You can't join this call. Someone in the call denied your request");
      if (scenario.reply === "noAnswer") return end("No one responded to your request to join the call");
      if (scenario.joinNotice === "afterLobby") return joinNotice(admit);
      admit();
    };
    if (scenario.lobbyMs) setTimeout(reply, scenario.lobbyMs);
    else reply();
  }
  function guestButton(next: () => void) {
    const guest = button("", () => {
      guest.remove();
      next();
    });
    guest.removeAttribute("aria-label");
    guest.innerHTML = 'Continue as guest <i class="google-symbols" aria-hidden="true">arrow_forward</i>';
    return guest;
  }
  function form() {
    toggle("microphone", label.mic);
    toggle("camera", label.camera);
    if (scenario.account) {
      state.name = "Account";
      button("Switch account", () => state.wrongClicks.push("Switch account")).textContent = "Switch account";
      const join =
        scenario.account === "switchHere" ? "Switch here" : scenario.account === "joins" ? "Join now" : label.ask;
      const onClick = () => {
        if (scenario.joinNotice === "ptRecording") return joinNotice(admit);
        if (scenario.account === "joins" || scenario.account === "switchHere") return admit();
        ask();
      };
      button(join, onClick).textContent = join;
      button("Other ways to join", () => state.wrongClicks.push("Other ways")).textContent = "Other ways to join";
      return;
    }
    const input = document.createElement("input");
    input.type = "text";
    input.ariaLabel = label.name;
    root.append(input);
    function askButton() {
      const join = button(label.ask, () => {
        state.name = input.value;
        if (scenario.joinNotice === "beforeLobby") return joinNotice(ask);
        ask();
      });
      join.textContent = label.ask;
      return join;
    }
    let action =
      scenario.guestPrompt === "withName"
        ? guestButton(() => {
            action = askButton();
          })
        : askButton();
    action.disabled = true;
    input.oninput = () => {
      action.disabled = !input.value.trim();
    };
    button("Other ways to join", () => state.wrongClicks.push("Other ways")).textContent = "Other ways to join";
  }

  Object.assign(window, {
    meet: {
      state,
      message,
      organizerMute,
      takeover,
      display: () => display,
      addParticipant,
      people,
      remove: () => end("You were removed from the meeting"),
      scenario,
    },
  });
  switch (scenario.onLoad) {
    case "blocked":
      return blocked();
    case "captcha":
      return end("Verify you are human");
    case "signin":
      return location.replace("https://accounts.google.com/");
    case "inPageSignin":
      return end("Sign in to join this meeting");
    case "consent":
      return location.replace("https://consent.google.com/m");
    case "callError":
      return end("Check your meeting code. That meeting code doesn't work.");
    case "through":
      return location.replace("https://accounts.google.com/through");
    case "unknown":
      return end("Welcome to Meet");
    default:
      setTimeout(() => {
        const showForm = () => {
          if (scenario.guestPrompt === "beforeName") guestButton(form);
          else form();
        };
        if (scenario.prejoinModal) {
          const modal = document.createElement("div");
          modal.setAttribute("role", "dialog");
          modal.append("Meet couldn't find a microphone or camera");
          button(
            "Continue without microphone and camera",
            () => {
              modal.remove();
              showForm();
            },
            modal,
          ).textContent = "Continue without microphone and camera";
          root.append(modal);
          return;
        }
        showForm();
      }, scenario.formMs ?? 0);
  }
}

export function meetPage(scenario: MeetPage = {}): string {
  const language = scenario.language ?? "en";
  return `<!doctype html><html lang="${language}"><body>
    <textarea id="g-recaptcha-response" name="g-recaptcha-response" style="display:none"></textarea>
    <script>(${guestPage.toString()})(${JSON.stringify(scenario)}, ${JSON.stringify(labels[language])})</script>
  </body></html>`;
}
