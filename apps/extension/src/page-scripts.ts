/*
 * What runs inside the person's tab for an agent (docs/adr/doug-0079-person-browser.md), in an isolated world of its
 * own (`Page.createIsolatedWorld`): the page's scripts never see the refs nor these functions. Each function is
 * self-contained (it is sent as its source), takes plain arguments and returns plain values.
 *
 * The page is written in the screen layer's form (`packages/engine/src/screen/observation.ts`): one node per line,
 * indented by nesting, an element the agent can act on with its ref (`- button "Save" [ref=e3]`), a field with its
 * value after a colon, a password's value never.
 */

export interface Snapshot {
  snapshot: string;
  url: string;
  title: string;
}

/** The page as text with refs; refs stay the same for the same element while the document lives. */
export function snapshotPage(maxLines: number): Snapshot {
  type Refs = { map: Map<string, Element>; of: WeakMap<Element, string>; n: number };
  const KEY = Symbol.for("doug.refs");
  const w = window as unknown as Record<symbol, Refs | undefined>;
  const refs: Refs = w[KEY] ?? { map: new Map(), of: new WeakMap(), n: 0 };
  w[KEY] = refs;
  refs.map.clear();
  const lines: string[] = [];
  const clean = (s: string | null | undefined, n = 200) => (s ?? "").replace(/\s+/g, " ").trim().slice(0, n);
  const quote = (s: string) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
  const INTERACTIVE =
    'a[href],button,input:not([type=hidden]),select,textarea,summary,[contenteditable=""],[contenteditable=true],[role=button],[role=link],[role=checkbox],[role=radio],[role=tab],[role=menuitem],[role=menuitemcheckbox],[role=menuitemradio],[role=option],[role=switch],[role=combobox],[role=textbox],[role=searchbox],[role=slider],[role=spinbutton]';
  const PLACES: Record<string, string> = {
    FORM: "form",
    DIALOG: "dialog",
    NAV: "navigation",
    MAIN: "main",
    HEADER: "banner",
    FOOTER: "contentinfo",
    ASIDE: "complementary",
    TABLE: "table",
    TR: "row",
    UL: "list",
    OL: "list",
    LI: "listitem",
    SECTION: "region",
    ARTICLE: "article",
  };
  const PLACE_ROLES = new Set([
    "dialog",
    "alertdialog",
    "form",
    "navigation",
    "main",
    "banner",
    "contentinfo",
    "complementary",
    "region",
    "table",
    "grid",
    "row",
    "list",
    "listitem",
    "menu",
    "menubar",
    "listbox",
    "tablist",
    "tabpanel",
    "toolbar",
    "group",
    "radiogroup",
    "article",
    "search",
  ]);
  const SKIP = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "HEAD", "META", "LINK", "IFRAME", "OBJECT"]);

  const shown = (el: Element) => {
    if (el.getAttribute("aria-hidden") === "true" || (el as HTMLElement).hidden) return false;
    const st = getComputedStyle(el);
    if (st.display === "none" || st.visibility === "hidden" || st.visibility === "collapse") return false;
    return true;
  };
  const labelled = (el: Element) => {
    const by = el.getAttribute("aria-labelledby");
    if (!by) return "";
    return by
      .split(/\s+/)
      .map((id) => document.getElementById(id)?.textContent ?? "")
      .join(" ");
  };
  const fieldLabel = (el: Element) => {
    const id = el.getAttribute("id");
    const label = (id ? document.querySelector(`label[for="${CSS.escape(id)}"]`) : null) ?? el.closest("label");
    if (!label) return "";
    // A label wrapping its field: its own words, not the list's options nor the field's text.
    const words = label.cloneNode(true) as Element;
    for (const control of words.querySelectorAll("select, textarea, input, button")) control.remove();
    return words.textContent ?? "";
  };
  const roleOf = (el: Element): string => {
    const explicit = el.getAttribute("role");
    if (explicit) return explicit.split(/\s+/)[0] as string;
    const tag = el.tagName;
    if (tag === "A") return "link";
    if (tag === "BUTTON" || tag === "SUMMARY") return "button";
    if (tag === "SELECT") return (el as HTMLSelectElement).multiple ? "listbox" : "combobox";
    if (tag === "TEXTAREA") return "textbox";
    if (tag === "INPUT") {
      const t = ((el as HTMLInputElement).type || "text").toLowerCase();
      if (t === "checkbox") return "checkbox";
      if (t === "radio") return "radio";
      if (t === "range") return "slider";
      if (t === "number") return "spinbutton";
      if (t === "search") return "searchbox";
      if (["button", "submit", "reset", "image"].includes(t)) return "button";
      if (t === "file") return "button";
      return "textbox";
    }
    if ((el as HTMLElement).isContentEditable) return "textbox";
    if (/^H[1-6]$/.test(tag)) return "heading";
    if (tag === "IMG") return "img";
    if (tag === "AUDIO") return "audio";
    return PLACES[tag] ?? "";
  };
  const nameOf = (el: Element, role: string): string => {
    const aria = el.getAttribute("aria-label") || labelled(el);
    if (aria.trim()) return clean(aria);
    const tag = el.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
      const input = el as HTMLInputElement;
      if (["button", "submit", "reset"].includes(input.type)) return clean(input.value || input.type);
      if (input.type === "image") return clean(input.alt || "image");
      return clean(fieldLabel(el) || input.placeholder || el.getAttribute("title") || input.name);
    }
    if (tag === "IMG") return clean((el as HTMLImageElement).alt || el.getAttribute("title"));
    if (role === "textbox" || PLACE_ROLES.has(role)) return clean(el.getAttribute("title"));
    return clean((el as HTMLElement).innerText || el.textContent || el.getAttribute("title"), 160);
  };
  const refFor = (el: Element) => {
    let ref = refs.of.get(el);
    if (!ref) {
      refs.n += 1;
      ref = `e${refs.n}`;
      refs.of.set(el, ref);
    }
    refs.map.set(ref, el);
    return ref;
  };
  const push = (depth: number, text: string) => {
    if (lines.length < maxLines) lines.push(`${"  ".repeat(depth)}- ${text}`);
  };

  const element = (el: Element, role: string, depth: number) => {
    const attrs: string[] = [];
    const input = el as HTMLInputElement;
    if (role === "checkbox" || role === "radio" || role === "switch") {
      const on = el.tagName === "INPUT" ? input.checked : el.getAttribute("aria-checked") === "true";
      if (on) attrs.push("checked");
    }
    if (input.disabled || el.getAttribute("aria-disabled") === "true") attrs.push("disabled");
    if (el.getAttribute("aria-expanded") === "true") attrs.push("expanded");
    if (el.getAttribute("aria-selected") === "true") attrs.push("selected");
    if (el.tagName === "INPUT" || el.tagName === "TEXTAREA") {
      if (input.readOnly) attrs.push("readonly");
      // A password, one-time code or card input, whatever its label: a saved contact is never written there.
      const auto = el.getAttribute("autocomplete") ?? "";
      const secret = /\b(current-password|new-password|one-time-code|cc-[a-z-]+)\b/i.test(auto);
      const signInName = /\busername\b/i.test(auto) && !["email", "tel"].includes(input.type);
      if (input.type === "password" || secret || signInName) {
        attrs.push("protected");
      }
    }
    if (document.activeElement === el) attrs.push("focused");
    attrs.push(`ref=${refFor(el)}`);
    let value = "";
    if (el.tagName === "SELECT") {
      const s = el as HTMLSelectElement;
      value = clean(s.selectedOptions[0]?.textContent);
      const options = [...s.options].map((o) => clean(o.textContent, 60)).filter(Boolean);
      if (options.length) value += ` (options: ${options.slice(0, 30).join(" | ")}${options.length > 30 ? " …" : ""})`;
    } else if (role === "textbox" || role === "searchbox" || role === "spinbutton" || role === "combobox") {
      if (input.type === "password") value = input.value ? "••••" : "";
      else if (el.tagName === "INPUT" || el.tagName === "TEXTAREA") value = clean(input.value, 300);
      else if ((el as HTMLElement).isContentEditable) value = clean((el as HTMLElement).innerText, 300);
    }
    const name = nameOf(el, role);
    const href = el.tagName === "A" ? (el as HTMLAnchorElement).href : "";
    const tail = value ? `: ${value}` : href && !href.startsWith("javascript:") ? `: ${href.slice(0, 200)}` : "";
    push(depth, `${role}${name ? ` ${quote(name)}` : ""} [${attrs.join(", ")}]${tail}`);
  };

  const walk = (node: Node, depth: number) => {
    if (lines.length >= maxLines) return;
    if (node.nodeType === Node.TEXT_NODE) {
      const text = clean(node.textContent, 500);
      if (text) push(depth, `text: ${text}`);
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const el = node as Element;
    if (SKIP.has(el.tagName) || !shown(el)) return;
    const role = roleOf(el);
    if (el.matches(INTERACTIVE) || ["button", "link", "checkbox", "radio", "textbox", "combobox"].includes(role)) {
      if (role) return element(el, role, depth);
    }
    // A player the agent can hear (`person_browser_listen`).
    if (el.tagName === "AUDIO") return element(el, role, depth);
    if (role === "heading") {
      const level = el.getAttribute("aria-level") ?? el.tagName.slice(1);
      push(depth, `heading ${quote(clean((el as HTMLElement).innerText, 200))} [level=${level}]`);
      return;
    }
    if (role === "img") {
      const name = nameOf(el, role);
      if (name) push(depth, `img ${quote(name)}`);
      return;
    }
    if (el.tagName === "svg") return;
    const kids = [...el.childNodes, ...((el as HTMLElement).shadowRoot?.childNodes ?? [])];
    // Plain text with nothing to act on inside: one line.
    if (!PLACE_ROLES.has(role) && !el.querySelector(INTERACTIVE) && !(el as HTMLElement).shadowRoot) {
      const text = clean((el as HTMLElement).innerText, 500);
      if (text) push(depth, `text: ${text}`);
      return;
    }
    if (PLACE_ROLES.has(role)) {
      const name = nameOf(el, role);
      push(depth, `${role}${name ? ` ${quote(name)}` : ""}:`);
      for (const k of kids) walk(k, depth + 1);
      return;
    }
    for (const k of kids) walk(k, depth);
  };

  if (document.body) walk(document.body, 0);
  if (lines.length >= maxLines) lines.push("- text: [the page goes on]");
  return { snapshot: lines.join("\n"), url: location.href, title: document.title };
}

