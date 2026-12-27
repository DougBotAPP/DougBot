/** The room kept between a bubble's last word and its time when they share a line. */
const TIME_GAP = 12;

interface BubbleEntry {
  listWidth: number;
  fontStatus: string;
  textVal: string;
  metaVal: string;
  text: HTMLElement;
  meta: HTMLElement;
  room: HTMLElement;
}

const listWidthCache = new WeakMap<HTMLElement, number>();
const bubbleCache = new WeakMap<HTMLElement, BubbleEntry>();

/**
 * A text bubble's time goes on its last line of words where it fits ("Obrigado 17:15"), as in a chat app: it does
 * when a room as wide as the time, put right after the words, stays on their last line. Where it doesn't, the time
 * stays under the words and the bubble is as wide as its words (a room kept on a line of its own would widen the
 * bubble to its limit).
 *
 * `list` holds the bubbles: each `.wa-bubble[data-time]` with its `.wa-bubble__text`, the `.wa-bubble__room` that ends
 * it and its `.wa-bubble__meta`. Marks each one `data-time="line"` or `"under"` (whatsapp.css draws both). Every write,
 * then every read: the list is laid out twice, never once per bubble. Unchanged bubbles at the same list width and
 * font status are skipped via WeakMap caching so incoming messages only measure new/edited bubbles. Where nothing is
 * laid out (a test's document with `clientWidth === 0`), caching is bypassed and every time is evaluated fresh.
 */
export function placeTimes(list: HTMLElement) {
  const listWidth = list.clientWidth;
  const canCache = listWidth > 0;
  const fontStatus = document.fonts ? document.fonts.status : "loaded";
  const widthChanged = !canCache || listWidthCache.get(list) !== listWidth;
  if (canCache) listWidthCache.set(list, listWidth);

  const bubbles = list.getElementsByClassName("wa-bubble");
  const parts: {
    bubble: HTMLElement;
    text: HTMLElement;
    meta: HTMLElement;
    room: HTMLElement;
    textVal: string;
    metaVal: string;
  }[] = [];

  for (let i = 0; i < bubbles.length; i++) {
    const bubble = bubbles[i] as HTMLElement;
    if (!bubble.hasAttribute("data-time")) continue;
    const prev = canCache ? bubbleCache.get(bubble) : undefined;
    let text: HTMLElement | null;
    let meta: HTMLElement | null;
    let room: HTMLElement | null;
    if (
      prev &&
      prev.text.parentElement === bubble &&
      prev.meta.parentElement === bubble &&
      prev.room.parentElement === prev.text
    ) {
      text = prev.text;
      meta = prev.meta;
      room = prev.room;
    } else {
      text = bubble.querySelector<HTMLElement>(":scope > .wa-bubble__text");
      meta = bubble.querySelector<HTMLElement>(":scope > .wa-bubble__meta");
      room = text?.querySelector<HTMLElement>(":scope > .wa-bubble__room") ?? null;
    }
    if (!text || !meta || !room) continue;
    const textVal = text.textContent ?? "";
    const metaVal = meta.textContent ?? "";
    if (
      canCache &&
      !widthChanged &&
      prev &&
      prev.listWidth === listWidth &&
      prev.fontStatus === fontStatus &&
      prev.textVal === textVal &&
      prev.metaVal === metaVal
    ) {
      continue;
    }
    parts.push({ bubble, text, meta, room, textVal, metaVal });
  }

  if (parts.length === 0) return;

  for (const part of parts) part.bubble.dataset.time = "line";
  const widths = parts.map((part) => Math.ceil(part.meta.getBoundingClientRect().width));
  parts.forEach((part, i) => {
    part.room.style.width = `${(widths[i] ?? 0) + TIME_GAP}px`;
  });
  const fits = parts.map((part) => {
    const words = document.createRange();
    words.selectNodeContents(part.text);
    words.setEndBefore(part.room);
    const lines = typeof words.getClientRects === "function" ? [...words.getClientRects()] : [];
    if (lines.length === 0) return false;
    return part.room.getBoundingClientRect().top < Math.max(...lines.map((line) => line.bottom));
  });
  parts.forEach((part, i) => {
    if (!fits[i]) part.bubble.dataset.time = "under";
    if (canCache) {
      bubbleCache.set(part.bubble, {
        listWidth,
        fontStatus,
        textVal: part.textVal,
        metaVal: part.metaVal,
        text: part.text,
        meta: part.meta,
        room: part.room,
      });
    }
  });
}
