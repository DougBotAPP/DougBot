import {
  type BrowserHandle,
  isAllowedNavigationUrl,
  isBrowserErrorUrl,
  isTransientGoogleAuthUrl,
  safeHostOf,
} from "../chrome";
import { isStopCommand } from "../gate";
import { mediaControls } from "./media";
import type { DriverFailureCode, DriverFailureDetail, MeetingPlatformDriver } from "./types";

/**
 * Google Meet guest web driver (docs/adr/doug-0126-meeting-bot.md, addendum 2026-12-15).
 *
 * What the page really shows, and the mistakes this file must not make again:
 * - A guest's page always carries a hidden textarea (reCAPTCHA's answer field). It is never the chat box: only a
 *   visible one counts, or the chat is taken for open and never opened.
 * - "Send a reaction" matches "send". The send button is the one beside the chat box, never the page's first.
 * - The waiting room has a "Leave call" button too. Being in the call takes the call's own controls.
 * - "You can't join this video call" at once is Google's refusal, asked to nobody; a person's has words of its own.
 *   It falls on more than half of a guest's knocks, whatever the server or the browser (measured by Vexa, Apache-2.0,
 *   github.com/Vexa-ai/vexa, whose driver taught this file that and the waiting room): the bot knocks again, as anyone
 *   would. A person's refusal is final. Refused before the form shows is another thing: Meet keeps that one
 *   meeting shut to the bot after too many knocks (some 45 in 12 minutes did it, while another meeting opened from the
 *   same server, 2026-12-15). Knocking on makes it last; the bot waits, and then gives up and says so.
 * - What people write or are called is not the page speaking: once inside, only the call's controls say where the bot
 *   is, and only the chat's own panel is read for the notice and for "notes stop".
 * - Every screen is waited for, never given a fixed sleep.
 * The microphone starts muted, the camera only shows the static logo, and nothing about the browser is disguised.
 */

export interface MeetTimings {
  /** How long the pre-join form may take to be ready. */
  prejoinMs: number;
  pollMs: number;
  /** How long Google's sign-in page may show: with an account, Meet passes through it and comes back. */
  signInMs: number;
  /** Grace period for a transient redirect outside `meet.google.com` before failing with `platform_changed`. */
  elsewhereMs?: number;
  /** How long the call's own screen must hold before the bot believes it was admitted. */
  settleMs: number;
  /**
   * Waits before knocking again after Google's own refusal, which nobody in the call saw: one knock more each. Eight
   * in all: every entry measured came by the eighth, and each refused one makes the next calls' harder.
   */
  refusalRetryDelaysMs: number[];
  /** Waits when Meet refuses before the form even shows: that meeting is shut to the bot for a while. */
  throttledRetryDelaysMs: number[];
  /** How long the chat may take to open. */
  chatMs: number;
  /** How long the notice may take to show in the chat once sent. */
  confirmMs: number;
  noticeTries: number;
  /** How long the bot waits to be out of the call once it pressed to leave. */
  leaveMs: number;
  /** How long a notice on the screen is watched for a send error before it counts. */
  sendErrorMs: number;
}

export const MEET_TIMINGS: MeetTimings = {
  prejoinMs: 60_000,
  pollMs: 1000,
  signInMs: 15_000,
  elsewhereMs: 5_000,
  settleMs: 1500,
  refusalRetryDelaysMs: [2000, 3000, 4000, 6000, 8000, 12_000, 20_000],
  throttledRetryDelaysMs: [30_000, 90_000, 180_000],
  chatMs: 20_000,
  confirmMs: 15_000,
  noticeTries: 3,
  leaveMs: 5000,
  sendErrorMs: 3000,
};

export type MeetScreen =
  | "loading"
  | "prejoin"
  | "waiting"
  | "in_call"
  | "refused_by_person"
  | "refused_by_meet"
  | "no_answer"
  | "ended"
  | "call_error"
  | "captcha"
  | "signin"
  | "google_bounce"
  | "network_error"
  | "elsewhere";