/** Where to click an element: scrolled into view, its center, and what covers it there (null: nothing). */
export function pointOf(ref: string): { x: number; y: number; covered: string | null } | { error: string } {
  const KEY = Symbol.for("doug.refs");
  const refs = (window as unknown as Record<symbol, { map: Map<string, Element> } | undefined>)[KEY];
  const el = refs?.map.get(ref);
  if (!el?.isConnected) return { error: `${ref} is no longer on the page: read it again` };
  el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" as ScrollBehavior });
  const r = el.getBoundingClientRect();
  if (r.width === 0 && r.height === 0) return { error: `${ref} has no size on the page (it is hidden)` };
  const x = r.left + Math.min(r.width / 2, Math.max(1, r.width - 1));
  const y = r.top + Math.min(r.height / 2, Math.max(1, r.height - 1));
  const hit = document.elementFromPoint(x, y);
  const mine =
    !hit ||
    hit === el ||
    el.contains(hit) ||
    hit.contains(el) ||
    (el.getRootNode() as ShadowRoot).host === hit ||
    (hit.tagName === "LABEL" && (hit as HTMLLabelElement).control === el);
  const name = hit
    ? `${hit.tagName.toLowerCase()} "${(hit.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 60)}"`
    : "";
  return { x, y, covered: mine ? null : name };
}

