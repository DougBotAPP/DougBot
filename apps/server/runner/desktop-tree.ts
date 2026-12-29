import { type BrowserCaptureMark, DESKTOP_AGENT_BROWSER } from "@dougbot/adapters/machine-protocol";
import {
  HELPER_ROOT_PATH,
  HELPER_TEXT_MAX,
  type HelperApp,
  type HelperBox,
  type HelperNode,
  type HelperNodeRef,
  type HelperSnapshot,
  type HelperWindow,
} from "./desktop-helper";

/**
 * The agent's desktop as screen text (ADR 0062 §4): a helper snapshot (the
 * windows from XQueryTree, each app's accessibility tree) as lines like
 * `agent-browser`'s, which the engine's `observeSnapshot` reads:
 *
 *   - toolbar "Panel"
 *     - button "Applications" [pressed, ref=e1]
 *     - button "agent - Thunar" [window, active, ref=e2]
 *   - menu "Applications"
 *     - menuitem "Terminal Emulator" [ref=e3]
 *   - window "agent - Thunar" [active, ref=e4]
 *     - textbox [focused, ref=e5]: "/home/agent/"
 *
 * - Only what shows: nodes that aren't showing, have no size, lie outside
 *   their window, a scrolled pane or the screen, or whose center a window
 *   above covers (tooltips never do) are left out.
 * - Every name and text comes from the screen, window titles too (a web page
 *   sets its window's), so each is redacted (the agent's delivered secrets),
 *   written on one quoted line with `\` and `"` escaped, and `ref=` in it is
 *   broken: no text can pass for an element's ref.
 * - An element keeps its ref across looks (`desktopRefs`, one per desktop).
 */

/** AT-SPI states (`AtspiStateType`): bit n of the first word, or bit n - 32 of the second. */
const STATE = {
  CHECKED: 4,
  EDITABLE: 7,
  ENABLED: 8,
  EXPANDABLE: 9,
  EXPANDED: 10,
  FOCUSED: 12,
  MULTI_LINE: 17,
  PRESSED: 20,
  SELECTED: 23,
  SENSITIVE: 24,
  SHOWING: 25,
  INDETERMINATE: 32,
  IS_DEFAULT: 39,
} as const;

const has = (n: HelperNode, bit: number) => ((bit < 32 ? n.states[0] >>> bit : n.states[1] >>> (bit - 32)) & 1) === 1;

/** AT-SPI role names (older and newer at-spi2 spellings) as one-word roles. */
const ROLES: Record<string, string> = {
  button: "button",
  "push button": "button",
  "push button menu": "button",
  "toggle button": "button",
  "menu item": "menuitem",
  "tearoff menu item": "menuitem",
  "check menu item": "menuitemcheckbox",
  "radio menu item": "menuitemradio",
  menu: "menu",
  "popup menu": "menu",
  "menu bar": "menubar",
  "tool bar": "toolbar",
  "check box": "checkbox",
  switch: "switch",
  "radio button": "radio",
  "combo box": "combobox",
  "password text": "textbox",
  "spin button": "spinbutton",
  slider: "slider",
  "page tab": "tab",
  list: "list",
  "list box": "list",
  "list item": "listitem",
  table: "table",
  "tree table": "table",
  tree: "tree",
  "table row": "row",
  "table cell": "cell",
  "column header": "columnheader",
  "table column header": "columnheader",
  "row header": "rowheader",
  "table row header": "rowheader",
  "tree item": "treeitem",
  link: "link",
  heading: "heading",
  label: "text",
  static: "text",
  caption: "text",
  "accelerator label": "text",
  statusbar: "status",
  "status bar": "status",
  "info bar": "status",
  notification: "alert",
  alert: "alertdialog",
  dialog: "dialog",
  "file chooser": "dialog",
  "font chooser": "dialog",
  "color chooser": "dialog",
  frame: "window",
  window: "window",
  "progress bar": "progressbar",
  "level bar": "meter",
  image: "img",
  icon: "img",
  "document web": "document",
  "document frame": "document",
  "document text": "document",
  "document email": "document",
  "document spreadsheet": "document",
  "document presentation": "document",
  paragraph: "paragraph",
  terminal: "terminal",
  form: "form",
  article: "article",
  landmark: "region",
};

