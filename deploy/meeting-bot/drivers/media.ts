import type { BrowserHandle } from "../chrome";
import type { MediaObservation } from "./types";

// Runs in a single document. Never replay a toggle after a navigation or while a menu is opening.
async function controls(teams: boolean, action: "observe" | "mic" | "start" | "stop", enabled: boolean, id: string) {
  const media = (window as unknown as { __dougMedia: { getState(): MediaObservation } }).__dougMedia;
  const buttons = () =>
    Array.from(
      document.querySelectorAll<HTMLElement>(
        'button,[role="button"],[role="menuitem"],[role="switch"],[data-tid="share-screen"],#microphone-button',
      ),
    ).filter(
      (b) =>
        b.getClientRects().length &&
        !b.closest('[role="log"],[data-message-id],[data-tid="chat-pane"],[data-participant-id]'),
    );
  const label = (b: HTMLElement) => {
    const direct = (b.ariaLabel || b.dataset.tooltip || b.title || "").trim();
    if (direct) return direct;
    const copy = b.cloneNode(true) as HTMLElement;
    for (const icon of copy.querySelectorAll(
      "i,[class*='google-symbols'],[class*='material-icons'],[aria-hidden='true']",
    ))
      icon.remove();
    return (copy.textContent || b.innerText || "").replace(/\s+/g, " ").trim();
  };
  const match = (re: RegExp) => buttons().find((b) => re.test(label(b)));
  const mic = () =>
    teams
      ? buttons().find((b) => b.id === "microphone-button" || b.dataset.tid === "toggle-mute")
      : buttons().find(
          (b) =>
            /micro|\bmic\b/i.test(label(b)) &&
            (b.hasAttribute("data-is-muted") || /^(turn (on|off)|mute|unmute)/i.test(label(b))),
        );
  function micOn() {
    const b = mic();
    if (!b) return null;
    if (b.dataset.isMuted) return b.dataset.isMuted === "false";
    const l = label(b);
    // "Desativar mudo" / "Desactivar silencio" means currently muted (click to unmute); check before generic "desativar/ativar".
    if (/^(desativar\s+mudo|desactivar\s+(el\s+)?silencio|r[eé]activer\s+le\s+(son|micro))/i.test(l)) return false;
    if (/^(ativar\s+mudo|silenciar|couper\s+le\s+(son|micro))/i.test(l)) return true;
    if (/^(unmute|turn on|ativar|activar|activer)/i.test(l)) return false;
    if (/^(mute|turn off|desativar|desactivar|désactiver)/i.test(l)) return true;
    const attr = b.ariaChecked ?? b.ariaPressed;
    return attr === null ? null : attr === "true";
  }
  const stop = () =>
    buttons().find(
      (b) =>
        /^(stop (presenting|sharing)|parar de (apresentar|compartilhar))/i.test(label(b)) ||
        /^(stop-sharing-button|stop-share-button)$/.test(b.dataset.tid || ""),
    );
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
    const shareBtn = () =>
      teams
        ? buttons().find((b) => b.dataset.tid === "share-button" || b.id === "share-button")
        : match(/^(present now|share (your )?screen|apresentar agora|compartilhar tela)\b/i);
    for (let i = 0; i < 40 && (stop() || !shareBtn()); i++) await wait();
    return true;
  }
  if (state().screenId !== id || stop()) return false;
  const share = teams
    ? buttons().find((b) => b.dataset.tid === "share-button" || b.id === "share-button")
    : match(/^(present now|share (your )?screen|apresentar agora|compartilhar tela)\b/i);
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
          ? /^(screen|tela|pantalla|[eé]cran)(\s|$)/i
          : /^(your entire screen|entire screen|a window|a tab|tela inteira|uma janela|uma guia)\b/i,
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
  function call<T>(browser: BrowserHandle, action: Parameters<typeof controls>[1], enabled = false, id = "") {
    return browser.callOnPage<T>(controls.toString(), [teams, action, enabled, id]);
  }
  return {
    setMicrophone: (browser: BrowserHandle, enabled: boolean) => call<boolean>(browser, "mic", enabled),
    startPresentation: (browser: BrowserHandle, id: string) => call<boolean>(browser, "start", false, id),
    stopPresentation: (browser: BrowserHandle, id: string) => call<boolean>(browser, "stop", false, id),
    observeMedia: (browser: BrowserHandle) => call<MediaObservation>(browser, "observe"),
  };
}
