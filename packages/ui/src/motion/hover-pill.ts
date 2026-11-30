/**
 * The hover pill (the owner, 24 November 2026: "tudo ser pílula, com fluidez num rollover, num dropdown, num click").
 * In a list of choices (the sidebar's places and rows, the rail, segmented controls, menus) one glass pill
 * follows the pointer from item to item on a spring instead of each item lighting up on its own, and follows the
 * keyboard's focus in menus. Not a tab strip: it clips at its hairline and its first label sits on the content's edge
 * with no padding before it, so a pill there was a square box with the words against its side; a tab says hover with
 * its underline instead (components.css). One listener on the document, one pill per list made on first use, transform and size
 * only: nothing re-renders. `prefers-reduced-motion` makes it jump instead of slide (the CSS's transition).
 */

/** Each list, by its selector, and the items inside it the pill lands on. */
const HOSTS: ReadonlyArray<readonly [host: string, item: string]> = [
  [".places", ".places__item"],
  [".sidebar__dock", ".sidebar__item"],
  [".sidebar__me--rail", ":scope > button, :scope > a"],
  [".ac-seg", ".ac-seg__item"],
  [".ac-menu", ".ac-menu__item"],
];

/** An item pressed in a chosen list, until the page under it says it is the chosen one (or a second passes). */
const pressed = new WeakMap<HTMLElement, { item: HTMLElement; until: number }>();

const HOST_SELECTOR = HOSTS.map(([h]) => h).join(", ");
const pills = new WeakMap<HTMLElement, HTMLElement>();

function itemIn(host: HTMLElement, target: Element): HTMLElement | null {
  for (const [h, item] of HOSTS) {
    if (!host.matches(h)) continue;
    for (const candidate of host.querySelectorAll<HTMLElement>(item)) {
      if (candidate === target || candidate.contains(target)) return candidate;
    }
  }
  return null;
}

function pillOf(host: HTMLElement): HTMLElement {
  let pill = pills.get(host);
  if (pill?.isConnected) return pill;
  pill = host.ownerDocument.createElement("span");
  pill.className = "vd-hover-pill";
  pill.setAttribute("aria-hidden", "true");
  if (getComputedStyle(host).position === "static") host.style.position = "relative";
  host.classList.add("vd-hp-host");
  // Last, never first: the list's first child is read as its first row (a tab's `:first-child`, the sidebar keeping a
  // section's heading with its first row in `scroll-edges.ts`), and a pill there pushed a whole section below the fold.
  host.append(pill);
  pills.set(host, pill);
  return pill;
}

/** Whether the item is its list's chosen one: the chosen pill already draws it, so the hover pill stays off it. */
function isChosen(host: HTMLElement, item: HTMLElement): boolean {
  const press = pressed.get(host);
  if (press?.item === item && press.until > performance.now()) return true;
  return CHOSEN.some(([h, chosen]) => host.matches(h) && item.matches(chosen)) || item.matches(OWN_CHOSEN);
}

const hoverItems = new WeakMap<HTMLElement, HTMLElement>();

function moveTo(host: HTMLElement, item: HTMLElement) {
  if (item.matches(":disabled, [aria-disabled='true'], [data-disabled]")) return;
  hoverItems.set(host, item);
  if (isChosen(host, item)) {
    // Two pills on one item read as one pill drawn twice: the chosen one alone stays.
    hide(host);
    return;
  }
  const pill = pillOf(host);
  if (getComputedStyle(item).position === "static") item.style.position = "relative";
  const h = host.getBoundingClientRect();
  const r = item.getBoundingClientRect();
  const x = r.left - h.left - host.clientLeft + host.scrollLeft;
  const y = r.top - h.top - host.clientTop + host.scrollTop;
  const radius = getComputedStyle(item).borderTopLeftRadius;
  const shown = pill.dataset.shown === "true";
  if (!shown) {
    // First landing: appear in place (a small grow), no slide in from the last spot.
    pill.style.transition = "none";
  }
  pill.style.width = `${r.width}px`;
  pill.style.height = `${r.height}px`;
  pill.style.borderRadius = radius;
  pill.style.transform = `translate(${x}px, ${y}px)`;
  if (!shown) {
    void pill.offsetWidth;
    pill.style.transition = "";
    pill.dataset.shown = "true";
  }
}

