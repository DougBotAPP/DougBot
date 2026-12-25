import type { Agent } from "./api";
import { icon } from "./icons";
import { renderMarkdown } from "./markdown";
import { el, t } from "./setup";

export function chatView() {
  const list = el("div", { className: "chat", role: "log", ariaLive: "polite" });
  const label = t("panelLatest");
  const latest = el("button", { type: "button", className: "latest", hidden: true }, icon("latest", 16), label);
  const view = el("div", { className: "conversation" }, list, latest);
  let height = list.clientHeight;
  const scrollDown = (force = false) => {
    if (force) latest.hidden = true;
    if (latest.hidden) list.scrollTop = list.scrollHeight;
  };
  latest.onclick = () => scrollDown(true);
  const checkPosition = () => {
    latest.hidden = list.scrollHeight - list.scrollTop - list.clientHeight <= 32;
  };
  list.onscroll = () => {
    if (height === list.clientHeight) checkPosition();
  };
  const resize = new ResizeObserver(() => {
    height = list.clientHeight;
    scrollDown();
    checkPosition();
  });
  resize.observe(list);
  return { view, list, scrollDown, disconnect: () => resize.disconnect() };
}

export function outgoing(text: string, files?: HTMLElement | null, voice = false) {
  const node = el("div", { className: "msg msg--me" });
  if (text) {
    const words = el("span", { className: "msg__text" }, text);
    if (voice) {
      node.classList.add("msg--voice");
      words.prepend(icon("mic", 14));
    }
    node.append(words);
  }
  if (files) node.append(files);
  return node;
}

export function agentReply(sender: Agent, avatar: () => HTMLElement, previous: Element | null, at?: string) {
  const node = el("article", { className: "msg msg--agent" });
  node.dataset.sender = sender.id;
  let prior = previous;
  while (prior?.classList.contains("trail")) prior = prior.previousElementSibling;
  if (prior?.getAttribute("data-sender") === sender.id) {
    node.classList.add("msg--more");
    node.ariaLabel = sender.name;
  } else {
    const name = el("span", { className: "msg__name", title: sender.role ?? "" }, sender.name);
    const head = el("div", { className: "msg__head" }, avatar(), name);
    const date = at ? new Date(at) : new Date();
    if (!Number.isNaN(date.getTime())) {
      const lang = document.documentElement.lang || undefined;
      const time = date.toLocaleTimeString(lang, { hour: "2-digit", minute: "2-digit" });
      head.append(
        el("time", { className: "msg__time", dateTime: date.toISOString(), title: date.toLocaleString(lang) }, time),
      );
    }
    node.append(head);
  }
  const body = el("div", { className: "msg__body" });
  node.append(body);
  return { node, body };
}

export function setReply(body: HTMLElement, text: string, files?: HTMLElement | null) {
  body.replaceChildren(renderMarkdown(text));
  if (files) body.append(files);
  return body.hasChildNodes();
}

/**
 * Finds the last `\n\n` paragraph boundary at or after `from` that sits outside any open fenced code block
 * (```` ``` ```` or `~~~`). Because `renderMarkdown` flushes paragraphs, lists, and tables on blank lines, splitting
 * there yields the exact same DOM nodes as rendering the whole string from byte 0.
 */
function findSafeSplit(text: string, from: number): number {
  let fence: "```" | "~~~" | null = null;
  let splitAt = from;
  let pos = from;
  while (pos < text.length) {
    const nl = text.indexOf("\n", pos);
    const lineEnd = nl === -1 ? text.length : nl;
    const trimmed = text.slice(pos, lineEnd).trim();
    if (fence === null) {
      if (trimmed.startsWith("```")) {
        fence = "```";
      } else if (trimmed.startsWith("~~~")) {
        fence = "~~~";
      } else if (nl !== -1 && lineEnd === pos && pos > 0 && text.charCodeAt(pos - 1) === 10) {
        splitAt = nl + 1;
      }
    } else if (trimmed.startsWith(fence)) {
      fence = null;
    }
    if (nl === -1) break;
    pos = nl + 1;
  }
  return splitAt;
}

export interface DraftRenderer {
  update(text: string): boolean;
  reset(): void;
}

/**
 * Incrementally renders streamed Markdown into `body`: finalized paragraphs before `\n\n` outside open fences are
 * appended once, and only the active tail block is re-rendered. Falls back to a full re-render whenever the incoming
 * text no longer starts with the previously committed prefix.
 */
export function createDraftRenderer(body: HTMLElement): DraftRenderer {
  let committed = "";
  let lastText: string | null = null;
  let tailNodes: ChildNode[] = [];

  const clear = () => {
    body.replaceChildren();
    committed = "";
    lastText = null;
    tailNodes = [];
  };

  return {
    update(rawText: string): boolean {
      const text = rawText.replace(/\r\n/g, "\n");
      if (text === lastText) return body.hasChildNodes();
      if (committed.length > 0 && !text.startsWith(committed)) {
        clear();
      }
      const splitAt = findSafeSplit(text, committed.length);
      for (const node of tailNodes) node.remove();
      tailNodes = [];
      if (splitAt > committed.length) {
        const newlyCommitted = text.slice(committed.length, splitAt);
        body.append(renderMarkdown(newlyCommitted));
        committed = text.slice(0, splitAt);
      }
      const tail = text.slice(committed.length);
      if (tail) {
        const frag = renderMarkdown(tail);
        tailNodes = Array.from(frag.childNodes);
        body.append(frag);
      }
      lastText = text;
      return body.hasChildNodes();
    },
    reset: clear,
  };
}

export interface DraftCoalescer<T> {
  schedule(value: T): void;
  cancel(): void;
  flush(): void;
}

/**
 * Coalesces bursty draft frames to one paint per animation frame while visible, or at most once every 50 ms when the
 * side panel is hidden, keeping only the latest payload.
 */
export function createDraftCoalescer<T>(
  paint: (value: T) => void,
  opts?: {
    hiddenDelayMs?: number;
    isHidden?: () => boolean;
    raf?: (cb: FrameRequestCallback) => number;
    cancelRaf?: (id: number) => void;
  },
): DraftCoalescer<T> {
  const hiddenDelayMs = opts?.hiddenDelayMs ?? 50;
  const isHidden = opts?.isHidden ?? (() => typeof document !== "undefined" && document.hidden);
  const raf =
    opts?.raf ?? (typeof requestAnimationFrame === "function" ? (cb) => requestAnimationFrame(cb) : undefined);
  const cancelRaf =
    opts?.cancelRaf ?? (typeof cancelAnimationFrame === "function" ? (id) => cancelAnimationFrame(id) : undefined);

  let pending: { value: T } | null = null;
  let rafId: number | null = null;
  let timerId: ReturnType<typeof setTimeout> | null = null;

  const clearHandles = () => {
    if (rafId !== null) {
      cancelRaf?.(rafId);
      rafId = null;
    }
    if (timerId !== null) {
      clearTimeout(timerId);
      timerId = null;
    }
  };

  const flush = () => {
    clearHandles();
    if (!pending) return;
    const next = pending.value;
    pending = null;
    paint(next);
  };

  return {
    schedule(value: T) {
      pending = { value };
      if (rafId !== null || timerId !== null) return;
      if (!isHidden() && raf) {
        rafId = raf(() => {
          rafId = null;
          flush();
        });
      } else {
        timerId = setTimeout(() => {
          timerId = null;
          flush();
        }, hiddenDelayMs);
      }
    },
    cancel() {
      clearHandles();
      pending = null;
    },
    flush,
  };
}
