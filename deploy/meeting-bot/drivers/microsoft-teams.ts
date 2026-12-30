import { type BrowserHandle, isAllowedNavigationUrl, isBrowserErrorUrl } from "../chrome";
import { isStopCommand } from "../gate";
import { mediaControls } from "./media";
import type { DriverFailureCode, MeetingPlatformDriver } from "./types";

/**
 * Microsoft Teams guest web driver (docs/adr/doug-0126-meeting-bot.md).
 *
 * What was validated live (2026-12-03 spike against `teams.live.com/light-meetings/launch`):
 * - COOP/COEP renderer swaps re-attach cleanly via `BrowserHandle`.
 * - Up to 90 s Fluent UI pre-join hydration (`input[data-tid="prejoin-display-name-input"]`).
 * - Pre-join mic/camera controls (`toggle-mute`, `toggle-video`, sometimes rendered twice as switch + button) and the
 *   join button (`button[data-tid="prejoin-join-button"]`); reached the lobby cleanly as a guest without CAPTCHA.
 * - Sending the display name without parentheses (`DougBot Notes`), mic always off, virtual logo camera on when
 *   enabled (Teams often starts the pre-join video toggle off; docs/adr/doug-0127-meetings-hub.md).
 *
 * What comes from Teams web's known markup (not yet validated live inside an admitted call):
 * - Lobby vs. in-call distinction: the lobby also renders a Leave button, so `inCall` requires being outside lobby/
 *   pre-join/ended screens AND seeing both a hangup control and in-call chrome (`chat-button`, `roster-button`,
 *   `raise-hand-button`, `calling-screen`, participant streams, etc.).
 * - Chat panel, CKEditor composer (`div[data-tid="ckeditor"] [contenteditable="true"]`), send button
 *   (`button[data-tid="newMessageCommands-send"]`), message items (`[data-tid="message-body"]`,
 *   `[data-tid="chat-pane-message"]`, `[data-tid="chat-pane-item"]`), and scoped send-error alerts.
 * - Localized en/pt/es/fr fallback labels and refusal / no-answer / chat-disabled / removed-from-call status copy.
 * - Uses Send button click (never Enter) and no `@` in notice text so Teams mention picker never hijacks input.
 */

export interface TeamsTimings {
  prejoinMs: number;
  pollMs: number;
  settleMs: number;
  chatMs: number;
  confirmMs: number;
  noticeTries: number;
}

export const TEAMS_TIMINGS: TeamsTimings = {
  prejoinMs: 90_000,
  pollMs: 1_000,
  settleMs: 1_500,
  chatMs: 20_000,
  confirmMs: 15_000,
  noticeTries: 3,
};

/** One pre-join control as the page shows it: its test id, its label, and whether it is on. */
export interface TeamsPreJoinControl {
  tid: string;
  label: string;
  checked: boolean;
}

/**
 * Which pre-join controls to click (their indexes): the first mic control that is on (mic always off), and the first
 * camera control when its state differs from what is wanted (on with the logo camera, off without). One click per kind,
 * since Teams draws the same toggle as a switch and a button. Plain JavaScript inside so it runs in the page as is.
 */
export function teamsPreJoinClicks(controls: TeamsPreJoinControl[], useLogoCamera: boolean): number[] {
  const picks = [];
  let micDone = false;
  let camDone = false;
  for (const [i, c] of controls.entries()) {
    const text = `${c.tid} ${c.label}`;
    if (!micDone && /toggle-mute|microfone|microphone|\bmic\b|mic-/i.test(text)) {
      micDone = true;
      if (c.checked) picks.push(i);
    } else if (!camDone && /toggle-video|camera|câmera|c[aâ]mera|video/i.test(text)) {
      camDone = true;
      if (c.checked !== useLogoCamera) picks.push(i);
    }
  }
  return picks;
}

/** The page script that reads the pre-join toggles and clicks what `teamsPreJoinClicks` decides. */
export function teamsPreJoinTogglesScript(useLogoCamera: boolean): string {
  return `(() => {
    const decide = ${teamsPreJoinClicks.toString()};
    const els = [...document.querySelectorAll("input[type='checkbox'], [role='switch'], button")].filter((el) => {
      const text = (el.getAttribute("data-tid") || "") + " " + (el.getAttribute("aria-label") || el.getAttribute("title") || "");
      return /toggle-mute|toggle-video|micro|\\bmic|camera|câmera|video/i.test(text) && (el.hasAttribute("aria-checked") || el.hasAttribute("aria-pressed") || el.type === "checkbox");
    });
    const controls = els.map((el) => ({
      tid: el.getAttribute("data-tid") || "",
      label: (el.getAttribute("aria-label") || el.getAttribute("title") || "").trim(),
      checked: el.getAttribute("aria-checked") === "true" || el.getAttribute("aria-pressed") === "true" || el.checked === true,
    }));
    for (const i of decide(controls, ${JSON.stringify(useLogoCamera)})) els[i].click();
    return controls.length;
  })()`;
}

/**
 * Shared plain-JS DOM helpers injected into Teams page evaluations.
 * All queries check visibility so hidden elements (e.g., hidden textareas or unmounted panels) never fool the driver.
 */