/** Containers that only lay things out: no line of their own (a named one is a group), their children in their place. */
const LAYOUT = new Set([
  "panel",
  "filler",
  "section",
  "grouping",
  "scroll pane",
  "viewport",
  "split pane",
  "layered pane",
  "glass pane",
  "root pane",
  "option pane",
  "internal frame",
  "html container",
  "embedded",
  "redundant object",
  "unknown",
  "directory pane",
  "page",
  "page tab list",
]);
/** Nothing in them to read or act on. */
const SKIPPED = new Set(["separator", "scroll bar", "tool tip", "title bar", "invalid", "desktop icon"]);
/** What scrolls inside them is cut at their edges. */
const CLIPS = new Set(["scroll pane", "viewport"]);
/** Roles an agent acts on: each gets a ref. */
const ELEMENTS = new Set([
  "button",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "checkbox",
  "switch",
  "radio",
  "combobox",
  "textbox",
  "spinbutton",
  "slider",
  "tab",
  "listitem",
  "cell",
  "treeitem",
  "link",
  "terminal",
  "columnheader",
  "rowheader",
]);
const WINDOW_LINES = new Set(["window", "dialog", "alertdialog"]);
const CHECKABLE = new Set(["checkbox", "switch", "radio", "menuitemcheckbox", "menuitemradio"]);
const SELECTABLE = new Set(["tab", "listitem", "cell", "treeitem", "row"]);
const MENUS = new Set(["menu", "popup menu"]);

/** Text one window's lines carry at most; a terminal keeps its last lines. */
export const WINDOW_TEXT_MAX = 4000;
/** An element larger than this share of the screen is an area, not a control: no mark to land a point on. */
const MARK_MAX_SHARE = 0.25;
/** How far from a popup its opener may sit (shadows and borders). */
const OPENER_GAP = 8;

/** One element of a look, to act on it later. */
export interface DesktopTarget {
  role: string;
  name: string;
  /** Its visible part when the look was taken, in screen pixels. */
  box: HelperBox;
  /** Its whole box as its app (or the window manager) gave it then: a fresh one that differs means it moved. */
  extents: HelperBox;
  /** A checkbox, switch or radio: whether it was checked. */
  checked?: boolean;
  /** The element on the accessibility bus; a window's own line has none. */
  node?: HelperNodeRef;
  /** The window it stands for (a window's line, a panel's button for a window): what `activate` takes. */
  xid?: number;
  /** The X window it is drawn in: whatever is stacked above that one covers it. */
  window: number;
  /** Its app's name on the accessibility bus (`xfce4-panel`, `Thunar`), else its window's class. */
  app: string;
  /** It takes text through EditableText. */
  editable?: boolean;
}

export interface DesktopLook {
  /** The screen as lines, for `observeSnapshot`. */
  snapshot: string;
  refs: Record<string, { role: string; name: string }>;
  /** `desktop://<app>/<main|dialog>`: the app in front, and whether its window is a dialog. */
  address: string;
  /** The active window's title. */
  title: string;
  screen: { width: number; height: number };
  /** Elements and their boxes, to land a point found on a screenshot on an element. */
  marks: BrowserCaptureMark[];
  targets: Record<string, DesktopTarget>;
}

export interface DesktopLookOptions {
  /** The agent browser's processes: their windows are one line, since `browser_do` drives them. */
  browserPids?: readonly number[];
  /** The agent's delivered secrets (`agentSecrets`): names and text are redacted before they leave the computer. */
  secrets?: { redact(text: string): string; hold: number } | null;
  /** The snapshot's `textMax`: a text this long was cut by the helper. */
  textMax?: number;
}

/** A desktop's refs: an element keeps its ref across looks, and a ref never names another element. */
export type DesktopRefs = (key: string) => string;

/** The key a window's own line has in `DesktopRefs` (an element's is its bus and path). */
export const windowKey = (xid: number) => `x${xid}`;

/**
 * The refs of one desktop session. `numbered` counts every ref the agent was given: a session that
 * starts again (its elements' keys may come back for other elements) numbers after them, so a number
 * the agent kept from before is stale, never another element.
 */
export function desktopRefs(numbered = { last: 0 }): DesktopRefs {
  // ponytail: holds every element the desktop session showed; prune keys unseen for many looks if sessions grow huge.
  const known = new Map<string, string>();
  return (key) => {
    let ref = known.get(key);
    if (!ref) {
      ref = `e${++numbered.last}`;
      known.set(key, ref);
    }
    return ref;
  };
}

