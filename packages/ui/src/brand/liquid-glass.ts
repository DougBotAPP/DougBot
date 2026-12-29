/**
 * Doug's glass lens, after Apple's macOS and iOS 26
 * glass: the rim of a floating piece bends what is behind it like a lens. The look lives in doug.css (`--dg-*`); this
 * adds what CSS cannot, an SVG displacement filter that backdrop-filter points at through `--dg-lens`.
 *
 * Only engines that apply an SVG filter to the backdrop get it (Chromium). Detected by support, never by user agent:
 * WebKit and Firefox answer no and keep the blur, saturation, rim light and shadow, which read as the same glass.
 * Reduced transparency turns it off. The rim is the same few pixels wide on every piece, so each size gets its own
 * filter (sizes snap to a 4 px grid, so a screen needs only a handful).
 */

/** The pieces that bend: floating glass pills/capsules, never scroll-overlapping overlays or long lists. */
export const LENS_SELECTOR = [".dg-glass", ".ac-tabbar__capsule"].join(", ");

/** Pixels of rim that bend, and how far the rim reaches for what it shows. */
export const LENS_RIM = 14;
export const LENS_BEND = 22;
const STEP = 4;
const MAX_LENS_FILTERS = 24;

export function lensId(width: number, height: number): string {
  return `dg-lens-${width}x${height}`;
}

/** Sizes snap to a 4 px grid so pieces of nearly the same size share a filter. */
export function lensSize(width: number, height: number): { width: number; height: number } {
  const snap = (n: number) => Math.max(STEP * 2, Math.round(n / STEP) * STEP);
  return { width: snap(width), height: snap(height) };
}

/**
 * The displacement map for a piece of this size: red pushes sideways, green up and down, 0.5 is still. The middle stays
 * still; across the last `rim` pixels toward each edge the value ramps away from 0.5, so the rim pulls in what lies just
 * outside it.
 */
export function lensMapSvg(width: number, height: number, rim = LENS_RIM): string {
  const pct = (n: number, of: number) => Math.round(Math.min(50, (n / of) * 100) * 100) / 100;
  const ax = pct(rim, width);
  const ay = pct(rim, height);
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" preserveAspectRatio="none">`,
    "<defs>",
    `<linearGradient id="x" x1="0" x2="1" y1="0" y2="0">`,
    `<stop offset="0%" stop-color="rgb(0,0,0)"/><stop offset="${ax}%" stop-color="rgb(128,0,0)"/>`,
    `<stop offset="${100 - ax}%" stop-color="rgb(128,0,0)"/><stop offset="100%" stop-color="rgb(255,0,0)"/>`,
    "</linearGradient>",
    `<linearGradient id="y" x1="0" x2="0" y1="0" y2="1">`,
    `<stop offset="0%" stop-color="rgb(0,0,0)"/><stop offset="${ay}%" stop-color="rgb(0,128,0)"/>`,
    `<stop offset="${100 - ay}%" stop-color="rgb(0,128,0)"/><stop offset="100%" stop-color="rgb(0,255,0)"/>`,
    "</linearGradient>",
    "</defs>",
    `<rect width="${width}" height="${height}" fill="url(#x)"/>`,
    `<rect width="${width}" height="${height}" fill="url(#y)" style="mix-blend-mode:screen"/>`,
    "</svg>",
  ].join("");
}

/** The filter a piece of this size points its backdrop at, in the piece's own pixels. */
export function lensFilterMarkup(width: number, height: number, bend = LENS_BEND): string {
  const href = `data:image/svg+xml,${encodeURIComponent(lensMapSvg(width, height))}`;
  return [
    `<filter id="${lensId(width, height)}" x="0" y="0" width="${width}" height="${height}" filterUnits="userSpaceOnUse" primitiveUnits="userSpaceOnUse" color-interpolation-filters="sRGB">`,
    `<feImage href="${href}" x="0" y="0" width="${width}" height="${height}" preserveAspectRatio="none" result="map"/>`,
    `<feGaussianBlur in="map" stdDeviation="2" result="soft"/>`,
    `<feDisplacementMap in="SourceGraphic" in2="soft" scale="${bend}" xChannelSelector="R" yChannelSelector="G"/>`,
    "</filter>",
  ].join("");
}

/** True where backdrop-filter takes an SVG filter (Chromium), so the rim can really bend. */
export function lensSupported(
  css: { supports?: (property: string, value: string) => boolean } | undefined = globalThis.CSS,
): boolean {
  try {
    return Boolean(css?.supports?.("backdrop-filter", "url(#dg-lens) blur(1px)"));
  } catch {
    return false;
  }
}

/**
 * Where the lens works on web Chrome outside the `lab` shape, gives every glass piece on the page a filter of its size
 * and keeps it current as pieces come, go and resize; marks `<html data-glass-lens>`. Desktop apps and `lab` skip the
 * SVG displacement filter and observers while keeping CSS glass intact. Returns the cleanup.
 */