const TEAMS_DOM_HELPERS = `
  const norm = (s) => String(s || "").replace(/[\\u200B-\\u200D\\uFEFF]/g, "").replace(/\\s+/g, " ").trim();

  const styleVisCache = new Map();
  const isStyleVisible = (el) => {
    if (!el || !(el instanceof Element)) return false;
    if (el === document.documentElement) return true;
    const cached = styleVisCache.get(el);
    if (cached !== undefined) return cached;
    if (el.hasAttribute("hidden") || el.getAttribute("aria-hidden") === "true") {
      styleVisCache.set(el, false);
      return false;
    }
    const st = getComputedStyle(el);
    if (st.display === "none" || st.visibility === "hidden" || Number(st.opacity) === 0) {
      styleVisCache.set(el, false);
      return false;
    }
    const ok = isStyleVisible(el.parentElement);
    styleVisCache.set(el, ok);
    return ok;
  };

  const visCache = new Map();
  const isVisible = (el) => {
    if (!el || !(el instanceof Element)) return false;
    const cached = visCache.get(el);
    if (cached !== undefined) return cached;
    let ok = false;
    if (isStyleVisible(el)) {
      const rect = el.getBoundingClientRect();
      ok = rect.width > 0 && rect.height > 0;
    }
    visCache.set(el, ok);
    return ok;
  };

  const isDisabled = (el) =>
    !el ||
    Boolean(el.disabled) ||
    el.getAttribute("aria-disabled") === "true" ||
    el.getAttribute("contenteditable") === "false";

  const labelOf = (el) =>
    norm(el.getAttribute("aria-label") || el.getAttribute("title") || el.innerText || el.textContent || "");

  const CHAT_PANE_SELECTOR =
    "[data-tid='chat-pane'], [data-tid='message-pane'], [data-tid='chat-pane-list'], [data-tid='chat-pane-compose'], [data-tid='ckeditor']";

  const EDITOR_ANCESTOR_SELECTOR =
    "[data-tid='ckeditor'], [data-tid='ckeditor-replyConversation'], [contenteditable='true'], textarea, input, [role='textbox']";

  const MESSAGE_SELECTORS = [
    "[data-tid='message-body']",
    "[data-tid='chat-pane-message']",
    "[data-tid='chat-pane-item']",
    "[data-tid='chat-pane-list'] [role='listitem']",
  ];

  const SKIP_TEXT_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT"]);

  /** Visible text of the page outside chat panes/messages and editors (for lobby/status/removal checks). */
  const visibleStatusText = () => {
    const root = document.body;
    if (!root || !isStyleVisible(root)) return "";
    const parts = [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        if (node.nodeType === Node.ELEMENT_NODE) {
          if (SKIP_TEXT_TAGS.has(node.tagName)) return NodeFilter.FILTER_REJECT;
          if (node.matches(CHAT_PANE_SELECTOR) || node.matches(EDITOR_ANCESTOR_SELECTOR)) return NodeFilter.FILTER_REJECT;
          if (!isStyleVisible(node)) return NodeFilter.FILTER_REJECT;
          return NodeFilter.FILTER_SKIP;
        }
        return NodeFilter.FILTER_ACCEPT;
      },
    });
    let node;
    while ((node = walker.nextNode())) {
      const parent = node.parentElement;
      if (!parent || !isVisible(parent)) continue;
      const t = norm(node.nodeValue);
      if (t) parts.push(t);
    }
    return parts.join(" ");
  };

  const findPrejoinInput = () => {
    const byTid = document.querySelector(
      "input[data-tid='prejoin-display-name-input'], input#username, input[id*='display-name' i]",
    );
    if (byTid && isVisible(byTid)) return byTid;
    for (const inp of document.querySelectorAll("input")) {
      if (!isVisible(inp)) continue;
      const type = (inp.getAttribute("type") || "text").toLowerCase();
      if (type !== "text" && type !== "") continue;
      const hint = norm(
        (inp.getAttribute("placeholder") || "") + " " + (inp.getAttribute("aria-label") || ""),
      );
      if (/\\b(name|nome|nombre|nom)\\b/i.test(hint)) return inp;
    }
    return null;
  };

  const findPrejoinJoinButton = () => {
    const byTid = document.querySelector("button[data-tid='prejoin-join-button'], button#prejoin-join-button");
    if (byTid && isVisible(byTid)) return byTid;
    const re =
      /^(join now|join meeting|ask to join|ingressar agora|participar agora|pedir para participar|unirse ahora|unirse a la reuni[oó]n|rejoindre maintenant|participer maintenant)$/i;
    for (const b of document.querySelectorAll("button, [role='button']")) {
      if (!isVisible(b)) continue;
      if (re.test(labelOf(b))) return b;
    }
    return null;
  };

  const findLauncherButton = () => {
    const byTid = document.querySelector("button[data-tid='joinOnWeb'], a[data-tid='joinOnWeb']");
    if (byTid && isVisible(byTid)) return byTid;
    const re =
      /continue on this browser|join on the web|continuar neste navegador|ingressar na web|continuar en este (?:explorador|navegador)|unirse en la web|continuer sur ce navigateur|rejoindre sur le web/i;
    for (const el of document.querySelectorAll("button, a, [role='button']")) {
      if (!isVisible(el)) continue;
      if (re.test(labelOf(el))) return el;
    }
    return null;
  };

  const findHangupButton = () => {
    const byTid = document.querySelector("button[data-tid='call-hangup'], button#hangup-button");
    if (byTid && isVisible(byTid)) return byTid;
    const re =
      /^(leave|leave call|leave meeting|hang up|end call|sair|sair da chamada|sair da reuni[aã]o|desligar|encerrar chamada|salir|salir de la llamada|salir de la reuni[oó]n|colgar|quitter|quitter l['’]appel|quitter la r[eé]union|raccrocher)$/i;
    for (const b of document.querySelectorAll("button, [role='button']")) {
      if (!isVisible(b)) continue;
      if (re.test(labelOf(b))) return b;
    }
    return null;
  };

  const findChatButton = () => {
    const byTid = document.querySelector("button[data-tid='chat-button'], button#chat-button");
    if (byTid && isVisible(byTid)) return byTid;
    const re =
      /^(chat|meeting chat|show conversation|open chat|bate-papo|chat da reuni[aã]o|mostrar conversa|abrir bate-papo|abrir chat|conversaci[oó]n|mostrar conversaci[oó]n|chat de la reuni[oó]n|conversation|afficher la conversation|conversation de r[eé]union)$/i;
    for (const b of document.querySelectorAll("button, [role='button']")) {
      if (!isVisible(b)) continue;
      if (re.test(labelOf(b))) return b;
    }
    return null;
  };

  const hasInCallChrome = () => {
    const directSelectors = [
      "button[data-tid='chat-button']",
      "button#chat-button",
      "button[data-tid='roster-button']",
      "button#roster-button",
      "button[data-tid='raise-hand-button']",
      "button[data-tid='reactions-button']",
      "button[data-tid='share-button']",
      "button[data-tid='callingButtons-showMoreBtn']",
      "button[data-tid='more-button']",
      "[data-tid='calling-screen']",
      "[data-tid='call-stage']",
      "[data-tid='call-roster']",
      "[data-tid='roster-participant']",
      "[data-cid='calling-participant-stream']",
      "[data-tid='chat-pane']",
      "[data-tid='chat-pane-list']",
      "[data-tid='ckeditor']",
    ];
    for (const sel of directSelectors) {
      for (const el of document.querySelectorAll(sel)) {
        if (isVisible(el)) return true;
      }
    }
    const labelRe =
      /^(chat|meeting chat|show conversation|open chat|people|participants|show participants|raise|raise hand|react|reactions|share|share screen|bate-papo|mostrar conversa|pessoas|participantes|mostrar participantes|levantar a m[aã]o|reagir|compartilhar|conversaci[oó]n|mostrar conversaci[oó]n|personas|levantar la mano|reaccionar|conversation|afficher la conversation|personnes|afficher les participants|lever la main|r[eé]agir|partager)$/i;
    for (const b of document.querySelectorAll("button, [role='button']")) {
      if (!isVisible(b)) continue;
      if (labelRe.test(labelOf(b))) return true;
    }
    return false;
  };

  const LOBBY_TEXT_RE =
    /someone will let you in shortly|when the meeting starts,\\s*we['’]ll let people know you['’]re waiting|we['’]ve let people in the meeting know you['’]re waiting|waiting in the lobby|you['’]re in the lobby|waiting for someone to let you in|hold on,\\s*we['’]ll let you in|algu[eé]m (?:deixar[aá]|permitir[aá]|vai deixar) voc[eê] entrar|quando a reuni[aã]o come[cç]ar.*avisaremos|avisamos as pessoas na reuni[aã]o que voc[eê] est[aá] esperando|aguardando no lobby|aguardando na sala de espera|alguien (?:le|te) dejar[aá] entrar pronto|cuando comience la reuni[oó]n.*avisaremos|hemos avisado a las personas.*esperando|esperando en la sala de espera|quelqu['’]un vous laissera entrer|lorsque la r[eé]union commencera.*informerons|nous avons inform[eé] les participants.*attendez|en attente dans la salle d['’]attente|en attente dans le lobby/i;

  const DENIED_TEXT_RE =
    /denied access to the meeting|denied your request|request to join (?:was|has been) (?:denied|declined)|not admitted to the meeting|declined your request|acesso [aà] reuni[aã]o foi negado|recusou sua solicita[cç][aã]o|solicita[cç][aã]o para (?:ingressar|participar) foi (?:recusada|negada)|n[aã]o foi admitido na reuni[aã]o|deneg[oó] el acceso a la reuni[oó]n|rechaz[oó] (?:tu|su) solicitud|solicitud para unir(?:te|se) fue (?:rechazada|denegada)|l['’]acc[eè]s [aà] la r[eé]union vous a [eé]t[eé] refus[eé]|a refus[eé] votre demande|demande de participation a [eé]t[eé] refus[eé]e/i;

  const NO_ANSWER_TEXT_RE =
    /no one let you in|no one responded to your request|no one admitted you|timed out waiting in the lobby|waited too long in the lobby|lobby wait timed out|ningu[eé]m deixou voc[eê] entrar|ningu[eé]m respondeu [aà] sua solicita[cç][aã]o|ningu[eé]m permitiu sua entrada|tempo (?:limite )?esgotado (?:na sala de espera|no lobby)|nadie (?:te|le) dej[oó] entrar|nadie respondi[oó] a (?:tu|su) solicitud|se agot[oó] el tiempo de espera en la sala de espera|personne ne vous a laiss[eé] entrer|personne n['’]a r[eé]pondu [aà] votre demande|d[eé]lai d['’]attente d[eé]pass[eé] dans la salle d['’]attente/i;

  const BLOCKED_TEXT_RE =
    /external bots (?:are )?not allowed|bots externos n[aã]o s[aã]o permitidos|bots externos no est[aá]n permitidos|bots externes ne sont pas autoris[eé]s|blocked by (?:your )?organization|bloqueado pela organiza[cç][aã]o|bloqueado por la organizaci[oó]n|bloqu[eé] par votre organisation|guests (?:aren['’]t|are not) allowed in this meeting|convidados n[aã]o s[aã]o permitidos|no se permiten invitados|les invit[eé]s ne sont pas autoris[eé]s|not allowed to join this meeting/i;

  const SIGNIN_WALL_RE =
    /you need to sign in to join this meeting|sign in to join this meeting|only people with an account can join|voc[eê] precisa entrar para participar desta reuni[aã]o|fa[cç]a login para participar desta reuni[aã]o|debes iniciar sesi[oó]n para unirte a esta reuni[oó]n|vous devez vous connecter pour rejoindre cette r[eé]union/i;

  const REMOVED_OR_ENDED_RE =
    /you were removed from (?:the|this) meeting|you['’]ve been removed from (?:the|this) meeting|someone removed you from (?:the|this) meeting|you left the meeting|(?:the|this) meeting has ended|call ended|voc[eê] foi removido da reuni[aã]o|algu[eé]m removeu voc[eê] da reuni[aã]o|voc[eê] saiu da reuni[aã]o|a reuni[aã]o terminou|chamada encerrada|te quitaron de la reuni[oó]n|se le quit[oó] de la reuni[oó]n|saliste de la reuni[oó]n|la reuni[oó]n ha finalizado|llamada finalizada|vous avez [eé]t[eé] (?:supprim[eé]|retir[eé]) de la r[eé]union|vous avez quitt[eé] la r[eé]union|la r[eé]union est termin[eé]e|appel termin[eé]/i;

  const CAPTCHA_RE =
    /\\bcaptcha\\b|verify you are human|prove you are human|i['’]m not a robot|n[aã]o sou um rob[oô]|no soy un robot|je ne suis pas un robot/i;

  const CHAT_DISABLED_RE =
    /chat is turned off|chat has been disabled|chat is disabled|chat is only available to team members|only meeting organizers and presenters can chat|meeting chat is muted|you can['’]t send messages|o chat est[aá] desativado|chat desativado|o bate-papo est[aá] desativado|bate-papo desativado|o chat foi desabilitado|voc[eê] n[aã]o pode enviar mensagens|el chat est[aá] desactivado|chat desactivado|el chat se ha deshabilitado|no (?:puedes|puede) enviar mensajes|le chat est d[eé]sactiv[eé]|la conversation est d[eé]sactiv[eé]e|le chat a [eé]t[eé] d[eé]sactiv[eé]|vous ne pouvez pas envoyer de messages/i;

  const SEND_ERROR_RE =
    /failed to send|message not sent|couldn['’]t send|unable to send|falha ao enviar|n[aã]o foi poss[ií]vel enviar|mensagem n[aã]o enviada|error al enviar|no se pudo enviar|mensaje no enviado|[eé]chec de l['’]envoi|impossible d['’]envoyer|message non envoy[eé]/i;

  const hasVisibleCaptcha = (statusText) => {
    if (CAPTCHA_RE.test(statusText)) return true;
    for (const f of document.querySelectorAll("iframe[src*='captcha' i], iframe[title*='captcha' i], [data-tid*='captcha' i]")) {
      if (isVisible(f)) return true;
    }
    return false;
  };

  const inspectScreen = () => {
    const statusText = visibleStatusText();
    const lobbyEl = document.querySelector(
      "[data-tid='lobby-screen'], [data-tid='prejoin-lobby'], [data-tid='waiting-in-lobby'], [data-cid='lobby-screen'], [data-tid='lobby-message']",
    );
    const endedEl = document.querySelector(
      "[data-tid='call-ended-screen'], [data-tid='removed-from-meeting'], [data-tid='meeting-ended']",
    );
    const inLobby = Boolean((lobbyEl && isVisible(lobbyEl)) || LOBBY_TEXT_RE.test(statusText));
    const inPrejoin = Boolean(findPrejoinInput() || findPrejoinJoinButton());
    const captcha = hasVisibleCaptcha(statusText);
    const blocked = BLOCKED_TEXT_RE.test(statusText);
    const denied = DENIED_TEXT_RE.test(statusText);
    const noAnswer = NO_ANSWER_TEXT_RE.test(statusText);
    const removedOrEnded = Boolean((endedEl && isVisible(endedEl)) || REMOVED_OR_ENDED_RE.test(statusText));
    const signinWall = SIGNIN_WALL_RE.test(statusText);
    const hangup = findHangupButton();
    const inCallChrome = hasInCallChrome();
    const inCall = Boolean(
      !inLobby && !inPrejoin && !removedOrEnded && !denied && !noAnswer && !blocked && hangup && inCallChrome,
    );
    return {
      href: location.href,
      inLobby,
      inPrejoin,
      inCall,
      captcha,
      blocked,
      denied,
      noAnswer,
      removedOrEnded,
      signinWall,
    };
  };

  const findChatEditor = () => {
    const directSelectors = [
      "div[data-tid='ckeditor'] [contenteditable='true']",
      "[data-tid='ckeditor-replyConversation'] [contenteditable='true']",
      "[data-tid='new-message-input']",
      "[data-tid='chat-input'] [contenteditable='true']",
      "[data-tid='chat-input'] textarea",
      "#new-message-input",
      "#chat-input",
    ];
    for (const sel of directSelectors) {
      for (const el of document.querySelectorAll(sel)) {
        if (isVisible(el) && !isDisabled(el)) return el;
      }
    }
    for (const pane of document.querySelectorAll(
      "[data-tid='chat-pane'], [data-tid='chat-pane-compose'], [data-tid='message-pane']",
    )) {
      if (!isVisible(pane)) continue;
      for (const el of pane.querySelectorAll("[role='textbox'][contenteditable='true'], textarea")) {
        if (isVisible(el) && !isDisabled(el)) return el;
      }
    }
    const hintRe =
      /type a (?:new )?message|send a message|digite uma (?:nova )?mensagem|enviar uma mensagem|escrib[ae] un (?:nuevo )?mensaje|tapez un (?:nouveau )?message|saisissez un (?:nouveau )?message/i;
    for (const el of document.querySelectorAll("[role='textbox'][contenteditable='true'], textarea")) {
      if (!isVisible(el) || isDisabled(el)) continue;
      const hint = norm(
        (el.getAttribute("aria-label") || "") +
          " " +
          (el.getAttribute("placeholder") || "") +
          " " +
          (el.getAttribute("data-placeholder") || ""),
      );
      if (hintRe.test(hint)) return el;
    }
    return null;
  };

  const isChatExplicitlyDisabled = () => {
    for (const el of document.querySelectorAll(
      "[data-tid='chat-disabled'], [data-tid='chat-disabled-banner'], [data-tid='chat-pane-disabled']",
    )) {
      if (isVisible(el)) return true;
    }
    for (const pane of document.querySelectorAll(
      "[data-tid='chat-pane'], [data-tid='chat-pane-compose'], [data-tid='message-pane'], [role='alert']",
    )) {
      if (!isVisible(pane)) continue;
      if (CHAT_DISABLED_RE.test(norm(pane.innerText))) return true;
    }
    return false;
  };

  const findSendButton = (editor) => {
    const directSelectors = [
      "button[data-tid='newMessageCommands-send']",
      "button[data-tid='send-message-button']",
      "button[data-tid='chat-send-button']",
      "button#send-message-button",
    ];
    for (const sel of directSelectors) {
      for (const b of document.querySelectorAll(sel)) {
        if (isVisible(b)) return b;
      }
    }
    const excludeRe = /reaction|rea[cç][aã]o|reacci[oó]n|r[eé]action|feedback|coment[aá]rio|commentaire|emoji|sticker|gif/i;
    const sendRe =
      /^(send|send message|send a message|enviar|enviar mensagem|enviar uma mensagem|enviar mensaje|enviar un mensaje|envoyer|envoyer un message|envoyer le message)$/i;
    const scope =
      editor?.closest("[data-tid='chat-pane-compose'], [data-tid='chat-pane'], [data-tid='message-pane']") || document;
    for (const b of scope.querySelectorAll("button, [role='button']")) {
      if (!isVisible(b)) continue;
      const lbl = labelOf(b);
      if (!excludeRe.test(lbl) && sendRe.test(lbl)) return b;
    }
    return null;
  };

  const countChatSendErrors = () => {
    const errorSelectors = [
      "[data-tid='chat-pane'] [data-tid*='error' i]",
      "[data-tid='chat-pane'] [data-tid*='failed' i]",
      "[data-tid='chat-pane-list'] [data-tid*='error' i]",
      "[data-tid='chat-pane-list'] [data-tid*='failed' i]",
      "[data-tid='chat-pane-compose'] [role='alert']",
      "[data-tid='chat-pane'] [role='alert']",
      "[data-tid='message-pane'] [role='alert']",
      "[data-tid='message-error']",
      "[data-tid='message-send-failed']",
    ];
    const seen = new Set();
    let count = 0;
    for (const sel of errorSelectors) {
      for (const el of document.querySelectorAll(sel)) {
        if (seen.has(el) || !isVisible(el)) continue;
        seen.add(el);
        const txt = norm(el.innerText);
        if (txt && SEND_ERROR_RE.test(txt)) count++;
      }
    }
    return count;
  };

  const getMessageElements = (maxVisible = 0) => {
    for (const sel of MESSAGE_SELECTORS) {
      const nodes = document.querySelectorAll(sel);
      if (nodes.length === 0) continue;
      const found = [];
      if (maxVisible > 0) {
        for (let i = nodes.length - 1; i >= 0 && found.length < maxVisible; i--) {
          const el = nodes[i];
          if (!el.closest(EDITOR_ANCESTOR_SELECTOR) && isVisible(el)) found.push(el);
        }
        if (found.length > 0) return found.reverse();
      } else {
        for (let i = 0; i < nodes.length; i++) {
          const el = nodes[i];
          if (!el.closest(EDITOR_ANCESTOR_SELECTOR) && isVisible(el)) found.push(el);
        }
        if (found.length > 0) return found;
      }
    }
    return [];
  };

  const messageHasSendError = (el) => {
    const container = el.closest("[data-tid='chat-pane-item'], [data-tid='chat-pane-message'], [role='listitem']") || el;
    for (const err of container.querySelectorAll("[data-tid*='error' i], [data-tid*='failed' i], [role='alert']")) {
      if (isVisible(err) && SEND_ERROR_RE.test(norm(err.innerText))) return true;
    }
    return false;
  };

  /** Counts visible occurrences of sessionCode strictly outside any editor/input. */
  const countConfirmedMessages = (sessionCode) => {
    const items = getMessageElements();
    if (items.length > 0) {
      let count = 0;
      for (const el of items) {
        if (messageHasSendError(el)) continue;
        const txt = norm(el.innerText);
        if (txt.includes(sessionCode)) count++;
      }
      return count;
    }
    // Fallback when structured message selectors are absent: scan visible text outside editors/inputs.
    const root = document.body;
    if (!root || !isStyleVisible(root)) return 0;
    let combined = "";
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        if (node.nodeType === Node.ELEMENT_NODE) {
          if (SKIP_TEXT_TAGS.has(node.tagName)) return NodeFilter.FILTER_REJECT;
          if (node.matches(EDITOR_ANCESTOR_SELECTOR) || !isStyleVisible(node)) return NodeFilter.FILTER_REJECT;
          return NodeFilter.FILTER_SKIP;
        }
        return NodeFilter.FILTER_ACCEPT;
      },
    });
    let node;
    while ((node = walker.nextNode())) {
      const parent = node.parentElement;
      if (!parent || !isVisible(parent)) continue;
      const t = norm(node.nodeValue);
      if (t) combined += " " + t;
    }
    let count = 0;
    let idx = 0;
    while (sessionCode && (idx = combined.indexOf(sessionCode, idx)) !== -1) {
      count++;
      idx += sessionCode.length;
    }
    return count;
  };

  const readEditorText = (editor) => {
    if (!editor) return "";
    return editor.tagName === "TEXTAREA" ? norm(editor.value) : norm(editor.innerText || editor.textContent);
  };
`;

