import { chosenMessage } from "./lang";
import { serverOrigin } from "./protocol";
import { connectTyped, openServers } from "./server-check";

/** The person's theme from the panel's "···": light or dark for good; absent, the system's. */
export const THEME_KEY = "uiTheme";

/**
 * The identity's theme (`tokens.css`): the one the person chose in the panel, else the system's, kept in step when
 * either changes.
 */
export function followTheme(): () => void {
  const media = window.matchMedia("(prefers-color-scheme: light)");
  let chosen: "light" | "dark" | null = null;
  let active = true;
  const apply = () => {
    if (!active) return;
    document.documentElement.dataset.theme = chosen ?? (media.matches ? "light" : "dark");
  };
  apply();
  media.addEventListener("change", apply);
  const read = (value: unknown) => {
    if (!active) return;
    chosen = value === "light" || value === "dark" ? value : null;
    apply();
  };
  void chrome.storage.local.get(THEME_KEY).then(
    (v) => read(v[THEME_KEY]),
    () => undefined,
  );
  const onChanged: Parameters<typeof chrome.storage.onChanged.addListener>[0] = (changes, area) => {
    if (area === "local" && THEME_KEY in changes) read(changes[THEME_KEY]?.newValue);
  };
  chrome.storage.onChanged.addListener(onChanged);
  return () => {
    if (!active) return;
    active = false;
    media.removeEventListener("change", apply);
    chrome.storage.onChanged.removeListener(onChanged);
  };
}

/** Where the server's origin is kept (`chrome.storage.local`). */
export const SERVER_KEY = "server";

export const t = (name: string, sub?: string | string[]) =>
  chosenMessage(name, sub) ?? (chrome.i18n.getMessage(name, sub) || name);

export async function savedServer(): Promise<string | null> {
  const value = (await chrome.storage.local.get(SERVER_KEY))[SERVER_KEY];
  return typeof value === "string" ? serverOrigin(value) : null;
}

/** An element with its class and children (text or elements), the extension's whole UI kit. */
export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Partial<HTMLElementTagNameMap[K]> & { className?: string } = {},
  ...children: (Node | string)[]
): HTMLElementTagNameMap[K] {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

/** DougBot's own servers: the first choice of someone who isn't running theirs. */
export const DOUGBOT_SERVER = "https://dougbot.app";

/**
 * "Conectar ao DougBot" (docs/adr/doug-0078-browser-extension.md, addendum 2026-12-16): dougbot.app, a DougBot already
 * open in one of the person's tabs (a self-hosted one first, as the likelier), or any address typed. Saved only once
 * it answers as DougBot, with Chrome's access asked on the click; `onSaved` gets the origin.
 */
export function setupForm(current: string | null, onSaved: (origin: string) => void): HTMLElement {
  const note = el("p", { className: "note", role: "alert" } as Partial<HTMLParagraphElement>);
  const input = el("input", {
    type: "text",
    id: "server",
    value: current && current !== DOUGBOT_SERVER ? current : "",
    placeholder: "http://192.168.0.10:3000",
    spellcheck: false,
    inputMode: "url",
  });
  const connect = el("button", { type: "submit", className: "secondary" }, t("setupConnect"));
  const cloud: HTMLButtonElement = el(
    "button",
    { type: "button", className: "primary", onclick: () => go(DOUGBOT_SERVER, cloud) },
    t("setupUseHost", "dougbot.app"),
  );
  const found = el("div", { className: "found" });
  let busy = false;

  function go(typed: string, button: HTMLButtonElement) {
    if (busy) return;
    const attempt = connectTyped(typed);
    if (!attempt) {
      note.textContent = t("setupBadAddress");
      return;
    }
    busy = true;
    note.textContent = "";
    const label = button.textContent;
    button.textContent = t("setupChecking");
    void attempt.found.then(async (result) => {
      busy = false;
      button.textContent = label;
      if (result === "denied") note.textContent = t("setupDenied");
      else if (!result.ok)
        note.textContent = t(result.why === "not-dougbot" ? "setupNotDougbot" : "setupUnreachable", result.host);
      else {
        await chrome.storage.local.set({ [SERVER_KEY]: result.origin });
        onSaved(result.origin);
      }
    });
  }

  // A DougBot open in a tab (their own server, usually) goes first, and dougbot.app steps back.
  void openServers(DOUGBOT_SERVER).then((origins) => {
    if (origins.length === 0) return;
    cloud.className = "secondary";
    found.replaceChildren(
      ...origins.map((origin, i) => {
        const b = el("button", { type: "button", className: i === 0 ? "primary" : "secondary" });
        b.textContent = t("setupUseHost", new URL(origin).host);
        b.onclick = () => go(origin, b);
        return b;
      }),
    );
  });

  const form = el(
    "form",
    { className: "view", noValidate: true },
    el("h1", {}, t("setupTitle")),
    el("p", { className: "lead" }, t("setupLead")),
    found,
    cloud,
    el("p", { className: "or" }, t("setupOwnServer")),
    el("label", { htmlFor: "server" }, t("setupField")),
    input,
    el("p", { className: "hint" }, t("setupExample")),
    note,
    connect,
  );
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    go(input.value, connect);
  });
  return form;
}
