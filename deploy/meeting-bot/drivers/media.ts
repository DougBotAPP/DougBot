import type { BrowserHandle } from "../chrome";
import type { MediaObservation } from "./types";

// Lightweight observer path: skips full DOM button scans & cloneNode when direct mic selectors match.
function observeControls(teams: boolean) {
  const media = (window as unknown as { __dougMedia: { getState(): MediaObservation } }).__dougMedia;
  const CONTROL_SEL =
    'button,[role="button"],[role="menuitem"],[role="switch"],[data-tid="share-screen"],#microphone-button';
  const EXCLUDE_SEL = '[role="log"],[data-message-id],[data-tid="chat-pane"],[data-participant-id]';
  const ICON_SEL = "i,[class*='google-symbols'],[class*='material-icons'],[aria-hidden='true']";
  const visible = (b: HTMLElement | null): b is HTMLElement =>
    Boolean(b && b.getClientRects().length && !b.closest(EXCLUDE_SEL));
  const fold = (s: string) => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  const directLabel = (b: HTMLElement) => (b.ariaLabel || b.dataset.tooltip || b.title || "").trim();
  const label = (b: HTMLElement) => {
    const direct = directLabel(b);
    if (direct) return direct;
    if (!b.querySelector(ICON_SEL)) return (b.textContent || b.innerText || "").replace(/\s+/g, " ").trim();
    const copy = b.cloneNode(true) as HTMLElement;
    for (const icon of copy.querySelectorAll(ICON_SEL)) icon.remove();
    return (copy.textContent || b.innerText || "").replace(/\s+/g, " ").trim();
  };
  const isMeetMic = (b: HTMLElement, text?: string) => {
    const fl = fold(text ?? label(b));
    return (
      /micro|\bmic\b/i.test(fl) &&
      (b.hasAttribute("data-is-muted") ||
        /^(turn (on|off)|mute|unmute|ativar|desativar|activar|desactivar|silenciar|activer|desactiver|reactiver|couper)/i.test(
          fl,
        ))
    );
  };
  const mic = (): HTMLElement | undefined => {
    if (teams) {
      for (const b of document.querySelectorAll<HTMLElement>('#microphone-button,[data-tid="toggle-mute"]')) {
        if (b.matches(CONTROL_SEL) && visible(b)) return b;
      }
      return undefined;
    }
    for (const b of document.querySelectorAll<HTMLElement>(
      'button[data-is-muted],[role="button"][data-is-muted],[role="switch"][data-is-muted]',
    )) {
      if (visible(b) && isMeetMic(b)) return b;
    }
    // Attribute fast-path before full DOM scan + cloneNode (e.g. localized Meet without data-is-muted).
    for (const b of document.querySelectorAll<HTMLElement>(
      'button[aria-label],[role="button"][aria-label],button[data-tooltip],[role="button"][data-tooltip],button[title],[role="button"][title]',
    )) {
      const direct = directLabel(b);
      if (direct && visible(b) && isMeetMic(b, direct)) return b;
    }
    for (const b of document.querySelectorAll<HTMLElement>(CONTROL_SEL)) {
      if (visible(b) && isMeetMic(b)) return b;
    }
    return undefined;
  };
  const b = mic();
  let micEnabled: boolean | null = null;
  if (b) {
    if (b.dataset.isMuted) micEnabled = b.dataset.isMuted === "false";
    else {
      const fl = fold(label(b));
      if (/^(desativar\s+mudo|desactivar\s+(el\s+)?silencio|reactiver\s+le\s+(son|micro))/i.test(fl))
        micEnabled = false;
      else if (/^(ativar\s+mudo|silenciar|couper\s+le\s+(son|micro))/i.test(fl)) micEnabled = true;
      else if (/^(unmute|turn on|ativar|activar|activer)/i.test(fl)) micEnabled = false;
      else if (/^(mute|turn off|desativar|desactivar|desactiver)/i.test(fl)) micEnabled = true;
      else {
        const attr = b.ariaChecked ?? b.ariaPressed;
        micEnabled = attr === null ? null : attr === "true";
      }
    }
  }
  return { ...media.getState(), micEnabled };
}