/** The helpers every page script shares. Labels in English (what the bot asks for), Portuguese, Spanish and French. */
const PAGE = String.raw`
  const vis = (el) => Boolean(el) && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden";
  const clean = (t) => (t || "").replace(/[’ʼ]/g, "'").replace(/\s+/g, " ").trim();
  let _cacheButtons = false;
  let _docButtons = null;
  let _labelCache = null;
  const resetButtons = () => { _docButtons = null; _labelCache = null; };
  const label = (el) => {
    if (_labelCache) {
      const cached = _labelCache.get(el);
      if (cached !== undefined) return cached;
      const val = clean(el.getAttribute("aria-label") || el.innerText);
      _labelCache.set(el, val);
      return val;
    }
    return clean(el.getAttribute("aria-label") || el.innerText);
  };
  const ICON_SEL = "i, [class*='google-symbols'], [class*='material-icons'], [aria-hidden='true']";
  // What a button says, without its icon: Meet draws icons as words ("arrow_forward") inside the same text.
  const words = (el) => {
    if (!el.firstElementChild || !el.querySelector(ICON_SEL)) return clean(el.textContent) || label(el);
    const copy = el.cloneNode(true);
    for (const icon of copy.querySelectorAll(ICON_SEL)) icon.remove();
    return clean(copy.textContent) || label(el);
  };
  const buttons = (root) => {
    if (!root && _cacheButtons) {
      if (!_docButtons) {
        _docButtons = [...document.querySelectorAll("button, [role=button]")].filter(vis);
        _labelCache = new Map();
      }
      return _docButtons;
    }
    return [...(root || document).querySelectorAll("button, [role=button]")].filter(vis);
  };
  const pageText = () => clean(document.body ? document.body.innerText : "");
  const LEAVE = /^(leave call|sair da chamada|salir de la llamada|abandonar la llamada|quitter l'appel)/i;
  const leaveButton = () => buttons().find((b) => LEAVE.test(label(b)));
  const CHAT = /^(chat with everyone|conversar com todos|bate-papo com todos|chat com todos|chatear con todos|chat con todos|chatear con todo el mundo|discuter avec tous|discuter avec tout le monde|chat avec tout le monde|in-call messages|mensagens na chamada)/i;
  const chatButton = () => {
    const all = buttons();
    return all.find((b) => b.getAttribute("data-panel-id") === "2") || all.find((b) => CHAT.test(label(b)));
  };
  const SHARE = /^(share screen|present now|apresentar agora|compartilhar tela|presentar ahora|compartir pantalla|présenter maintenant|partager l'écran)/i;
  const shareButton = () => buttons().find((b) => SHARE.test(label(b)));
  // What Meet puts on the tile of who is talking (its own class names, as Vexa reads them): only a hint for the transcript.
  const SPEAKING = ".Oaajhc, .HX2H7, .wEsLMd, .OgVli";
  const isCaptcha = (t) => /recaptcha/i.test((t.name || "") + " " + (t.id || "") + " " + (t.className || ""));
  const chatBox = () => {
    const boxes = [...document.querySelectorAll("textarea")].filter((t) => vis(t) && !isCaptcha(t));
    const named = boxes.find((t) => /messag|mensa(gem|je)/i.test(clean(t.getAttribute("aria-label") || t.placeholder)));
    if (named) return named;
    const b = chatButton();
    const open = b && (b.getAttribute("aria-expanded") === "true" || b.getAttribute("aria-pressed") === "true");
    return open && boxes.length === 1 ? boxes[0] : undefined;
  };
  // Pressed once and left to open: pressing again while the panel is on its way closes it.
  const openChat = () => {
    const b = chatButton();
    const since = Date.now() - (window.__dougChatPress || 0);
    const opening = b && (b.getAttribute("aria-expanded") === "true" || b.getAttribute("aria-pressed") === "true");
    if (!b || chatBox() || since < (opening ? 30000 : 3000)) return;
    window.__dougChatPress = Date.now();
    b.click();
    resetButtons();
  };
  const chatPanel = (knownBox) => {
    const box = knownBox === undefined ? chatBox() : knownBox;
    if (!box) return null;
    const leave = leaveButton();
    let panel = box;
    for (let el = box.parentElement; el && el !== document.body; el = el.parentElement) {
      if ((leave && el.contains(leave)) || el.querySelector("[data-participant-id]")) break;
      panel = el;
    }
    return panel === box ? null : panel;
  };
  const chatText = () => { const p = chatPanel(); return p ? p.innerText || "" : ""; };
  const bare = (t) => (t || "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
  const timesIn = (text, what) => bare(text).split(bare(what)).length - 1;
  const sendButton = (box) => {
    for (let el = box.parentElement, up = 0; el && el !== document.body && up < 8; el = el.parentElement, up++) {
      const b = buttons(el).find((x) => /\b(send|enviar|envoyer)\b/i.test(label(x)) && !/reaction|reaç|reacc|réaction/i.test(label(x)));
      if (b) return b;
    }
    return null;
  };
  const dialogs = () => [...document.querySelectorAll("[role=dialog], [role=alertdialog]")].filter(vis);
  /** Closes what stands over the page. True when it answered a join-consent dialog, which sends the bot on its way. */
  const closeNotices = () => {
    let entered = false;
    const ok = /^(got it|ok|okay|dismiss|continue|continue without microphone and camera|continue without microphone|continue without camera|continue without audio or video|entendi|dispensar|continuar|continuar sem microfone e c[âa]mera|continuar sem microfone|continuar sem c[âa]mera|entendido|descartar|cerrar|continuar sin micr[oó]fono ni c[aá]mara|j'ai compris|compris|ignorer|continuer|continuer sans micro ni cam[eé]ra|close|fechar|fermer)$/i;
    const consentEnter = /^(join now|participar agora|entrar agora|unirse ahora|participer maintenant)$/i;
    const consentContext = /taking notes|gemini|will be shared with|being recorded|est[aá] sendo gravad|anota[çc][õo]es|se est[aá] grabando|en cours d'enregistrement/i;
    for (const d of dialogs()) {
      if (chatBox() && d.contains(chatBox())) continue;
      if (d.querySelector("[role=menu], [role=menuitem]") || /\b(present now|choose what to share|your entire screen|a window|a tab|compartilhar a tela|escolher o que compartilhar|tela inteira|uma janela|uma guia)\b/i.test(label(d) + " " + d.innerText)) continue;
      // "Someone is taking notes", "shared with <notetaker>" and recording notices ask newcomers to confirm joining.
      const enter = consentContext.test(clean(d.innerText)) && buttons(d).find((x) => consentEnter.test(words(x)));
      if (enter) { enter.click(); resetButtons(); entered = true; continue; }
      const b = buttons(d).find((x) => ok.test(words(x)) || ok.test(label(x)));
      if (b) { b.click(); resetButtons(); }
    }
    // Some Meet overlays ("Continue without microphone and camera") render outside role=dialog.
    const noDevice = buttons().find((x) => /^(continue without (microphone and camera|microphone|camera|audio or video)|continuar sem (microfone e c[âa]mera|microfone|c[âa]mera)|continuar sin micr[oó]fono ni c[aá]mara|continuer sans micro ni cam[eé]ra)$/i.test(words(x)));
    if (noDevice) { noDevice.click(); resetButtons(); }
    // Google's cookie consent interstitial (consent.google.com) before redirecting back to Meet.
    if (/^consent\.google\.com$/i.test(location.hostname)) {
      const consent = buttons().find((x) => /^(reject all|accept all|i agree|rejeitar tudo|aceitar tudo|concordo|rechazar todo|aceptar todo|tout refuser|tout accepter)$/i.test(words(x)));
      if (consent) { consent.click(); resetButtons(); }
    }
    return entered;
  };
  const mute = (keepCam) => {
    for (const b of document.querySelectorAll("[data-is-muted='false']")) {
      const l = label(b);
      if (/micro|\bmic\b/i.test(l)) b.click();
      else if (!keepCam && /c[âa]mera|c[áa]mara|caméra/i.test(l)) b.click();
    }
  };
  const nameBox = () => [...document.querySelectorAll("input")].find((i) => vis(i) && !i.disabled && /^(text|)$/i.test(i.getAttribute("type") || ""));
  const JOIN = /(ask to join|join now|join anyway|switch here|join here too|pedir para participar|participar agora|participar mesmo assim|mudar para c[áa]|participar aqui tamb[eé]m|entrar aqui|solicitar unirse|pedir unirse|unirse ahora|cambiar aqu[ií]|unirse aqu[ií] tambi[eé]n|demander à participer|participer maintenant|participer à la réunion|basculer ici|rejoindre ici aussi)$/i;
  const isJoin = (b) => JOIN.test(words(b));
  const joinButton = () =>
    dialogs().flatMap((d) => buttons(d)).find(isJoin) ||
    buttons().find(isJoin) ||
    [...document.querySelectorAll("[role=menuitem]")].filter(vis).find(isJoin);
  const otherWaysButton = () => buttons().find((b) => /^(other ways to join|outras formas de participar)$/i.test(words(b)));
  const GUEST = /(continue (as a|as) ?guest|continuar como convidado|continuar como invitado|continuer en tant qu'invité)$/i;
  const guestButton = () => buttons().find((b) => GUEST.test(words(b)));
  const SAYS = {
    waiting: /asking to (be let in|join)|you'll join the call when|please wait until a meeting host|someone (will let|lets) you in|pedindo para participar|você (vai participar|participará) da chamada quando|aguarde até que (um|o) organizador|solicitando unirse|te unirás a la llamada cuando|espera a que (un|el) organizador|demande (de participation )?en cours|vous (rejoindrez|participerez à) l'appel (quand|lorsqu|dès)/i,
    person: /denied your request|recusou (a )?(sua|seu) (solicitação|pedido)|(sua|seu) (solicitação|pedido) (para participar )?foi (recusad|negad)[ao]|(rechaz|deneg)ó tu solicitud|a refusé votre demande/i,
    noAnswer: /no one responded to your request|ninguém respondeu|nadie (ha respondido|respondió)|personne n'a répondu/i,
    refused: /you can't join this (video )?(call|meeting)|you aren't allowed to join|(você )?não pode participar d[ea]st[ea] (video)?chamada|no puedes unirte a esta (video)?llamada|vous ne pouvez pas (participer à|rejoindre) cet(te)? (appel|visioconférence|réunion)/i,
    ended: /you('ve| have)? (left the (meeting|call)|been removed)|(the|this) (call|meeting) (has )?ended|você (saiu da|foi removid[ao] da)|a (chamada|reunião) (foi encerrada|terminou)|(saliste|has salido|te han (quitado|eliminado)) de la|vous avez (quitté|été (exclu|retiré))/i,
    signin: /sign in to join|you need to sign in|you must be signed in|sign in with a google account|fazer login para participar|faça login para participar|precisa fazer login|inicia sesi[oó]n para unirte|connectez-vous pour participer/i,
    callError: /check your meeting code|invalid video call name|meeting code you entered doesn't work|couldn't start the video call|because of an error|verifique o c[oó]digo da reuni[aã]o|c[oó]digo da reuni[aã]o.*n[aã]o funciona|n[aã]o foi poss[ií]vel iniciar a videochamada|por causa de um erro|comprueba el c[oó]digo de la reuni[oó]n|v[eé]rifiez le code de la r[eé]union/i,
    human: /verify (that )?you('re| are) (a )?human|confirme que você não é um robô|não sou um robô|no soy un robot|je ne suis pas un robot/i,
  };
  const screen = () => {
    if (/^accounts\.google\.com$/i.test(location.hostname)) return "signin";
    const ownsCache = !_cacheButtons;
    if (ownsCache) {
      _cacheButtons = true;
      resetButtons();
    }
    try {
      // Check leave button + admitted flag before serializing document.body.innerText.
      const leave = leaveButton();
      if (leave) {
        // Once inside, a chat line that says "asking to be let in" takes nobody out.
        if (window.__dougAdmitted) return "in_call";
        if ((chatButton() || shareButton()) && !SAYS.waiting.test(pageText())) return "in_call";
        return "waiting";
      }
      const text = pageText();
      const challenge = [...document.querySelectorAll("iframe[src*='recaptcha'][src*='bframe']")].some((f) => vis(f) && f.getBoundingClientRect().height > 150);
      if (challenge || SAYS.human.test(text)) return "captcha";
      if (joinButton() || guestButton() || otherWaysButton()) return "prejoin";
      if (SAYS.person.test(text)) return "refused_by_person";
      if (SAYS.noAnswer.test(text)) return "no_answer";
      if (SAYS.refused.test(text)) return "refused_by_meet";
      if (SAYS.waiting.test(text)) return "waiting";
      if (SAYS.ended.test(text)) return "ended";
      if (SAYS.callError.test(text)) return "call_error";
      if (SAYS.signin.test(text)) return "signin";
      return "loading";
    } finally {
      if (ownsCache) {
        _cacheButtons = false;
        resetButtons();
      }
    }
  };
`;