/** What an element is now: checked, a field, a list. */
export function stateOf(ref: string): { checked: boolean; field: boolean; select: boolean } | { error: string } {
  const KEY = Symbol.for("doug.refs");
  const el = (window as unknown as Record<symbol, { map: Map<string, Element> } | undefined>)[KEY]?.map.get(ref);
  if (!el?.isConnected) return { error: `${ref} is no longer on the page: read it again` };
  const input = el as HTMLInputElement;
  const checked = el.tagName === "INPUT" ? input.checked : el.getAttribute("aria-checked") === "true";
  const field = el.tagName === "INPUT" || el.tagName === "TEXTAREA" || (el as HTMLElement).isContentEditable;
  return { checked, field, select: el.tagName === "SELECT" };
}

/** Selects what the field holds, so typing replaces it. */
export function selectContents(ref: string): boolean {
  const KEY = Symbol.for("doug.refs");
  const el = (window as unknown as Record<symbol, { map: Map<string, Element> } | undefined>)[KEY]?.map.get(ref);
  if (!el) return false;
  const h = el as HTMLInputElement;
  h.focus();
  if (typeof h.select === "function" && (el.tagName === "INPUT" || el.tagName === "TEXTAREA")) {
    h.select();
    return true;
  }
  const range = document.createRange();
  range.selectNodeContents(el);
  const sel = window.getSelection();
  sel?.removeAllRanges();
  sel?.addRange(range);
  return true;
}