function hide(host: HTMLElement) {
  const pill = pills.get(host);
  if (pill) pill.dataset.shown = "false";
}

/** Gone at once, no fade: a press leaves one pill on screen, the chosen one sliding, never two. */
function hideNow(host: HTMLElement) {
  const pill = pills.get(host);
  if (!pill) return;
  pill.style.transition = "none";
  pill.dataset.shown = "false";
  void pill.offsetWidth;
  pill.style.transition = "";
}

/** A list that draws its own chosen pill (a segmented control's, a tab strip's): its chosen item, by its state. */
const OWN_CHOSEN = "[aria-checked='true'], [aria-selected='true'], [data-on='true']";

function hostOf(target: EventTarget | null): HTMLElement | null {
  return target instanceof Element ? target.closest<HTMLElement>(HOST_SELECTOR) : null;
}

/**
 * The chosen pill: the list's open item (the page you are on, the open conversation) is drawn by one pill that slides
 * to the new item when the choice changes, instead of one item losing its look and another gaining it. The pill wears
 * the theme's chosen look (vidro.css, so it follows a change of theme) and the item under it goes clear (`.vd-cp-host`).
 * Only the menus of places (the owner, 24 November 2026): the rows of agents and groups keep their own look, no glide.
 */
const CHOSEN: ReadonlyArray<readonly [host: string, chosen: string]> = [
  [".places", ".places__item[aria-current='page']"],
  [".sidebar__dock", ".sidebar__item.active, .sidebar__item[aria-current='page']"],
];
const chosenPills = new WeakMap<HTMLElement, { pill: HTMLElement; item: HTMLElement | null; box: string }>();

function placeChosen(host: HTMLElement, item: HTMLElement) {
  let entry = chosenPills.get(host);
  if (!entry?.pill.isConnected) {
    const pill = host.ownerDocument.createElement("span");
    pill.className = "vd-chosen-pill";
    pill.setAttribute("aria-hidden", "true");
    if (getComputedStyle(host).position === "static") host.style.position = "relative";
    host.append(pill);
    host.classList.add("vd-cp-host");
    entry = { pill, item: null, box: "" };
    chosenPills.set(host, entry);
  }
  if (getComputedStyle(item).position === "static") item.style.position = "relative";
  const h = host.getBoundingClientRect();
  const r = item.getBoundingClientRect();
  const x = r.left - h.left - host.clientLeft + host.scrollLeft;
  const y = r.top - h.top - host.clientTop + host.scrollTop;
  const box = `${x},${y},${r.width},${r.height}`;
  if (entry.item === item && entry.box === box) return;
  const { pill } = entry;
  // A new choice slides; the same item moved by a layout change (the rail opening, a resize) follows at once.
  const slide = entry.item !== null && entry.item !== item && entry.item.isConnected && pill.dataset.shown === "true";
  if (!slide) pill.style.transition = "none";
  pill.style.width = `${r.width}px`;
  pill.style.height = `${r.height}px`;
  pill.style.borderRadius = getComputedStyle(item).borderTopLeftRadius;
  pill.style.transform = `translate(${x}px, ${y}px)`;
  pill.dataset.shown = "true";
  if (!slide) {
    void pill.offsetWidth;
    pill.style.transition = "";
  } else {
    // The slide starts now, at the press, not at the next frame: the new page's render holds the next frame for a
    // few tenths of a second, and the pill sat still that long before it moved. Started, the compositor runs it.
    void getComputedStyle(pill).transform;
  }
  entry.item = item;
  entry.box = box;
}