const inPage = (body: string) => `(async () => { ${PAGE} ${body} })()`;

/** Evaluates on a page that may be changing under it: a script lost to a navigation reads as null, asked again later. */
async function ask<T>(browser: BrowserHandle, body: string): Promise<T | null> {
  try {
    return (await browser.eval<T>(inPage(body))) ?? null;
  } catch {
    return null;
  }
}

async function screenStateOf(browser: BrowserHandle): Promise<{ screen: MeetScreen; host?: string }> {
  const at = await ask<{ href: string; screen: MeetScreen }>(
    browser,
    "return { href: location.href, screen: screen() };",
  );
  if (!at) return { screen: "loading" };
  const host = safeHostOf(at.href);
  if (isBrowserErrorUrl(at.href)) return { screen: "network_error", host };
  if (at.screen === "signin") return { screen: "signin", host };
  if (isAllowedNavigationUrl("google_meet", at.href) || at.href === "") return { screen: at.screen, host };
  if (isTransientGoogleAuthUrl(at.href)) return { screen: "google_bounce", host };
  return { screen: "elsewhere", host };
}

async function screenOf(browser: BrowserHandle): Promise<MeetScreen> {
  return (await screenStateOf(browser)).screen;
}

/** The meeting's address asking for the page in English, so a server abroad reads the same words. */
export function inEnglish(meetingUrl: string): string {
  const url = new URL(meetingUrl);
  url.searchParams.set("hl", "en");
  const authUser = process.env.MEETING_GOOGLE_AUTHUSER;
  if (authUser && /^\d+$/.test(authUser) && !url.searchParams.has("authuser")) {
    url.searchParams.set("authuser", authUser);
  }
  return url.href;
}