export type Point = [x: number, y: number];

const valid = (b: HelperBox | undefined): b is HelperBox => !!b && b[2] > 0 && b[3] > 0;
export const centerOf = (b: HelperBox): Point => [b[0] + b[2] / 2, b[1] + b[3] / 2];
export const contains = (b: HelperBox, [x, y]: Point) => x >= b[0] && x < b[0] + b[2] && y >= b[1] && y < b[1] + b[3];
const NOWHERE: HelperBox = [0, 0, 0, 0];

export function intersect(a: HelperBox, b: HelperBox): HelperBox {
  const x = Math.max(a[0], b[0]);
  const y = Math.max(a[1], b[1]);
  const right = Math.min(a[0] + a[2], b[0] + b[2]);
  const bottom = Math.min(a[1] + a[3], b[1] + b[3]);
  return right > x && bottom > y ? [x, y, right - x, bottom - y] : NOWHERE;
}
const meets = (a: HelperBox, b: HelperBox) => intersect(a, b)[2] > 0;

/** How much two boxes are the same one: their intersection over their union. */
function overlap(a: HelperBox, b: HelperBox): number {
  const i = intersect(a, b);
  const shared = i[2] * i[3];
  return shared / (a[2] * a[3] + b[2] * b[3] - shared);
}

/**
 * The window covering a point of `own` (windows bottom to top): the topmost
 * one stacked above it that holds the point. Tooltips never count: they go
 * when the pointer moves.
 */
export function coveringWindow(windows: readonly HelperWindow[], own: HelperWindow, point: Point): HelperWindow | null {
  for (let i = windows.length - 1; i >= 0; i--) {
    const w = windows[i] as HelperWindow;
    if (w.xid === own.xid) return null;
    if (!w.types.includes("tooltip") && contains(w.box, point)) return w;
  }
  return null;
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: they are what a line of screen text can't hold
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;
/** Screen text on one line: control characters (newlines too) as spaces, `ref=` broken so nothing reads it as a ref. */
const flat = (s: string) => s.replace(CONTROL, " ").replace(/(ref)=/gi, "$1 =");
export const quote = (s: string) => `"${s.replace(/[\\"]/g, "\\$&")}"`;

/** A name or title from the screen as the agent may read it: redacted, on one line, `ref=` broken. */
export const screenText = (raw: string, secrets?: DesktopLookOptions["secrets"]) =>
  flat(secrets ? secrets.redact(raw) : raw)
    .replace(/\s+/g, " ")
    .trim();
/** A window's class as an address host: `Xfce4-terminal` → `xfce4-terminal`. */
const hostOf = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9.-]+/g, "-")
    .replace(/^[.-]+|[.-]+$/g, "") || "desktop";

interface Line {
  depth: number;
  role: string;
  /** Already one line, redacted; quoted when written. */
  name: string;
  attrs: string[];
  /** Screen text after the colon, quoted when written. */
  value?: string;
  /** Our own words after the colon (never screen text). */
  note?: string;
  target?: Omit<DesktopTarget, "role" | "name"> & { key: string };
}

interface Tree {
  app: HelperApp;
  kids: Map<string, HelperNode[]>;
}

/** Children in reading order: their place among siblings when the app says, else top to bottom, left to right. */
function inOrder(kids: HelperNode[]): HelperNode[] {
  if (kids.length <= 1) return kids;
  let allIndexed = true;
  for (let i = 0; i < kids.length; i++) {
    if ((kids[i] as HelperNode).index < 0) {
      allIndexed = false;
      break;
    }
  }
  if (allIndexed) {
    let sorted = true;
    for (let i = 1; i < kids.length; i++) {
      if ((kids[i] as HelperNode).index < (kids[i - 1] as HelperNode).index) {
        sorted = false;
        break;
      }
    }
    return sorted ? kids : [...kids].sort((a, b) => a.index - b.index);
  }
  return [...kids].sort((a, b) => {
    const pa = valid(a.box) ? a.box : null;
    const pb = valid(b.box) ? b.box : null;
    if (!pa || !pb) return pa ? -1 : pb ? 1 : 0;
    return pa[1] - pb[1] || pa[0] - pb[0];
  });
}