function syncChosen(doc: Document) {
  for (const [hostSel, chosenSel] of CHOSEN) {
    for (const host of doc.querySelectorAll<HTMLElement>(hostSel)) {
      const press = pressed.get(host);
      if (press && press.until > performance.now() && press.item.isConnected && !press.item.matches(chosenSel)) {
        // The press already sent the pill there; the old choice is still marked until the page changes.
        continue;
      }
      pressed.delete(host);
      const item = host.querySelector<HTMLElement>(chosenSel);
      if (item && item.offsetParent !== null) {
        placeChosen(host, item);
        // A click made the hovered item the chosen one: its hover pill steps aside for the chosen pill arriving.
        if (hoverItems.get(host) === item) hide(host);
      } else {
        const entry = chosenPills.get(host);
        if (entry) {
          entry.pill.dataset.shown = "false";
          entry.item = null;
        }
      }
    }
  }
}

/* The open row's pin (vidro.css `.vd-side-pin`): one lime bar on the sidebar list's edge that slides from the row left
   to the row opened, instead of one bar per row popping in and out. */
const PIN_LIST = ".sidebar:not([data-rail='true']) .sidebar__scroll";
const PIN_ROW = ".sidebar__item[data-status='active']";
const PIN_H = 24;
const pins = new WeakMap<HTMLElement, { pin: HTMLElement; item: HTMLElement | null; y: number }>();

function placePin(list: HTMLElement, item: HTMLElement | null) {
  let entry = pins.get(list);
  if (!entry?.pin.isConnected) {
    if (!item) return;
    const pin = list.ownerDocument.createElement("span");
    pin.className = "vd-side-pin";
    pin.setAttribute("aria-hidden", "true");
    if (getComputedStyle(list).position === "static") list.style.position = "relative";
    list.append(pin);
    entry = { pin, item: null, y: Number.NaN };
    pins.set(list, entry);
  }
  const { pin } = entry;
  if (!item || item.offsetParent === null) {
    pin.dataset.shown = "false";
    entry.item = null;
    return;
  }
  const l = list.getBoundingClientRect();
  const r = item.getBoundingClientRect();
  const x = r.left - l.left - list.clientLeft + list.scrollLeft - 12;
  const y = r.top - l.top - list.clientTop + list.scrollTop + (r.height - PIN_H) / 2;
  if (entry.item === item && entry.y === y) return;
  // A new row slides; the same row moved by the list (a section folding, a resize) follows at once.
  const slide = entry.item !== null && entry.item !== item && entry.item.isConnected && pin.dataset.shown === "true";
  if (!slide) pin.style.transition = "none";
  pin.style.transform = `translate(${x}px, ${y}px)`;
  pin.dataset.shown = "true";
  if (!slide) {
    void pin.offsetWidth;
    pin.style.transition = "";
  } else void getComputedStyle(pin).transform;
  entry.item = item;
  entry.y = y;
}

function syncPin(doc: Document) {
  for (const list of doc.querySelectorAll<HTMLElement>(PIN_LIST)) {
    const press = pressedPin.get(list);
    if (press && press.until > performance.now() && press.item.isConnected && !press.item.matches(PIN_ROW)) continue;
    pressedPin.delete(list);
    placePin(list, list.querySelector<HTMLElement>(PIN_ROW));
  }
}
const pressedPin = new WeakMap<HTMLElement, { item: HTMLElement; until: number }>();

