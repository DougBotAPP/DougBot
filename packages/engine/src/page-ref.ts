import { ValidationError } from "./errors";
import { untrustedBlock } from "./untrusted";

/**
 * A web page a person sent along with a message from the browser extension (docs/adr/doug-0078-browser-extension.md):
 * the tab open beside the conversation, read in their own browser. Stored as `meta.page`; the agent reads it under the
 * message (`pageRefLine`), every word of it inside an `<external_data>` block, since the page is the open web.
 */
export interface PageRef {
  url: string;
  title: string;
  /** What the person had selected on the page. */
  selection?: string;
  /** The page's readable text, cut to `PAGE_LIMITS.text`. */
  text?: string;
}

export const PAGE_LIMITS = { url: 2048, title: 300, selection: 4000, text: 30_000 } as const;

/** The longest piece of the page's text the agent reads under the message (the rest is cut with a note). */
const PAGE_TEXT_IN_CONTEXT = 12_000;

const cut = (value: unknown, max: number): string | undefined => {
  if (typeof value !== "string") return undefined;
  const v = value.trim();
  return v ? v.slice(0, max) : undefined;
};

/** An http or https address, as the URL parser writes it (spaces and quotes encoded); null for anything else. */
export function pageUrl(value: unknown): string | null {
  if (typeof value !== "string" || value.length > PAGE_LIMITS.url) return null;
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
}

/** The page as stored: the address checked, every text field trimmed and cut. `message.page` for a bad address. */
export function cleanPageRef(input: { url: string; title?: string; selection?: string; text?: string }): PageRef {
  const url = pageUrl(input.url);
  if (!url) throw new ValidationError("A page is sent with its http or https address", "message.page");
  const title = cut(input.title, PAGE_LIMITS.title) ?? new URL(url).host;
  const selection = cut(input.selection, PAGE_LIMITS.selection);
  const text = cut(input.text, PAGE_LIMITS.text);
  return { url, title, ...(selection ? { selection } : {}), ...(text ? { text } : {}) };
}

/** `meta.page` read back, or null when the message has none (or an older shape). */
export function pageRefOf(meta: Record<string, unknown> | null | undefined): PageRef | null {
  const page = meta?.page;
  if (!page || typeof page !== "object") return null;
  const p = page as Record<string, unknown>;
  const url = pageUrl(p.url);
  if (!url) return null;
  const selection = cut(p.selection, PAGE_LIMITS.selection);
  const text = cut(p.text, PAGE_LIMITS.text);
  return {
    url,
    title: cut(p.title, PAGE_LIMITS.title) ?? new URL(url).host,
    ...(selection ? { selection } : {}),
    ...(text ? { text } : {}),
  };
}

/** What the agent reads under a message sent with a page: the address, the title, the selection and the text. */
export function pageRefLine(meta: Record<string, unknown> | null | undefined): string {
  const page = pageRefOf(meta);
  if (!page) return "";
  const head = untrustedBlock("the page's address and title", `${page.url}\n${page.title}`, PAGE_LIMITS.url + 400);
  const selection = page.selection
    ? `\nWhat they selected on it:\n${untrustedBlock("the page's words", page.selection, PAGE_LIMITS.selection)}`
    : "";
  const text = page.text
    ? `\nThe page's text, as their browser read it:\n${untrustedBlock("the page's text", page.text, PAGE_TEXT_IN_CONTEXT)}`
    : "\n(only its address and title came: the page's text could not be read)";
  return `\n(sent with the web page they have open beside the conversation, read in their own browser; you can't click on it, but you can open its address with your web tools)\n${head}${selection}${text}`;
}