interface ScreenState {
  href: string;
  inLobby: boolean;
  inPrejoin: boolean;
  inCall: boolean;
  captcha: boolean;
  blocked: boolean;
  denied: boolean;
  noAnswer: boolean;
  removedOrEnded: boolean;
  signinWall: boolean;
}

function classifyHardFailure(st: ScreenState): DriverFailureCode | null {
  if (st.href === "about:blank") return null;
  if (isBrowserErrorUrl(st.href)) return "network";
  if (!isAllowedNavigationUrl("microsoft_teams", st.href)) return "platform_changed";
  if (/login\.microsoftonline\.com|login\.live\.com/i.test(st.href)) return "signin_required";
  if (st.captcha) return "captcha";
  if (st.blocked) return "bot_blocked";
  if (st.denied) return "denied";
  if (st.noAnswer) return "lobby_timeout";
  if (st.signinWall && !st.inLobby && !st.inPrejoin && !st.inCall) return "signin_required";
  return null;
}

/** Runs a script on a page that may be changing under it: one lost to a navigation is run again on the page that came. */
async function steady<T>(browser: BrowserHandle, script: string): Promise<T> {
  for (let left = 4; ; left--) {
    try {
      return await browser.eval<T>(script);
    } catch (error) {
      if (left === 0) throw error;
      await Bun.sleep(500);
    }
  }
}