/** Starts the pill on every matching list in the document; returns the cleanup. */
export function installHoverPill(doc: Document = document): () => void {
  let frame = 0;
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const schedule = () => {
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      syncChosen(doc);
      syncPin(doc);
    });
  };
  // A new page settles over a few frames (data, fonts, a scrollbar): look again a little later so the chosen pill
  // never stays a few pixels off its item.
  const settle = () => {
    schedule();
    for (const t of timers) clearTimeout(t);
    timers.clear();
    for (const ms of [120, 360, 800]) {
      const t = setTimeout(() => {
        timers.delete(t);
        schedule();
      }, ms);
      timers.add(t);
    }
  };
  const sizes = typeof ResizeObserver === "function" ? new ResizeObserver(schedule) : null;
  const sized = new WeakSet<HTMLElement>();
  const watchSizes = () => {
    if (!sizes) return;
    for (const [hostSel] of CHOSEN) {
      for (const host of doc.querySelectorAll<HTMLElement>(hostSel)) {
        if (sized.has(host)) continue;
        sized.add(host);
        sizes.observe(host);
      }
    }
  };
  // Only a change in or around the lists it draws on looks again: any class changing anywhere in the app (a message,
  // a presence dot, a reply being written) used to start four rounds of layout reads, a lag on a busy workspace.
  const WATCHED = `${CHOSEN.map(([h]) => h).join(", ")}, .sidebar:not(.lab-side)`;
  const touches = (n: Node) =>
    n.nodeType === 1 && Boolean((n as Element).closest(WATCHED) || (n as Element).querySelector(WATCHED));
  const watch = new MutationObserver((records) => {
    const near = records.some(
      (r) => touches(r.target) || Array.from(r.addedNodes).some(touches) || Array.from(r.removedNodes).some(touches),
    );
    if (!near) return;
    watchSizes();
    // The chosen item changing (a new page, the rail) settles over a few frames; anything else (an unread count, a
    // presence dot) looks once.
    const chose = records.some((r) => r.type === "attributes" && r.attributeName !== "class");
    if (chose) settle();
    else schedule();
  });
  watch.observe(doc.documentElement, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ["aria-current", "data-status", "class", "data-rail", "data-open"],
  });
  const view = doc.defaultView;
  view?.addEventListener("resize", schedule);
  watchSizes();
  schedule();
  // A press moves the chosen pill at once (the page changes after): one pill slides, the hover pill steps aside.
  const press = (e: PointerEvent) => {
    if (e.button !== 0 || !(e.target instanceof Element)) return;
    // A row of the sidebar's list: the pin leaves for it at the press, as the places' pill does.
    const row = e.target.closest<HTMLElement>(".sidebar__scroll .sidebar__item");
    const list = row?.closest<HTMLElement>(PIN_LIST);
    if (row && list && !row.closest(".sidebar__row-acts")) {
      pressedPin.set(list, { item: row, until: performance.now() + 1000 });
      placePin(list, row);
    }
    const host = hostOf(e.target);
    if (!host || host.matches(".ac-menu")) return;
    const item = itemIn(host, e.target);
    if (!item || item.matches(":disabled, [aria-disabled='true']")) return;
    hideNow(host);
    // Until the list marks the pressed item chosen, the hover pill keeps off it.
    pressed.set(host, { item, until: performance.now() + 1000 });
    if (!CHOSEN.some(([h]) => host.matches(h)) || !chosenPills.get(host)?.pill.isConnected) return;
    // It leaves at the press, on its own layer (vidro.css), so it keeps sliding while the new page draws.
    placeChosen(host, item);
  };
  doc.addEventListener("pointerdown", press, { passive: true });
  const over = (e: PointerEvent) => {
    if (e.pointerType === "touch") return;
    const host = hostOf(e.target);
    if (!host || !(e.target instanceof Element)) return;
    const item = itemIn(host, e.target);
    if (item) moveTo(host, item);
  };
  const out = (e: PointerEvent) => {
    const host = hostOf(e.target);
    if (!host) return;
    const to = e.relatedTarget;
    if (to instanceof Node && host.contains(to)) {
      // Still in the list but off every item (a gap, a heading): the pill waits where it is.
      return;
    }
    hide(host);
  };
  const focus = (e: FocusEvent) => {
    const host = hostOf(e.target);
    if (!host?.matches(".ac-menu") || !(e.target instanceof Element)) return;
    const item = itemIn(host, e.target);
    if (item) moveTo(host, item);
  };
  doc.addEventListener("pointerover", over, { passive: true });
  doc.addEventListener("pointerout", out, { passive: true });
  doc.addEventListener("focusin", focus);
  return () => {
    watch.disconnect();
    sizes?.disconnect();
    for (const t of timers) clearTimeout(t);
    view?.removeEventListener("resize", schedule);
    doc.removeEventListener("pointerdown", press);
    if (frame) cancelAnimationFrame(frame);
    doc.removeEventListener("pointerover", over);
    doc.removeEventListener("pointerout", out);
    doc.removeEventListener("focusin", focus);
  };
}