/**
 * Prepares a `fill` target in a single DOM round-trip: selects an option for `<select>`, sets picker inputs directly
 * (`date`, `time`, `datetime-local`, `month`, `week`, `color`, `range`), or scrolls a text field into view and
 * returns its click point and occlusion status for real mouse/keyboard input.
 */
export function prepareFill(
  ref: string,
  text: string,
): { done: true } | { x: number; y: number; covered: string | null } | { error: string } {
  const KEY = Symbol.for("doug.refs");
  const el = (window as unknown as Record<symbol, { map: Map<string, Element> } | undefined>)[KEY]?.map.get(ref);
  if (!el?.isConnected) return { error: `${ref} is no longer on the page: read it again` };
  if (el.tagName === "SELECT") {
    const s = el as HTMLSelectElement;
    const norm = (t: string | null) => (t ?? "").replace(/\s+/g, " ").trim().toLowerCase();
    const w = norm(text);
    const option =
      [...s.options].find((o) => o.value === text) ??
      [...s.options].find((o) => norm(o.textContent) === w) ??
      [...s.options].find((o) => norm(o.textContent).includes(w));
    if (!option) return { error: `the list has no option "${text}"` };
    s.value = option.value;
    s.dispatchEvent(new Event("input", { bubbles: true }));
    s.dispatchEvent(new Event("change", { bubbles: true }));
    return { done: true };
  }
  if (el.tagName === "INPUT") {
    const input = el as HTMLInputElement;
    const kind = input.type;
    if (["date", "time", "datetime-local", "month", "week", "color", "range"].includes(kind)) {
      const two = (n: number) => String(n).padStart(2, "0");
      const timeOf = (t: string): string | null => {
        const m = /(\d{1,2})\s*(?:[:h.]\s*(\d{2}))?\s*(am|pm|a\.m\.|p\.m\.)?/i.exec(t);
        if (!m) return null;
        let h = Number(m[1]);
        const min = Number(m[2] ?? "0");
        const half = (m[3] ?? "").toLowerCase();
        if (half.startsWith("p") && h < 12) h += 12;
        if (half.startsWith("a") && h === 12) h = 0;
        return h < 24 && min < 60 ? `${two(h)}:${two(min)}` : null;
      };
      const dateOf = (t: string): string | null => {
        const iso = /(\d{4})-(\d{1,2})-(\d{1,2})/.exec(t);
        if (iso) return `${iso[1]}-${two(Number(iso[2]))}-${two(Number(iso[3]))}`;
        const m = /(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})/.exec(t);
        if (!m) return null;
        let a = Number(m[1]);
        let b = Number(m[2]);
        if (b > 12 && a <= 12) [a, b] = [b, a];
        const y = m[3]?.length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
        return b >= 1 && b <= 12 && a >= 1 && a <= 31 ? `${y}-${two(b)}-${two(a)}` : null;
      };
      const words = text.trim();
      let value: string | null = words;
      if (kind === "time") value = timeOf(words);
      else if (kind === "date") value = dateOf(words);
      else if (kind === "datetime-local") {
        const d = dateOf(words);
        const rest = d ? words.replace(/\d{4}-\d{1,2}-\d{1,2}|\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}/, "") : "";
        const t = rest.trim() ? timeOf(rest) : "00:00";
        value = d && t ? `${d}T${t}` : null;
      } else if (kind === "month") {
        const m = /(\d{4})-(\d{1,2})/.exec(words) ?? /(\d{1,2})[/.-](\d{4})/.exec(words);
        value = m ? (m[1]?.length === 4 ? `${m[1]}-${two(Number(m[2]))}` : `${m[2]}-${two(Number(m[1]))}`) : null;
      }
      const example: Record<string, string> = {
        time: "19:30",
        date: "10/12/2026",
        "datetime-local": "10/12/2026 19:30",
        month: "12/2026",
        week: "2026-W50",
        color: "#ff8800",
        range: input.min || "0",
      };
      if (value === null) return { error: `${ref} is a ${kind} field: give it like "${example[kind]}"` };
      input.focus();
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      if (setter) setter.call(input, value);
      else input.value = value;
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new Event("change", { bubbles: true }));
      if (input.value === "" && value !== "") {
        return { error: `${ref} didn't take "${words}": give it like "${example[kind]}"` };
      }
      return { done: true };
    }
  }
  el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" as ScrollBehavior });
  const r = el.getBoundingClientRect();
  if (r.width === 0 && r.height === 0) return { error: `${ref} has no size on the page (it is hidden)` };
  const x = r.left + Math.min(r.width / 2, Math.max(1, r.width - 1));
  const y = r.top + Math.min(r.height / 2, Math.max(1, r.height - 1));
  const hit = document.elementFromPoint(x, y);
  const mine =
    !hit ||
    hit === el ||
    el.contains(hit) ||
    hit.contains(el) ||
    (el.getRootNode() as ShadowRoot).host === hit ||
    (hit.tagName === "LABEL" && (hit as HTMLLabelElement).control === el);
  const name = hit
    ? `${hit.tagName.toLowerCase()} "${(hit.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 60)}"`
    : "";
  return { x, y, covered: mine ? null : name };
}