type AskOutcome =
  | { ok: true }
  | {
      ok: false;
      reason: DriverFailureCode;
      refusedByMeet?: "asked" | "before_asking";
      noAnswer?: boolean;
      detail?: DriverFailureDetail;
    };

export function createGoogleMeetDriver(partial: Partial<MeetTimings> = {}): MeetingPlatformDriver {
  const t: MeetTimings = { ...MEET_TIMINGS, ...partial };
  const elsewhereMs = partial.elsewhereMs ?? Math.min(MEET_TIMINGS.elsewhereMs ?? 5_000, t.signInMs);

  /** The form filled and sent, whenever it is ready. Ends with the bot asked to come in, or already inside. */
  async function askToJoin(
    browser: BrowserHandle,
    input: Parameters<MeetingPlatformDriver["joinAndWaitLobby"]>[1],
    isCancelled: () => boolean,
  ): Promise<AskOutcome> {
    const until = Date.now() + t.prejoinMs;
    let asked = false;
    let signInSince: number | null = null;
    let elsewhereSince: number | null = null;
    let netErrSince: number | null = null;
    let last: { screen: MeetScreen; host?: string } = { screen: "loading" };
    while (Date.now() < until) {
      if (isCancelled()) return { ok: false, reason: "denied" };
      const st = await screenStateOf(browser);
      last = st;
      const now = st.screen;
      if (now !== "signin" && now !== "google_bounce") signInSince = null;
      if (now !== "elsewhere") elsewhereSince = null;
      if (now !== "network_error") netErrSince = null;
      if (now === "elsewhere") {
        elsewhereSince ??= Date.now();
        if (Date.now() - elsewhereSince >= elsewhereMs) {
          return { ok: false, reason: "platform_changed", detail: { stage: "prejoin", screen: now, host: st.host } };
        }
        await Bun.sleep(t.pollMs);
        continue;
      }
      if (now === "network_error") {
        netErrSince ??= Date.now();
        if (Date.now() - netErrSince >= elsewhereMs) {
          return { ok: false, reason: "network", detail: { stage: "prejoin", screen: now, host: st.host } };
        }
        await Bun.sleep(t.pollMs);
        continue;
      }
      if (now === "call_error") {
        return { ok: false, reason: "network", detail: { stage: "prejoin", screen: now, host: st.host } };
      }
      if (now === "signin" || now === "google_bounce") {
        if (now === "google_bounce") await ask(browser, "return closeNotices();");
        signInSince ??= Date.now();
        if (Date.now() - signInSince >= t.signInMs) {
          return { ok: false, reason: "signin_required", detail: { stage: "prejoin", screen: now, host: st.host } };
        }
        await Bun.sleep(t.pollMs);
        continue;
      }
      if (now === "captcha") return { ok: false, reason: "captcha", detail: { stage: "prejoin", screen: now } };
      if (now === "refused_by_person") return { ok: false, reason: "denied" };
      if (now === "refused_by_meet")
        return { ok: false, reason: "bot_blocked", refusedByMeet: asked ? "asked" : "before_asking" };
      if (now === "no_answer") return { ok: false, reason: "lobby_timeout", noAnswer: true };
      if (now === "waiting" || now === "in_call") return { ok: true };
      if (now === "loading") {
        // A pre-join modal ("Continue without microphone and camera", welcome/consent dialog) can block the form while loading.
        if (await ask<boolean>(browser, "return closeNotices();")) asked = true;
      }
      if (now === "prejoin") {
        const pressed = await ask<boolean>(
          browser,
          `
          if (closeNotices()) return true;
          const box = nameBox();
          mute(${JSON.stringify(input.useLogoCamera)});
          if (box && box.value !== ${JSON.stringify(input.displayName)}) {
            box.focus();
            Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set.call(box, ${JSON.stringify(input.displayName)});
            box.dispatchEvent(new Event("input", { bubbles: true }));
            box.dispatchEvent(new Event("change", { bubbles: true }));
            await new Promise((r) => setTimeout(r, 400));
          }
          const join = joinButton();
          if (!join && guestButton()) { guestButton().click(); return false; }
          if (!join && !box && otherWaysButton()) { otherWaysButton().click(); return false; }
          if (!join || join.disabled || join.getAttribute("aria-disabled") === "true") return false;
          join.click();
          return true;`,
        );
        // Asked: the page takes a moment to turn, and a second press too soon could ask twice.
        if (pressed) {
          asked = true;
          const turned = Date.now() + Math.max(5000, t.pollMs * 5);
          while (Date.now() < turned && !isCancelled()) {
            await Bun.sleep(Math.min(250, t.pollMs));
            if ((await screenOf(browser)) !== "prejoin") break;
            await ask(browser, "return closeNotices();");
          }
          continue;
        }
      }
      await Bun.sleep(t.pollMs);
    }
    return {
      ok: false,
      reason: asked ? "lobby_timeout" : "platform_changed",
      detail: { stage: "prejoin", screen: last.screen, host: last.host },
    };
  }

  /** The waiting room, for as long as it takes, until the call's own screen holds. */
  async function waitForAdmission(
    browser: BrowserHandle,
    deadline: number,
    isCancelled: () => boolean,
  ): Promise<AskOutcome> {
    let inSince: number | null = null;
    let lostSince: number | null = null;
    let signInSince: number | null = null;
    let elsewhereSince: number | null = null;
    let netErrSince: number | null = null;
    while (Date.now() < deadline) {
      if (isCancelled()) return { ok: false, reason: "denied" };
      const st = await screenStateOf(browser);
      const now = st.screen;
      if (now !== "signin" && now !== "google_bounce") signInSince = null;
      if (now !== "elsewhere") elsewhereSince = null;
      if (now !== "network_error") netErrSince = null;
      if (now === "in_call") {
        inSince ??= Date.now();
        if (Date.now() - inSince >= t.settleMs) {
          await ask(browser, "window.__dougAdmitted = true; return true;");
          return { ok: true };
        }
        await Bun.sleep(Math.min(t.pollMs, Math.max(50, t.settleMs / 3)));
        continue;
      }
      inSince = null;
      if (now === "elsewhere") {
        elsewhereSince ??= Date.now();
        if (Date.now() - elsewhereSince >= elsewhereMs) {
          return { ok: false, reason: "platform_changed", detail: { stage: "lobby", screen: now, host: st.host } };
        }
        await Bun.sleep(t.pollMs);
        continue;
      }
      if (now === "network_error") {
        netErrSince ??= Date.now();
        if (Date.now() - netErrSince >= elsewhereMs) {
          return { ok: false, reason: "network", detail: { stage: "lobby", screen: now, host: st.host } };
        }
        await Bun.sleep(t.pollMs);
        continue;
      }
      if (now === "call_error") {
        return { ok: false, reason: "network", detail: { stage: "lobby", screen: now, host: st.host } };
      }
      if (now === "signin" || now === "google_bounce") {
        if (now === "google_bounce") await ask(browser, "return closeNotices();");
        signInSince ??= Date.now();
        if (Date.now() - signInSince >= t.signInMs) {
          return { ok: false, reason: "signin_required", detail: { stage: "lobby", screen: now, host: st.host } };
        }
        await Bun.sleep(t.pollMs);
        continue;
      }
      if (now === "captcha") return { ok: false, reason: "captcha", detail: { stage: "lobby", screen: now } };
      if (now === "refused_by_person") return { ok: false, reason: "denied" };
      if (now === "refused_by_meet") return { ok: false, reason: "bot_blocked", refusedByMeet: "asked" };
      if (now === "no_answer") return { ok: false, reason: "lobby_timeout", noAnswer: true };
      // A notice can cover the waiting room or the call: nothing moves until it is answered.
      await ask(browser, "return closeNotices();");
      // Back at the form, the call over, or a screen nobody knows: given a while, since a page that turns shows these.
      if (now === "waiting") lostSince = null;
      else {
        lostSince ??= Date.now();
        if (Date.now() - lostSince >= t.prejoinMs) {
          return { ok: false, reason: "platform_changed", detail: { stage: "lobby", screen: now, host: st.host } };
        }
      }
      await Bun.sleep(t.pollMs);
    }
    return { ok: false, reason: "lobby_timeout" };
  }

  return {
    platform: "google_meet",
    ...mediaControls(false),

    async joinAndWaitLobby(browser, input, onState, isCancelled) {
      const deadline = Date.now() + input.lobbyTimeoutSec * 1000;
      const delays: Record<"asked" | "before_asking", number[]> = input.knockOnce
        ? { asked: [], before_asking: [] }
        : { asked: [...t.refusalRetryDelaysMs], before_asking: [...t.throttledRetryDelaysMs] };
      for (;;) {
        onState("joining");
        await browser.navigate(inEnglish(input.meetingUrl));
        await Bun.sleep(Math.min(500, t.pollMs));
        let got = await askToJoin(browser, input, isCancelled);
        if (got.ok) {
          if ((await screenOf(browser)) !== "in_call") onState("in_lobby");
          got = await waitForAdmission(browser, deadline, isCancelled);
        }
        if (got.ok) {
          onState("gating");
          return { ok: true };
        }
        // Nobody answered in Meet's own time: the host may only be late, so the bot asks again while it may still wait.
        if (got.noAnswer && Date.now() + t.prejoinMs < deadline) continue;
        // Google's own refusal, which no person gave or saw: the bot knocks again, while it may still wait.
        const wait = got.refusedByMeet ? delays[got.refusedByMeet].shift() : undefined;
        if (wait === undefined || Date.now() + wait >= deadline) {
          return { ok: false, reason: got.reason, ...(got.detail ? { detail: got.detail } : {}) };
        }
        const until = Date.now() + wait;
        while (Date.now() < until) {
          if (isCancelled()) return { ok: false, reason: "denied" };
          await Bun.sleep(Math.min(t.pollMs, Math.max(1, until - Date.now())));
        }
      }
    },

    async postAndConfirmNotice(browser, notice, _sessionCode, opts) {
      // 1. The chat, open and ready to write in.
      const openBy = Date.now() + t.chatMs;
      let box: "ready" | "closed" | "disabled" | null = null;
      while (Date.now() < openBy) {
        box = await ask<"ready" | "closed" | "disabled">(
          browser,
          `
          closeNotices();
          if (!${Boolean(opts?.keepMicOpen)} && !window.__dougMedia?.getState().speechId) mute(true);
          const box = chatBox();
          return !box ? "closed" : box.disabled || box.readOnly ? "disabled" : "ready";`,
        );
        if (box === "ready") break;
        if (box === "closed") await ask(browser, "openChat(); return true;");
        await Bun.sleep(Math.min(300, t.pollMs));
      }
      if (box !== "ready") return { ok: false, reason: "chat_closed" };

      // 2. The notice, sent once: again only when the platform says it didn't go, or never took it from the box.
      const words = JSON.stringify(notice);
      const FAILED = `/couldn't (be )?sen[dt]|not sent|failed to send|wasn't sent|não (foi )?enviada|falha ao enviar|no se (pudo enviar|ha enviado|envió)|non envoyé|échec de l'envoi/gi`;
      const look = () =>
        ask<{ seen: number; lastFailed: boolean; empty: boolean; errors: number }>(
          browser,
          `
          const box = chatBox();
          const chat = clean(chatText());
          const at = chat.lastIndexOf(clean(${words}));
          return {
            seen: timesIn(chat, ${words}),
            lastFailed: at >= 0 && ${FAILED}.test(chat.slice(at)),
            empty: Boolean(box) && clean(box.value) === "",
            errors: (pageText().match(${FAILED}) || []).length,
          };`,
        );
      // The panel may still be drawing earlier lines: the count to beat is the one that holds.
      let before = await look();
      await Bun.sleep(Math.min(600, t.pollMs));
      before = (await look()) ?? before;

      for (let attempt = 0; attempt < t.noticeTries; attempt++) {
        const base = { ...(before ?? { seen: 0, lastFailed: false, empty: true, errors: 0 }) };
        const sent = await ask<boolean>(
          browser,
          `
          const box = chatBox();
          if (!box || box.disabled) return false;
          box.focus();
          Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value").set.call(box, ${words});
          box.dispatchEvent(new Event("input", { bubbles: true }));
          box.dispatchEvent(new Event("change", { bubbles: true }));
          for (let i = 0; i < 20; i++) {
            const b = sendButton(box);
            if (b && !b.disabled && b.getAttribute("aria-disabled") !== "true") { b.click(); return true; }
            await new Promise((r) => setTimeout(r, 150));
          }
          return false;`,
        );
        const confirmBy = Date.now() + (sent ? t.confirmMs : t.pollMs);
        let failed = !sent;
        let left = false;
        let seenSince: number | null = null;
        while (Date.now() < confirmBy || seenSince !== null) {
          const st = await look();
          if (st) {
            left = left || st.empty;
            // An earlier error that cleared no longer hides a new one with the same words.
            base.errors = Math.min(base.errors, st.errors);
            // Under the newest line, it is that line's error, even when an older try left the same words on the page.
            if (st.errors > base.errors || (st.seen > base.seen && st.lastFailed)) {
              failed = true;
              before = st;
              break;
            }
            // On the screen at once does not mean it went: the error, when there is one, comes a moment later.
            if (st.empty && st.seen > base.seen) {
              seenSince ??= Date.now();
              if (Date.now() - seenSince >= t.sendErrorMs) return { ok: true };
            } else seenSince = null;
          } else if (Date.now() >= confirmBy) break;
          await Bun.sleep(Math.min(300, t.pollMs));
        }
        // It left the box and no error came, yet it never showed: saying it twice would be no surer.
        if (left && !failed) break;
      }
      return { ok: false, reason: "notice_unconfirmed" };
    },

    async observeRoom(browser, sessionCode) {
      const raw = await browser.eval<{
        screen: MeetScreen;
        chatReadable: boolean;
        stopLines: string[];
        activeSpeaker: string;
        participants: Array<{ id: string | null; name: string }>;
        total: number;
      }>(
        inPage(`
        _cacheButtons = true;
        resetButtons();
        const at = screen();
        if (at === "in_call") closeNotices();
        const box = chatBox();
        // Someone's press or a new layout can close the panel: the chat is opened again, its notices must be readable.
        if (at === "in_call" && !box) openChat();
        const panel = chatPanel(box);
        const said = panel ? [...panel.querySelectorAll("[data-message-id], [jsname='dTKtvb']")].filter(vis) : [];
        const lines = (said.length > 0 ? said.map((m) => m.innerText || "").join("\\n") : chatText()).split("\\n").map((l) => l.trim());
        const stopLines = lines.filter((l) => l.length < 64 && /notes\\s+stop/i.test(l));
        // Each tile writes its name twice (the label and its tooltip) and holds icons drawn as words.
        const nameOf = (el) => {
          const named = [...el.querySelectorAll("span.notranslate, [data-self-name]")].find((x) => !x.closest("i") && clean(x.textContent));
          return clean(named ? named.textContent : "").slice(0, 80);
        };
        // The bot's own tile (camera or its own presentation tile) is not among the people it lists.
        const isSelf = (el) =>
          Boolean(el.querySelector("button[aria-label='Backgrounds and effects']")) ||
          /visual_effects|\\byou are presenting\\b|\\bvocê está apresentando\\b|\\bestás presentando\\b|\\bvous présentez\\b|\\bshow my screen anyway\\b|(?:you,\\s*presenting|você,\\s*apresentando|tú,\\s*presentando|vous,\\s*présentation)/i.test(el.textContent || "");
        const others = new Map();
        let self = false;
        let activeSpeaker = "";
        for (const el of document.querySelectorAll("[data-participant-id]")) {
          if (isSelf(el)) { self = true; continue; }
          const name = nameOf(el);
          if (!name) continue;
          others.set(el.getAttribute("data-participant-id"), name);
          if (!activeSpeaker && (el.getAttribute("data-is-speaking") === "true" || el.querySelector(SPEAKING))) activeSpeaker = name;
        }
        // The People button's number counts everyone, the bot too — and in Meet, its own presentation adds +1.
        const people = buttons().find((b) => /^(people|pessoas|personas|participants)/i.test(clean(b.textContent)) || /^(people|pessoas|personas|participants)/i.test(label(b)));
        const rawBadge = Number((clean(people ? people.textContent + " " + label(people) : "").match(/\\d+/) || [0])[0]);
        const presentingSelf = Boolean(window.__dougMedia?.getState?.().presenting);
        const badge = presentingSelf && rawBadge > 1 ? rawBadge - 1 : rawBadge;
        const total = Math.max(badge, others.size + (self || others.size > 0 ? 1 : 0));
        return { screen: at, chatReadable: Boolean(box) && !box.disabled, stopLines, activeSpeaker, participants: [...others].map(([id, name]) => ({ id, name })), total };`),
      );
      return {
        inCall: raw.screen === "in_call",
        activeSpeaker: raw.activeSpeaker,
        participants: raw.participants.length > 0 ? raw.participants : null,
        totalCount: raw.total,
        chat: {
          chatReadable: raw.chatReadable,
          stopRequested: raw.stopLines.some((line) => isStopCommand(line, sessionCode)),
        },
      };
    },

    async leaveCall(browser) {
      const left = await ask<boolean>(browser, "const b = leaveButton(); if (b) b.click(); return !b;");
      if (left !== false) return;
      // A browser closed on the click never tells Meet it went: the bot stays on everyone's screen for a minute more.
      const until = Date.now() + t.leaveMs;
      while (Date.now() < until) {
        await Bun.sleep(Math.min(200, t.pollMs));
        if (await ask<boolean>(browser, "return !leaveButton();")) break;
      }
      await Bun.sleep(Math.min(700, t.pollMs));
    },
  };
}

export const googleMeetDriver = createGoogleMeetDriver();
