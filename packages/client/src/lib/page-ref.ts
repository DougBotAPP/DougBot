/**
 * A web page sent with a message from the browser extension (docs/adr/doug-0078-browser-extension.md): the tab open
 * beside the conversation, read in the person's own browser. The server keeps it as `meta.page`.
 */
export interface PageRef {
  url: string;
  title: string;
  selection?: string;
  text?: string;
}

const httpUrl = (value: unknown): string | null => {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
};

/** `meta.page` read back, or null. */
export function pageRefOf(meta: Record<string, unknown> | null | undefined): PageRef | null {
  const page = meta?.page;
  if (!page || typeof page !== "object") return null;
  const p = page as Record<string, unknown>;
  const url = httpUrl(p.url);
  if (!url) return null;
  return {
    url,
    title: typeof p.title === "string" && p.title.trim() ? p.title.trim() : new URL(url).host,
    ...(typeof p.selection === "string" && p.selection ? { selection: p.selection } : {}),
    ...(typeof p.text === "string" && p.text ? { text: p.text } : {}),
  };
}

/** The site's name as a person reads it: the host without `www.`. */
export const pageHost = (url: string): string => {
  try {
    return new URL(url).host.replace(/^www\./, "");
  } catch {
    return url;
  }
};