// Runs in a single document. Never replay a toggle after a navigation or while a menu is opening.
async function controls(teams: boolean, action: "observe" | "mic" | "start" | "stop", enabled: boolean, id: string) {
  const media = (window as unknown as { __dougMedia: { getState(): MediaObservation } }).__dougMedia;
  const CONTROL_SEL =
    'button,[role="button"],[role="menuitem"],[role="switch"],[data-tid="share-screen"],#microphone-button';
  const EXCLUDE_SEL = '[role="log"],[data-message-id],[data-tid="chat-pane"],[data-participant-id]';
  const ICON_SEL = "i,[class*='google-symbols'],[class*='material-icons'],[aria-hidden='true']";
  const visible = (b: HTMLElement | null): b is HTMLElement =>
    Boolean(b && b.getClientRects().length && !b.closest(EXCLUDE_SEL));
  const buttons = () => Array.from(document.querySelectorAll<HTMLElement>(CONTROL_SEL)).filter((b) => visible(b));
  const fold = (s: string) => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  const label = (b: HTMLElement) => {
    const direct = (b.ariaLabel || b.dataset.tooltip || b.title || "").trim();
    if (direct) return direct;
    if (!b.querySelector(ICON_SEL)) return (b.textContent || b.innerText || "").replace(/\s+/g, " ").trim();
    const copy = b.cloneNode(true) as HTMLElement;
    for (const icon of copy.querySelectorAll(ICON_SEL)) icon.remove();
    return (copy.textContent || b.innerText || "").replace(/\s+/g, " ").trim();
  };
  const match = (re: RegExp) => buttons().find((b) => re.test(fold(label(b))));
  const isMeetMic = (b: HTMLElement) => {
    const fl = fold(label(b));
    return (
      /micro|\bmic\b/i.test(fl) &&
      (b.hasAttribute("data-is-muted") ||
        /^(turn (on|off)|mute|unmute|ativar|desativar|activar|desactivar|silenciar|activer|desactiver|reactiver|couper)/i.test(
          fl,
        ))
    );
  };
  const mic = () => {
    if (teams) {
      for (const b of document.querySelectorAll<HTMLElement>('#microphone-button,[data-tid="toggle-mute"]')) {
        if (b.matches(CONTROL_SEL) && visible(b)) return b;
      }
      return undefined;
    }
    for (const b of document.querySelectorAll<HTMLElement>(
      'button[data-is-muted],[role="button"][data-is-muted],[role="switch"][data-is-muted]',
    )) {
      if (visible(b) && isMeetMic(b)) return b;
    }
    return buttons().find(isMeetMic);
  };
  function micOn() {
    const b = mic();
    if (!b) return null;
    if (b.dataset.isMuted) return b.dataset.isMuted === "false";
    const fl = fold(label(b));
    // "Desativar mudo" / "Desactivar silencio" means currently muted (click to unmute); check before generic "desativar/ativar".
    if (/^(desativar\s+mudo|desactivar\s+(el\s+)?silencio|reactiver\s+le\s+(son|micro))/i.test(fl)) return false;
    if (/^(ativar\s+mudo|silenciar|couper\s+le\s+(son|micro))/i.test(fl)) return true;
    if (/^(unmute|turn on|ativar|activar|activer)/i.test(fl)) return false;
    if (/^(mute|turn off|desativar|desactivar|desactiver)/i.test(fl)) return true;
    const attr = b.ariaChecked ?? b.ariaPressed;
    return attr === null ? null : attr === "true";
  }
  const stop = () =>
    buttons().find(
      (b) =>
        /^(stop (presenting|sharing)|parar de (apresentar|compartilhar)|dejar de (presentar|compartir)|arreter de (presenter|partager)|ne plus presenter)/i.test(
          fold(label(b)),
        ) || /^(stop-sharing-button|stop-share-button)$/.test(b.dataset.tid || ""),
    );
  const SHARE_MEET =
    /^(present now|share (your )?screen|apresentar agora|compartilhar tela|presentar ahora|compartir pantalla|presenter maintenant|partager (votre |l')?ecran)\b/i;
  const shareButton = () =>
    teams ? buttons().find((b) => b.dataset.tid === "share-button" || b.id === "share-button") : match(SHARE_MEET);
  const state = () => ({ ...media.getState(), micEnabled: micOn() });
  const wait = () => new Promise((resolve) => setTimeout(resolve, 50));
  if (action === "observe") return state();
  if (action === "mic") {
    if (micOn() === null) return false;
    if (micOn() !== enabled) mic()?.click();
    for (let i = 0; i < 20; i++) {
      if (micOn() === enabled) return true;
      await wait();
    }
    return false;
  }
  if (action === "stop") {
    if (state().screenId && state().screenId !== id) return false;
    stop()?.click();
    for (let i = 0; i < 40 && (stop() || !shareButton()); i++) await wait();
    return true;
  }
  if (state().screenId !== id || stop()) return false;
  const share = shareButton();
  if (!share) return false;
  share.click();
  let selected = false;
  for (let i = 0; i < 55; i++) {
    const current = state();
    if (current.screenId !== id) return false;
    if (current.presenting) return true;
    if (!selected) {
      const choice = match(
        teams
          ? /^(screen|tela|pantalla|ecran)(\s|$)/i
          : /^(your entire screen|entire screen|a window|a tab|tela inteira|uma janela|uma guia|tu pantalla completa|pantalla completa|una ventana|una pestana|l'integralite de votre ecran|tout votre ecran|une fenetre|un onglet)\b/i,
      );
      if (choice) {
        choice.click();
        selected = true;
      }
    }
    await wait();
  }
  return false;
}

export function mediaControls(teams: boolean) {
  const observeSource = observeControls.toString();
  const controlsSource = controls.toString();
  function call<T>(browser: BrowserHandle, action: Parameters<typeof controls>[1], enabled = false, id = "") {
    return browser.callOnPage<T>(controlsSource, [teams, action, enabled, id]);
  }
  return {
    setMicrophone: (browser: BrowserHandle, enabled: boolean) => call<boolean>(browser, "mic", enabled),
    startPresentation: (browser: BrowserHandle, id: string) => call<boolean>(browser, "start", false, id),
    stopPresentation: (browser: BrowserHandle, id: string) => call<boolean>(browser, "stop", false, id),
    observeMedia: (browser: BrowserHandle) => browser.callOnPage<MediaObservation>(observeSource, [teams]),
  };
}