/** Picks an option of a list by its value or visible text; its label, or an error. */
export function chooseOption(ref: string, wanted: string): { chosen: string } | { error: string } {
  const KEY = Symbol.for("doug.refs");
  const el = (window as unknown as Record<symbol, { map: Map<string, Element> } | undefined>)[KEY]?.map.get(ref);
  if (el?.tagName !== "SELECT") return { error: `${ref} is not a list on the page` };
  const s = el as HTMLSelectElement;
  const norm = (t: string | null) => (t ?? "").replace(/\s+/g, " ").trim().toLowerCase();
  const w = norm(wanted);
  const option =
    [...s.options].find((o) => o.value === wanted) ??
    [...s.options].find((o) => norm(o.textContent) === w) ??
    [...s.options].find((o) => norm(o.textContent).includes(w));
  if (!option) return { error: `the list has no option "${wanted}"` };
  s.value = option.value;
  s.dispatchEvent(new Event("input", { bubbles: true }));
  s.dispatchEvent(new Event("change", { bubbles: true }));
  return { chosen: (option.textContent ?? "").trim() };
}

/**
 * Resolves once the page has been quiet for 120 ms (at most 2 s), as the agent's own browser waits
 * (`packages/engine/src/browser/surface.ts`); `lateMs`: time the page gets for its first change after a click.
 */