/** The line role a node takes, or null for a container that only lays things out. */
function roleOf(n: HelperNode): string | null {
  if (n.role === "text" || n.role === "entry") return has(n, STATE.EDITABLE) ? "textbox" : "text";
  if (LAYOUT.has(n.role)) return n.name.trim() ? "group" : null;
  return ROLES[n.role] ?? (n.role.replace(/[^a-z]/gi, "").toLowerCase() || null);
}

/** The helper's snapshot as the agent's look: lines, refs, the address and title, marks and targets. */
export function desktopLook(snap: HelperSnapshot, refOf: DesktopRefs, options: DesktopLookOptions = {}): DesktopLook {
  const [width, height] = snap.screen;
  const screen: HelperBox = [0, 0, width, height];
  const secrets = options.secrets ?? null;
  const redact = (s: string) => (secrets ? secrets.redact(s) : s);
  const textMax = options.textMax ?? HELPER_TEXT_MAX;
  const browser = new Set(options.browserPids ?? []);
  const windows = snap.windows;
  const nWin = windows.length;
  const nameOf = (raw: string) => (raw ? screenText(raw, secrets) : "");

  // Pre-index windows once: flags, cover boxes above each index, pid buckets, docks and unique window titles.
  const isTooltip = new Uint8Array(nWin);
  const isDock = new Uint8Array(nWin);
  const isDesktop = new Uint8Array(nWin);
  const nonTooltipBoxes: HelperBox[] = [];
  const coverStart = new Int32Array(nWin);
  const winIdxByPid = new Map<number, number[]>();
  const nullPidIdxs: number[] = [];
  const docks: { win: HelperWindow; idx: number }[] = [];
  // A panel's button stands for the window with its title. Two windows with one title (two terminals in
  // one folder) leave their buttons plain: the panel knows which is which, the title doesn't.
  const titled = new Map<string, HelperWindow | null>();
  let activeAt = -1;
  let hasOverrideWin = false;

  for (let i = 0; i < nWin; i++) {
    const w = windows[i] as HelperWindow;
    if (w.active && activeAt < 0) activeAt = i;
    if (w.override) hasOverrideWin = true;
    let tip = false;
    let dock = false;
    let desk = false;
    for (let t = 0; t < w.types.length; t++) {
      const ty = w.types[t];
      if (ty === "tooltip") tip = true;
      else if (ty === "dock") dock = true;
      else if (ty === "desktop") desk = true;
    }
    if (tip) isTooltip[i] = 1;
    else nonTooltipBoxes.push(w.box);
    coverStart[i] = nonTooltipBoxes.length;
    if (dock) {
      isDock[i] = 1;
      docks.push({ win: w, idx: i });
    }
    if (desk) isDesktop[i] = 1;
    if (!w.override && !dock && !desk && w.title) {
      titled.set(w.title, titled.has(w.title) ? null : w);
    }
    if (w.pid === null) {
      nullPidIdxs.push(i);
    } else {
      let idxs = winIdxByPid.get(w.pid);
      if (!idxs) {
        idxs = [];
        winIdxByPid.set(w.pid, idxs);
      }
      idxs.push(i);
    }
  }

  const isCovered = (ownIdx: number, px: number, py: number): boolean => {
    const start = coverStart[ownIdx] ?? nonTooltipBoxes.length;
    for (let i = nonTooltipBoxes.length - 1; i >= start; i--) {
      const b = nonTooltipBoxes[i] as HelperBox;
      if (px >= b[0] && px < b[0] + b[2] && py >= b[1] && py < b[1] + b[3]) return true;
    }
    return false;
  };

  // Each X window's top-levels: its app's windows on the bus, matched by process and box.
  const appByPid = new Map<number, HelperApp>();
  const topsOf = new Map<number, { tree: Tree; top: HelperNode }[]>();
  for (const app of snap.apps) {
    if (app.pid !== null && !appByPid.has(app.pid)) appByPid.set(app.pid, app);
    if (!app.nodes || (app.pid !== null && browser.has(app.pid))) continue;
    const kids = new Map<string, HelperNode[]>();
    const tree: Tree = { app, kids };
    for (let i = 0; i < app.nodes.length; i++) {
      const n = app.nodes[i] as HelperNode;
      if (n.parent === null) continue;
      let list = kids.get(n.parent);
      if (!list) {
        list = [];
        kids.set(n.parent, list);
      }
      list.push(n);
    }
    const tops = kids.get(HELPER_ROOT_PATH);
    if (!tops) continue;
    const pidIdxs = app.pid !== null ? winIdxByPid.get(app.pid) : undefined;
    for (let ti = 0; ti < tops.length; ti++) {
      const top = tops[ti] as HelperNode;
      if (!has(top, STATE.SHOWING) || !valid(top.box)) continue;
      let best: HelperWindow | null = null;
      let bestIdx = -1;
      let score = 0.5;
      if (app.pid === null) {
        for (let wi = 0; wi < nWin; wi++) {
          const w = windows[wi] as HelperWindow;
          const s = overlap(top.box, w.box);
          if (s > score) {
            best = w;
            bestIdx = wi;
            score = s;
          }
        }
      } else {
        if (pidIdxs) {
          for (let j = 0; j < pidIdxs.length; j++) {
            const wi = pidIdxs[j] as number;
            const w = windows[wi] as HelperWindow;
            const s = overlap(top.box, w.box);
            if (s > score) {
              best = w;
              bestIdx = wi;
              score = s;
            }
          }
        }
        for (let j = 0; j < nullPidIdxs.length; j++) {
          const wi = nullPidIdxs[j] as number;
          const w = windows[wi] as HelperWindow;
          const s = overlap(top.box, w.box);
          if (s > score || (best !== null && s === score && wi < bestIdx)) {
            best = w;
            bestIdx = wi;
            score = s;
          }
        }
      }
      if (best) {
        let arr = topsOf.get(best.xid);
        if (!arr) {
          arr = [];
          topsOf.set(best.xid, arr);
        }
        arr.push({ tree, top });
      }
    }
  }

  /** The window an element is drawn in: a menu's items may be in a popup of their app, above the menu's window. */
  const drawnInIdx = (px: number, py: number, winIdx: number, appPid: number | null, underMenu: boolean): number => {
    if (!underMenu || !hasOverrideWin) return winIdx;
    for (let i = nWin - 1; i > winIdx; i--) {
      const w = windows[i] as HelperWindow;
      if (w.override && w.pid === appPid) {
        const b = w.box;
        if (px >= b[0] && px < b[0] + b[2] && py >= b[1] && py < b[1] + b[3]) return i;
      }
    }
    return winIdx;
  };

  /** A text's lines that fit the window's budget: a terminal's last ones, anything else's first. */
  const textLines = (n: HelperNode, budget: { left: number }): string[] => {
    let raw = n.text ?? "";
    // The helper cut a text this long: a secret may be cut in half at the edge, where redaction can't see it.
    if (raw.length >= textMax && secrets && secrets.hold > 0) {
      raw = n.role === "terminal" ? raw.slice(secrets.hold) : raw.slice(0, -secrets.hold);
    }
    const all = redact(raw)
      .split("\n")
      .map((l) => flat(l).trimEnd())
      .filter((l) => l.trim() !== "");
    const out: string[] = [];
    const fromEnd = n.role === "terminal";
    for (const l of fromEnd ? all.reverse() : all) {
      if (budget.left <= 0) break;
      const kept = l.length <= budget.left ? l : fromEnd ? l.slice(l.length - budget.left) : l.slice(0, budget.left);
      budget.left -= kept.length;
      out.push(kept);
    }
    return fromEnd ? out.reverse() : out;
  };

  const renderInto = (
    out: Line[],
    n: HelperNode,
    depth: number,
    tree: Tree,
    win: HelperWindow,
    winIdx: number,
    clip: HelperBox,
    underMenu: boolean,
    parentRole: string,
    inDock: boolean,
    budget: { left: number },
    seen: Set<string>,
  ): void => {
    if (SKIPPED.has(n.role) || !has(n, STATE.SHOWING) || seen.has(n.path)) return;
    seen.add(n.path);
    let role = roleOf(n);
    // A menu's own unnamed list of items, right under the menu's line, adds nothing.
    if (role === "menu" && !n.name.trim() && parentRole === "menu") role = null;
    const box = valid(n.box) ? n.box : null;
    let ownIdx = winIdx;
    let own = win;
    let ownClip = clip;
    let visible = false;
    if (box) {
      const cx = box[0] + box[2] / 2;
      const cy = box[1] + box[3] / 2;
      ownIdx = drawnInIdx(cx, cy, winIdx, tree.app.pid, underMenu);
      own = ownIdx === winIdx ? win : (windows[ownIdx] as HelperWindow);
      ownClip = ownIdx === winIdx ? clip : intersect(own.box, screen);
      visible =
        cx >= ownClip[0] &&
        cx < ownClip[0] + ownClip[2] &&
        cy >= ownClip[1] &&
        cy < ownClip[1] + ownClip[3] &&
        !isCovered(ownIdx, cx, cy);
    }

    const nextClip = CLIPS.has(n.role) && box ? intersect(clip, box) : clip;
    const nextUnderMenu = underMenu || MENUS.has(n.role);
    const nextParent = role ?? parentRole;
    const kids = tree.kids.get(n.path);

    if (role === null) {
      if (kids && kids.length > 0) {
        const ordered = inOrder(kids);
        for (let i = 0; i < ordered.length; i++) {
          renderInto(
            out,
            ordered[i] as HelperNode,
            depth,
            tree,
            win,
            winIdx,
            nextClip,
            nextUnderMenu,
            nextParent,
            inDock,
            budget,
            seen,
          );
        }
      }
      return;
    }

    const name = nameOf(n.name);
    const editable = n.ifaces.length > 0 && n.ifaces.includes("EditableText");
    const windowRef = inDock && n.role === "toggle button" ? (titled.get(n.name) ?? undefined) : undefined;
    const element = ELEMENTS.has(role) || (role === "menu" && !!name) || editable;

    if (!visible) {
      if (!kids || kids.length === 0) return;
      const start = out.length;
      if (name) {
        // Hidden or covered itself, a named node still says where its visible children are.
        out.push({ depth, role, name, attrs: [] });
        const ordered = inOrder(kids);
        for (let i = 0; i < ordered.length; i++) {
          renderInto(
            out,
            ordered[i] as HelperNode,
            depth + 1,
            tree,
            win,
            winIdx,
            nextClip,
            nextUnderMenu,
            nextParent,
            inDock,
            budget,
            seen,
          );
        }
        if (out.length === start + 1) out.pop();
      } else {
        // Unnamed hidden node: children take its place directly at `depth`.
        const ordered = inOrder(kids);
        for (let i = 0; i < ordered.length; i++) {
          renderInto(
            out,
            ordered[i] as HelperNode,
            depth,
            tree,
            win,
            winIdx,
            nextClip,
            nextUnderMenu,
            nextParent,
            inDock,
            budget,
            seen,
          );
        }
      }
      return;
    }

    const selfStart = out.length;
    const line: Line = { depth, role, name, attrs: [] };
    out.push(line);
    const childStart = out.length;
    if (kids && kids.length > 0) {
      const ordered = inOrder(kids);
      for (let i = 0; i < ordered.length; i++) {
        renderInto(
          out,
          ordered[i] as HelperNode,
          depth + 1,
          tree,
          win,
          winIdx,
          nextClip,
          nextUnderMenu,
          nextParent,
          inDock,
          budget,
          seen,
        );
      }
    }
    const hasChildren = out.length > childStart;
    if (!element && !name && !hasChildren && !n.text) {
      out.length = selfStart;
      return;
    }

    const attrs = line.attrs;
    if (windowRef) {
      attrs.push("window");
      if (windowRef.active) attrs.push("active");
    } else if (n.role === "toggle button" && (has(n, STATE.CHECKED) || has(n, STATE.PRESSED))) attrs.push("pressed");
    if (CHECKABLE.has(role) && has(n, STATE.INDETERMINATE)) attrs.push("mixed");
    else if (CHECKABLE.has(role) && has(n, STATE.CHECKED)) attrs.push("checked");
    if (SELECTABLE.has(role) && has(n, STATE.SELECTED)) attrs.push("selected");
    if (has(n, STATE.EXPANDABLE)) attrs.push(has(n, STATE.EXPANDED) ? "expanded" : "collapsed");
    if (n.role === "password text") attrs.push("password");
    if (has(n, STATE.FOCUSED)) attrs.push("focused");
    if (has(n, STATE.IS_DEFAULT)) attrs.push("default");
    // GTK3 and Qt set both; GTK4 sets only SENSITIVE.
    if (element && !has(n, STATE.ENABLED) && !has(n, STATE.SENSITIVE)) attrs.push("disabled");

    // Never a password field's text, whatever the helper sent.
    let extraTextLines: Line[] | null = null;
    if (n.text && n.role !== "password text") {
      if (n.role === "terminal" || role === "text" || has(n, STATE.MULTI_LINE)) {
        const tl = textLines(n, budget);
        if (tl.length > 0) extraTextLines = tl.map((t) => ({ depth: depth + 1, role: "text", name: t, attrs: [] }));
      } else {
        const value = textLines(n, budget).join(" ");
        if (value) line.value = value;
      }
    }
    if (element && box) {
      line.target = {
        key: `${tree.app.bus} ${n.path}`,
        box: intersect(box, ownClip),
        extents: box,
        ...(CHECKABLE.has(role) ? { checked: has(n, STATE.CHECKED) } : {}),
        node: [tree.app.bus, n.path],
        window: own.xid,
        app: tree.app.name || win.class[1],
        ...(windowRef ? { xid: windowRef.xid } : {}),
        ...(editable ? { editable: true } : {}),
      };
    }
    // A label that only repeats its element's name (GTK4's buttons hold one).
    if (element && name && hasChildren) {
      let writeIdx = childStart;
      for (let readIdx = childStart; readIdx < out.length; readIdx++) {
        const c = out[readIdx] as Line;
        if (!(c.depth === depth + 1 && c.role === "text" && c.name === name && !c.target)) {
          if (writeIdx !== readIdx) out[writeIdx] = c;
          writeIdx++;
        }
      }
      out.length = writeIdx;
    }
    if (extraTextLines) out.splice(childStart, 0, ...extraTextLines);
  };

  /** A popup menu with no name is named after what opened it: a pressed button or menu of its app next to it. */
  const openerOf = (tree: Tree, popup: HelperWindow): string => {
    const near: HelperBox = [
      popup.box[0] - OPENER_GAP,
      popup.box[1] - OPENER_GAP,
      popup.box[2] + 2 * OPENER_GAP,
      popup.box[3] + 2 * OPENER_GAP,
    ];
    for (const n of tree.app.nodes ?? []) {
      const opened =
        (n.role === "toggle button" && (has(n, STATE.CHECKED) || has(n, STATE.PRESSED))) ||
        (MENUS.has(n.role) && (has(n, STATE.SELECTED) || has(n, STATE.EXPANDED)));
      if (opened && n.name.trim() && valid(n.box) && !titled.has(n.name) && meets(n.box, near)) {
        return nameOf(n.name);
      }
    }
    return "";
  };

  /** A window's lines: its top-levels' children, with one text budget for the window. */
  const appendContent = (out: Line[], win: HelperWindow, winIdx: number, parent: string, inDock = false) => {
    const tops = topsOf.get(win.xid);
    if (!tops) return;
    const budget = { left: WINDOW_TEXT_MAX };
    const clip = intersect(win.box, screen);
    for (let ti = 0; ti < tops.length; ti++) {
      const { tree, top } = tops[ti] as { tree: Tree; top: HelperNode };
      const kids = tree.kids.get(top.path);
      if (!kids || kids.length === 0) continue;
      const seen = new Set<string>([top.path]);
      const ordered = inOrder(kids);
      for (let i = 0; i < ordered.length; i++) {
        renderInto(out, ordered[i] as HelperNode, 1, tree, win, winIdx, clip, false, parent, inDock, budget, seen);
      }
    }
  };

  const out: Line[] = [];
  // The panels first, top to bottom: they are always there.
  docks.sort((a, b) => a.win.box[1] - b.win.box[1] || a.win.box[0] - b.win.box[0]);
  for (let i = 0; i < docks.length; i++) {
    const { win: dock, idx } = docks[i] as { win: HelperWindow; idx: number };
    const headerIdx = out.length;
    out.push({ depth: 0, role: "toolbar", name: "Panel", attrs: [] });
    appendContent(out, dock, idx, "toolbar", true);
    if (out.length === headerIdx + 1) out.pop();
  }
  // Then the windows, front to back.
  for (let i = nWin - 1; i >= 0; i--) {
    if (isDock[i] || isDesktop[i] || isTooltip[i]) continue;
    const w = windows[i] as HelperWindow;
    const title = nameOf(w.title);
    if (w.pid !== null && browser.has(w.pid)) {
      if (!w.override) out.push({ depth: 0, role: "window", name: title, attrs: [DESKTOP_AGENT_BROWSER] });
      continue;
    }
    const first = topsOf.get(w.xid)?.[0];
    if (w.override) {
      // A popup: a menu, a list, a notification. Only its app's tree says what it shows.
      if (!first) continue;
      const menu = (first.tree.kids.get(first.top.path) ?? []).some((k) => MENUS.has(k.role));
      const role = menu ? "menu" : (roleOf(first.top) ?? "group");
      const headerIdx = out.length;
      const header: Line = { depth: 0, role, name: "", attrs: [] };
      out.push(header);
      appendContent(out, w, i, role);
      if (out.length === headerIdx + 1) {
        out.pop();
        continue;
      }
      header.name = nameOf(first.top.name) || (menu ? openerOf(first.tree, w) : "");
      continue;
    }
    const mapped = first ? ROLES[first.top.role] : undefined;
    const role =
      mapped === "dialog" || mapped === "alertdialog" ? mapped : w.types.includes("dialog") ? "dialog" : "window";
    const name = title || (first ? nameOf(first.top.name) : "") || nameOf(w.class[1]);
    const line: Line = {
      depth: 0,
      role,
      name,
      attrs: w.active ? ["active"] : [],
      target: {
        key: windowKey(w.xid),
        box: intersect(w.box, screen),
        extents: w.box,
        xid: w.xid,
        window: w.xid,
        app: first?.tree.app.name || w.class[1],
      },
    };
    const headerIdx = out.length;
    out.push(line);
    appendContent(out, w, i, role);
    // In front, a window with nothing read: its app keeps no tree, or didn't answer.
    if (out.length === headerIdx + 1 && i >= activeAt) {
      const app = w.pid !== null ? appByPid.get(w.pid) : undefined;
      line.note = `${app?.error === "didn't answer" ? "its app didn't answer" : "nothing readable"}: find targets on the screen image`;
    }
  }

  // Refs in reading order, the text, and what the runner keeps to act on them.
  const refs: DesktopLook["refs"] = {};
  const targets: DesktopLook["targets"] = {};
  const marks: BrowserCaptureMark[] = [];
  const text: string[] = new Array(out.length);
  const maxMarkArea = width * height * MARK_MAX_SHARE;
  for (let i = 0; i < out.length; i++) {
    const l = out[i] as Line;
    const attrs = l.attrs;
    if (l.target) {
      const { key, ...target } = l.target;
      const ref = refOf(key);
      attrs.push(`ref=${ref}`);
      refs[ref] = { role: l.role, name: l.name };
      targets[ref] = { role: l.role, name: l.name, ...target };
      const [x, y, w, h] = target.box;
      if (!WINDOW_LINES.has(l.role) && w * h > 0 && w * h <= maxMarkArea) {
        marks.push({
          ref,
          number: Number(ref.slice(1)),
          role: l.role,
          ...(l.name ? { name: l.name } : {}),
          box: { x, y, width: w, height: h },
        });
      }
    }
    const after = l.value !== undefined ? `: ${quote(l.value)}` : l.note ? `: ${l.note}` : "";
    text[i] =
      `${"  ".repeat(l.depth)}- ${l.role}${l.name ? ` ${quote(l.name)}` : ""}${attrs.length > 0 ? ` [${attrs.join(", ")}]` : ""}${after}`;
  }

  const active = activeAt >= 0 ? (windows[activeAt] as HelperWindow) : null;
  const activeRole = active ? ROLES[topsOf.get(active.xid)?.[0]?.top.role ?? ""] : undefined;
  const dialog =
    !!active && (active.types.includes("dialog") || activeRole === "dialog" || activeRole === "alertdialog");
  return {
    snapshot: text.join("\n"),
    refs,
    address: `desktop://${hostOf(active?.class[1] || active?.class[0] || "desktop")}/${dialog ? "dialog" : "main"}`,
    title: active ? nameOf(active.title) : "",
    screen: { width, height },
    marks,
    targets,
  };
}