export function installLiquidGlass(doc: Document = document): () => void {
  const root = doc.documentElement;
  const win = doc.defaultView;
  const reduced = win?.matchMedia?.("(prefers-reduced-transparency: reduce)").matches === true;
  if (
    !win ||
    root.dataset.desktop ||
    root.dataset.shape === "lab" ||
    root.dataset.desktopRenderer === "cpu" ||
    !lensSupported(win.CSS) ||
    reduced ||
    typeof win.ResizeObserver !== "function"
  ) {
    delete root.dataset.glassLens;
    return () => {};
  }
  const holder = doc.createElementNS("http://www.w3.org/2000/svg", "svg");
  holder.setAttribute("aria-hidden", "true");
  holder.setAttribute("style", "position:absolute;width:0;height:0;overflow:hidden;pointer-events:none");
  const defs = doc.createElementNS("http://www.w3.org/2000/svg", "defs");
  holder.append(defs);
  doc.body.prepend(holder);
  const filters = new Map<string, { node: Element; refs: number }>();
  const elFilter = new WeakMap<Element, string>();

  const evictFilters = () => {
    if (filters.size <= MAX_LENS_FILTERS) return;
    // Prefer evicting unreferenced filters first (oldest LRU), then hard-cap active ones so <defs> stays bounded.
    for (const [id, entry] of filters) {
      if (filters.size <= MAX_LENS_FILTERS) return;
      if (entry.refs <= 0) {
        entry.node.remove();
        filters.delete(id);
      }
    }
    for (const [id, entry] of filters) {
      if (filters.size <= MAX_LENS_FILTERS) return;
      entry.node.remove();
      filters.delete(id);
    }
  };

  const release = (el: Element) => {
    const prevId = elFilter.get(el);
    if (!prevId) return;
    elFilter.delete(el);
    const entry = filters.get(prevId);
    if (entry && entry.refs > 0) entry.refs -= 1;
  };

  // The size the observer reports (its border box), never read again here: a read forced the page's layout.
  const fit = (el: HTMLElement, w: number, h: number) => {
    if (w < 1 || h < 1) return;
    const { width, height } = lensSize(w, h);
    const id = lensId(width, height);
    const prevId = elFilter.get(el);
    if (prevId === id) {
      const existing = filters.get(id);
      if (existing) {
        filters.delete(id);
        filters.set(id, existing);
        return;
      }
    }
    if (prevId) {
      const prev = filters.get(prevId);
      if (prev && prev.refs > 0) prev.refs -= 1;
    }
    const existing = filters.get(id);
    if (existing) {
      existing.refs += 1;
      filters.delete(id);
      filters.set(id, existing);
    } else {
      defs.insertAdjacentHTML("beforeend", lensFilterMarkup(width, height));
      const node = defs.lastElementChild;
      if (node) {
        filters.set(id, { node, refs: 1 });
        evictFilters();
      }
    }
    elFilter.set(el, id);
    el.style.setProperty("--dg-lens", `url(#${id})`);
  };
  const sizes = new win.ResizeObserver((entries) => {
    for (const entry of entries) {
      const box = entry.borderBoxSize?.[0];
      fit(
        entry.target as HTMLElement,
        box ? box.inlineSize : entry.contentRect.width,
        box ? box.blockSize : entry.contentRect.height,
      );
    }
  });
  const watched = new WeakSet<Element>();
  // Fitted by the observer, which reports after layout and before the frame is painted: fitting here too forced a
  // layout for every piece found.
  const take = (el: HTMLElement) => {
    if (watched.has(el)) return;
    watched.add(el);
    sizes.observe(el);
  };
  const drop = (el: Element) => {
    if (!watched.has(el)) return;
    watched.delete(el);
    sizes.unobserve(el);
    release(el);
  };
  const scan = (from: ParentNode) => {
    if (from instanceof win.HTMLElement && from.matches(LENS_SELECTOR)) take(from);
    for (const el of from.querySelectorAll<HTMLElement>(LENS_SELECTOR)) take(el);
  };
  const unscan = (from: ParentNode) => {
    if (from instanceof win.HTMLElement && from.matches(LENS_SELECTOR)) drop(from);
    for (const el of from.querySelectorAll<HTMLElement>(LENS_SELECTOR)) drop(el);
  };
  // Only a new element can bring a piece, and only inside what was added: text arriving (a reply as it is written)
  // searches nothing, and a new message no longer searches the whole page.
  const tree = new win.MutationObserver((records) => {
    for (const record of records) {
      for (const node of record.removedNodes) {
        if (node.nodeType === 1) unscan(node as Element);
      }
      for (const node of record.addedNodes) {
        if (node.nodeType === 1) scan(node as Element);
      }
    }
    evictFilters();
  });
  tree.observe(doc.body, { childList: true, subtree: true });
  scan(doc);
  root.dataset.glassLens = "";
  return () => {
    tree.disconnect();
    sizes.disconnect();
    filters.clear();
    holder.remove();
    delete root.dataset.glassLens;
  };
}