export function settlePage(lateMs: number, maxMs = 2000): Promise<boolean> {
  // A short quiet of the DOM, and no visible placeholder saying the page is still loading: `aria-busy`, a skeleton or a
  // shimmer (the same rule as the agent's own browser, `settleScript` in the engine). The tab's requests are the
  // driver's to wait for (`network-watch.ts`): this script can't see them.
  const BUSY = '[aria-busy="true"],[class*="skeleton" i],[class*="shimmer" i]';
  const busy = () => {
    for (const el of document.querySelectorAll(BUSY)) {
      if (el.getClientRects().length === 0) continue;
      const st = getComputedStyle(el);
      if (st.visibility !== "hidden" && st.display !== "none") return true;
    }
    return false;
  };
  return new Promise((resolve) => {
    const start = performance.now();
    let last = start;
    let changed = false;
    const obs = new MutationObserver(() => {
      last = performance.now();
      changed = true;
    });
    obs.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
    const tick = () => {
      const now = performance.now();
      const quiet = now - last;
      if ((quiet >= 80 && (changed || now - start >= lateMs) && !busy()) || now - start >= maxMs) {
        obs.disconnect();
        resolve(true);
      } else setTimeout(tick, 40);
    };
    tick();
  });
}

/** The page has its document (not still loading), at most `ms`. */
export function pageLoaded(ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    const start = performance.now();
    const tick = () => {
      if (document.readyState !== "loading" || performance.now() - start >= ms) resolve(true);
      else setTimeout(tick, 50);
    };
    tick();
  });
}

export function viewport(): { width: number; height: number; x: number; y: number } {
  return { width: innerWidth, height: innerHeight, x: scrollX, y: scrollY };
}

/**
 * Whether a click (or Enter) is the step that can't be undone: a form's submit, or a control whose words say send, pay,
 * buy, delete, publish and the like (docs/adr/doug-0079-person-browser.md, "Aprovar envios"). `label`: its words, for
 * the panel's question. Enter counts when it sends a form (a one-line field in one, or Control+Enter).
 */
export function finalOf(
  target: { ref?: string; x?: number; y?: number } | null,
  key: string | null,
): { final: boolean; label: string } {
  const KEY = Symbol.for("doug.refs");
  const map = (window as unknown as Record<symbol, { map: Map<string, Element> } | undefined>)[KEY]?.map;
  const FINAL =
    /\b(enviar|envie|envio|send|submit|pagar|pague|pagamento|pay|comprar|compre|buy|purchase|checkout|finalizar|concluir|confirmar|confirm|excluir|exclua|delete|apagar|apague|remover|remove|publicar|publish|postar|post|assinar|sign|transferir|transfer|reservar|book|order|pedido|contratar|cancelar assinatura|unsubscribe)\b/i;
  const words = (el: Element | null) => {
    if (!el) return "";
    const h = el as HTMLInputElement;
    const text =
      el.getAttribute("aria-label") ||
      (el.tagName === "INPUT" ? h.value || h.name : (el as HTMLElement).innerText) ||
      el.getAttribute("title") ||
      "";
    return text.replace(/\s+/g, " ").trim().slice(0, 80);
  };
  const submitOf = (form: HTMLFormElement | null) =>
    form?.querySelector('button:not([type]), button[type="submit"], input[type="submit"], input[type="image"]') ?? null;
  if (key !== null) {
    const parts = key.toLowerCase().split("+");
    if (parts[parts.length - 1] !== "enter") return { final: false, label: "" };
    const focused = document.activeElement as HTMLElement | null;
    const form = focused?.closest("form") ?? null;
    const oneLine = focused?.tagName === "INPUT";
    const sends =
      form !== null && (oneLine || parts.includes("control") || parts.includes("ctrl") || parts.includes("meta"));
    return { final: sends, label: words(submitOf(form)) || words(focused) || "Enter" };
  }
  if (!target) return { final: false, label: "" };
  const at =
    target.ref !== undefined
      ? (map?.get(target.ref.replace(/^@/, "")) ?? null)
      : document.elementFromPoint(target.x ?? 0, target.y ?? 0);
  if (!at) return { final: false, label: "" };
  const control =
    at.closest(
      'button, a, input[type="submit"], input[type="button"], input[type="image"], [role="button"], [role="link"]',
    ) ?? at;
  const tag = control.tagName;
  const type = (control.getAttribute("type") ?? "").toLowerCase();
  const submits =
    ((tag === "BUTTON" && (type === "" || type === "submit")) ||
      (tag === "INPUT" && (type === "submit" || type === "image"))) &&
    control.closest("form") !== null;
  const label = words(control);
  return { final: submits || FINAL.test(label), label };
}