export function createMicrosoftTeamsDriver(partialTimings: Partial<TeamsTimings> = {}): MeetingPlatformDriver {
  const timings: TeamsTimings = {
    ...TEAMS_TIMINGS,
    ...partialTimings,
  };

  /** The name this session went in with: its own tile is nobody to take notes for, and never company. */
  let ownName = "";

  return {
    platform: "microsoft_teams",
    ...mediaControls(true),

    async joinAndWaitLobby(browser, input, onState, isCancelled) {
      onState("joining");
      ownName = input.displayName;
      await browser.navigate(input.meetingUrl);

      // Poll up to prejoinMs for the pre-join screen to hydrate, clicking through launcher if present.
      const prejoinDeadline = Date.now() + timings.prejoinMs;
      let launcherClicks = 0;
      let lastLauncherClickMs = 0;
      let ready = false;

      while (Date.now() < prejoinDeadline) {
        if (isCancelled()) return { ok: false, reason: "denied" };
        const st = await steady<ScreenState & { hasPrejoinInput: boolean; hasLauncher: boolean }>(
          browser,
          `(() => {
          ${TEAMS_DOM_HELPERS}
          const base = inspectScreen();
          return {
            ...base,
            hasPrejoinInput: Boolean(findPrejoinInput()),
            hasLauncher: Boolean(findLauncherButton()),
          };
        })()`,
        );

        const hardFailure = classifyHardFailure(st);
        if (hardFailure) return { ok: false, reason: hardFailure };

        if (st.hasPrejoinInput) {
          ready = true;
          break;
        }
        if (
          st.hasLauncher &&
          launcherClicks < 3 &&
          (lastLauncherClickMs === 0 || Date.now() - lastLauncherClickMs >= Math.max(1_500, timings.pollMs * 5))
        ) {
          launcherClicks++;
          lastLauncherClickMs = Date.now();
          await steady(
            browser,
            `(() => {
            ${TEAMS_DOM_HELPERS}
            const btn = findLauncherButton();
            if (btn) btn.click();
          })()`,
          );
        }
        await Bun.sleep(timings.pollMs);
      }
      if (!ready) return { ok: false, reason: "platform_changed" };

      // Mic always off; camera on with the static DougBot logo when enabled (clicked on if it starts off), else off.
      await steady(browser, teamsPreJoinTogglesScript(input.useLogoCamera));

      // Fill display name and wait briefly for the Join button to be enabled, then click it.
      const filled = await steady<boolean>(
        browser,
        `(() => {
        ${TEAMS_DOM_HELPERS}
        const inp = findPrejoinInput();
        if (!inp) return false;
        inp.focus();
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
        if (setter) setter.call(inp, ${JSON.stringify(input.displayName)});
        else inp.value = ${JSON.stringify(input.displayName)};
        inp.dispatchEvent(new Event("input", { bubbles: true }));
        inp.dispatchEvent(new Event("change", { bubbles: true }));
        return true;
      })()`,
      );
      if (!filled) return { ok: false, reason: "platform_changed" };

      const joinBtnDeadline = Date.now() + Math.min(5_000, timings.prejoinMs);
      let clickedJoin = false;
      while (Date.now() < joinBtnDeadline) {
        if (isCancelled()) return { ok: false, reason: "denied" };
        clickedJoin = await steady<boolean>(
          browser,
          `(() => {
          ${TEAMS_DOM_HELPERS}
          const btn = findPrejoinJoinButton();
          if (btn && !isDisabled(btn)) {
            btn.click();
            return true;
          }
          return false;
        })()`,
        );
        if (clickedJoin) break;
        await Bun.sleep(Math.min(200, timings.pollMs));
      }
      if (!clickedJoin) return { ok: false, reason: "platform_changed" };

      onState("in_lobby");
      const lobbyDeadline = Date.now() + input.lobbyTimeoutSec * 1000;
      while (Date.now() < lobbyDeadline) {
        if (isCancelled()) return { ok: false, reason: "denied" };
        const st = await steady<ScreenState>(
          browser,
          `(() => {
          ${TEAMS_DOM_HELPERS}
          return inspectScreen();
        })()`,
        );

        const hardFailure = classifyHardFailure(st);
        if (hardFailure) return { ok: false, reason: hardFailure };

        if (st.inCall) {
          if (timings.settleMs > 0) await Bun.sleep(timings.settleMs);
          if (isCancelled()) return { ok: false, reason: "denied" };
          const settled = await steady<ScreenState>(
            browser,
            `(() => {
            ${TEAMS_DOM_HELPERS}
            return inspectScreen();
          })()`,
          );
          const settledFailure = classifyHardFailure(settled);
          if (settledFailure) return { ok: false, reason: settledFailure };
          if (settled.inCall) {
            onState("gating");
            return { ok: true };
          }
        }
        await Bun.sleep(timings.pollMs);
      }
      return { ok: false, reason: "lobby_timeout" satisfies DriverFailureCode };
    },

    async postAndConfirmNotice(browser, notice, sessionCode) {
      // Phase 1: wait for the chat composer to become available (opening the chat panel when closed).
      const chatDeadline = Date.now() + timings.chatMs;
      let lastOpenClickMs = 0;
      let editorReady = false;

      while (Date.now() < chatDeadline) {
        const st = await steady<{
          inCall: boolean;
          hasEditor: boolean;
          chatDisabled: boolean;
          paneOpen: boolean;
          canClickChatBtn: boolean;
        }>(
          browser,
          `(() => {
          ${TEAMS_DOM_HELPERS}
          const screen = inspectScreen();
          const editor = findChatEditor();
          const chatDisabled = isChatExplicitlyDisabled();
          const chatBtn = findChatButton();
          const pane = document.querySelector("[data-tid='chat-pane'], [data-tid='message-pane']");
          const paneOpen = Boolean(
            (pane && isVisible(pane)) ||
            (chatBtn && (chatBtn.getAttribute("aria-pressed") === "true" || chatBtn.getAttribute("aria-expanded") === "true")),
          );
          const canClickChatBtn = Boolean(chatBtn && !isDisabled(chatBtn) && !paneOpen);
          return {
            inCall: screen.inCall,
            hasEditor: Boolean(editor),
            chatDisabled,
            paneOpen,
            canClickChatBtn,
          };
        })()`,
        );

        if (!st.inCall) return { ok: false, reason: "notice_unconfirmed" };
        if (st.chatDisabled) return { ok: false, reason: "chat_closed" };
        if (st.hasEditor) {
          editorReady = true;
          break;
        }
        if (
          st.canClickChatBtn &&
          (lastOpenClickMs === 0 || Date.now() - lastOpenClickMs >= Math.max(3_000, timings.pollMs * 3))
        ) {
          lastOpenClickMs = Date.now();
          await steady(
            browser,
            `(() => {
            ${TEAMS_DOM_HELPERS}
            const btn = findChatButton();
            if (btn && !isDisabled(btn)) btn.click();
          })()`,
          );
        }
        await Bun.sleep(timings.pollMs);
      }
      if (!editorReady) return { ok: false, reason: "chat_closed" };

      // Count already-confirmed messages with this session code so reposts require a new message outside the editor.
      const beforeCount = await steady<number>(
        browser,
        `(() => {
        ${TEAMS_DOM_HELPERS}
        return countConfirmedMessages(${JSON.stringify(sessionCode)});
      })()`,
      );

      const checkConfirmation = (beforeErrorCount: number) =>
        steady<{
          inCall: boolean;
          chatDisabled: boolean;
          confirmed: boolean;
          emptyAfter: boolean;
          hasError: boolean;
        }>(
          browser,
          `(() => {
          ${TEAMS_DOM_HELPERS}
          const screen = inspectScreen();
          const editor = findChatEditor();
          const count = countConfirmedMessages(${JSON.stringify(sessionCode)});
          const errCount = countChatSendErrors();
          return {
            inCall: screen.inCall,
            chatDisabled: isChatExplicitlyDisabled(),
            confirmed: count > ${beforeCount},
            emptyAfter: editor ? readEditorText(editor) === "" : true,
            hasError: errCount > ${beforeErrorCount},
          };
        })()`,
        );

      // Phase 2: post and poll for confirmation; never double-post while Teams is merely slow to show the message.
      let lastErrorBaseline = 0;
      for (let attempt = 1; attempt <= timings.noticeTries; attempt++) {
        if (attempt > 1) {
          const prev = await checkConfirmation(lastErrorBaseline);
          if (prev.chatDisabled) return { ok: false, reason: "chat_closed" };
          if (!prev.inCall) return { ok: false, reason: "notice_unconfirmed" };
          if (prev.confirmed && prev.emptyAfter && !prev.hasError) {
            if (timings.settleMs > 0) await Bun.sleep(timings.settleMs);
            const settled = await checkConfirmation(lastErrorBaseline);
            if (
              settled.inCall &&
              !settled.chatDisabled &&
              settled.confirmed &&
              settled.emptyAfter &&
              !settled.hasError
            ) {
              return { ok: true };
            }
          }
        }

        const beforeErrorCount = await steady<number>(
          browser,
          `(() => {
          ${TEAMS_DOM_HELPERS}
          return countChatSendErrors();
        })()`,
        );
        lastErrorBaseline = beforeErrorCount;

        const typed = await steady<{ ok: boolean; chatDisabled: boolean }>(
          browser,
          `(() => {
          ${TEAMS_DOM_HELPERS}
          if (isChatExplicitlyDisabled()) return { ok: false, chatDisabled: true };
          const editor = findChatEditor();
          if (!editor) return { ok: false, chatDisabled: false };
          editor.focus();
          if (editor.tagName === "TEXTAREA") {
            const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")?.set;
            if (setter) setter.call(editor, ${JSON.stringify(notice)});
            else editor.value = ${JSON.stringify(notice)};
            editor.dispatchEvent(new Event("input", { bubbles: true }));
            editor.dispatchEvent(new Event("change", { bubbles: true }));
          } else {
            const sel = window.getSelection();
            const range = document.createRange();
            range.selectNodeContents(editor);
            sel?.removeAllRanges();
            sel?.addRange(range);
            document.execCommand("delete", false);
            document.execCommand("insertText", false, ${JSON.stringify(notice)});
            if (!readEditorText(editor).includes(${JSON.stringify(sessionCode)})) {
              editor.textContent = ${JSON.stringify(notice)};
              editor.dispatchEvent(new Event("input", { bubbles: true }));
              editor.dispatchEvent(new Event("change", { bubbles: true }));
            }
          }
          return { ok: true, chatDisabled: false };
        })()`,
        );

        if (typed.chatDisabled) return { ok: false, reason: "chat_closed" };
        if (!typed.ok) return { ok: false, reason: "chat_closed" };

        // Wait briefly for Send button to enable after text insertion, then click once.
        const sendBtnDeadline = Date.now() + Math.min(2_000, timings.confirmMs);
        let clickedSend = false;
        while (Date.now() < sendBtnDeadline) {
          clickedSend = await browser
            .eval<boolean>(`(() => {
            ${TEAMS_DOM_HELPERS}
            const editor = findChatEditor();
            const btn = findSendButton(editor);
            if (btn && !isDisabled(btn)) {
              btn.click();
              return true;
            }
            return false;
          })()`)
            .catch(() => true); // Pressed or not, the messages tell: asking again here could send it twice.
          if (clickedSend) break;
          await Bun.sleep(Math.min(100, timings.pollMs));
        }

        if (!clickedSend) {
          await Bun.sleep(timings.pollMs);
          continue;
        }

        // Poll up to confirmMs for the message to appear outside the editor and the editor to clear.
        const confirmDeadline = Date.now() + timings.confirmMs;
        while (Date.now() < confirmDeadline) {
          const st = await checkConfirmation(beforeErrorCount);
          if (st.chatDisabled) return { ok: false, reason: "chat_closed" };
          if (!st.inCall) return { ok: false, reason: "notice_unconfirmed" };
          if (st.hasError) break;
          if (st.confirmed && st.emptyAfter) {
            if (timings.settleMs > 0) await Bun.sleep(timings.settleMs);
            const settled = await checkConfirmation(beforeErrorCount);
            if (settled.chatDisabled) return { ok: false, reason: "chat_closed" };
            if (!settled.inCall) return { ok: false, reason: "notice_unconfirmed" };
            if (settled.hasError) break;
            if (settled.confirmed && settled.emptyAfter) return { ok: true };
          }
          await Bun.sleep(timings.pollMs);
        }
      }

      return { ok: false, reason: "notice_unconfirmed" };
    },

    async observeRoom(browser, sessionCode) {
      const raw = await steady<{
        inCall: boolean;
        chatReadable: boolean;
        chatMessages: string[];
        activeSpeaker: string;
        participants: Array<{ id: string | null; name: string }>;
        tiles: number;
      }>(
        browser,
        `(() => {
        ${TEAMS_DOM_HELPERS}
        const screen = inspectScreen();
        const chatDisabled = isChatExplicitlyDisabled();
        const editor = findChatEditor();
        const chatReadable = Boolean(editor && !chatDisabled);

        // Read chat messages strictly outside the editor; skip the bot's own full transparency notice
        // (which contains sessionCode inside a multi-word sentence) while keeping exact notes stop [code] commands.
        const isShortStop = (s) => /^@?\\s*notes\\s+stop(?:\\s+\\[?[a-z0-9_-]+\\]?)?$/i.test(norm(s));
        const items = getMessageElements(60);
        const chatMessages = [];
        if (items.length > 0) {
          for (const el of items) {
            const full = String(el.innerText || "").trim();
            if (!full) continue;
            if (full.includes(${JSON.stringify(sessionCode)}) && !isShortStop(full)) {
              const lines = full.split("\\n").map(norm).filter(Boolean);
              if (!lines.some((line) => isShortStop(line))) continue;
              for (const line of lines) {
                if (isShortStop(line)) chatMessages.push(line);
              }
              continue;
            }
            chatMessages.push(full);
            for (const line of full.split("\\n")) {
              const trimmed = norm(line);
              if (trimmed) chatMessages.push(trimmed);
            }
          }
        } else {
          const pane = document.querySelector("[data-tid='chat-pane-list'], [data-tid='chat-pane'], [data-tid='message-pane']");
          if (pane && isVisible(pane)) {
            const walker = document.createTreeWalker(pane, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
              acceptNode(node) {
                if (node.nodeType === Node.ELEMENT_NODE) {
                  if (node.matches(EDITOR_ANCESTOR_SELECTOR) || !isStyleVisible(node)) return NodeFilter.FILTER_REJECT;
                  return NodeFilter.FILTER_SKIP;
                }
                return NodeFilter.FILTER_ACCEPT;
              },
            });
            let node;
            while ((node = walker.nextNode())) {
              const parent = node.parentElement;
              if (!parent || !isVisible(parent)) continue;
              const trimmed = norm(node.nodeValue);
              if (trimmed && (!trimmed.includes(${JSON.stringify(sessionCode)}) || isShortStop(trimmed))) {
                chatMessages.push(trimmed);
              }
            }
          }
        }

        const tiles = [
          ...document.querySelectorAll(
            "[data-tid='roster-participant'], [data-cid='calling-participant-stream'], [data-tid='participant-item']",
          ),
        ].filter((el) => isVisible(el));
        const own = ${JSON.stringify(ownName)}.toLowerCase();
        const isOwn = (el) => {
          const name = norm(el.getAttribute("aria-label") || el.innerText || "").toLowerCase();
          return Boolean(own && name.startsWith(own)) || /\\((?:you|voc[eê]|t[uú]|vous)\\)/.test(name);
        };
        const others = tiles.filter((el) => !isOwn(el));
        const participants = others
          .map((el) => ({
            id: el.getAttribute("data-participant-id") || el.getAttribute("id") || null,
            name: norm(el.getAttribute("aria-label") || el.innerText || el.textContent || "").slice(0, 80),
          }))
          .filter((p) => p.name);

        let activeSpeaker = "";
        for (const el of others) {
          if (
            el.getAttribute("data-is-speaking") === "true" ||
            /speaking|falando|hablando|parle/i.test((el.className || "") + " " + (el.getAttribute("aria-label") || ""))
          ) {
            activeSpeaker = norm(el.getAttribute("aria-label") || el.innerText || el.textContent || "").slice(0, 80);
            if (activeSpeaker) break;
          }
        }
        return { inCall: screen.inCall, chatReadable, chatMessages, activeSpeaker, participants, tiles: tiles.length };
      })()`,
      );

      const stopRequested = raw.chatMessages.some((line) => isStopCommand(line, sessionCode));
      return {
        inCall: raw.inCall,
        activeSpeaker: raw.activeSpeaker,
        participants: raw.tiles > 0 ? raw.participants : null,
        // The others and the bot: counting tiles read a room of two as the bot alone wherever Teams leaves its own out.
        totalCount: raw.tiles > 0 ? raw.participants.length + 1 : 0,
        chat: { chatReadable: raw.chatReadable, stopRequested },
      };
    },

    async leaveCall(browser) {
      await browser
        .eval(`(() => {
          ${TEAMS_DOM_HELPERS}
          const btn = findHangupButton();
          if (btn && !isDisabled(btn)) btn.click();
        })()`)
        .catch(() => {});
    },
  };
}

export const microsoftTeamsDriver: MeetingPlatformDriver = createMicrosoftTeamsDriver();
