/**
 * The app's page for a shared bot's or skill's link (`/s/<shareId>`, doug-0114 addendum 2026-12-10), with the link's own
 * title and description in the tags a chat app or a social network reads for its preview. The rest of the page is the
 * app as built; the app then draws the item itself.
 */

const escapeAttr = (value: string) =>
  value.replace(/[&"<>]/g, (ch) => (ch === "&" ? "&amp;" : ch === '"' ? "&quot;" : ch === "<" ? "&lt;" : "&gt;"));

const PREVIEW_TAG_RE =
  /<title>[^<]*<\/title>|<meta (name|property)="(description|og:url|og:title|og:description|twitter:title|twitter:description)" content="[^"]*"\s*\/?>/g;

/** One line, cut at a word near `max` characters, for a preview's description. */
export function previewLine(text: string, max = 200): string {
  const line = text.replace(/\s+/g, " ").trim();
  if (line.length <= max) return line;
  const cut = line.slice(0, max);
  const space = cut.lastIndexOf(" ");
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[\s.,;:!?-]+$/, "")}…`;
}

export function withSharedPreview(html: string, page: { title: string; description: string; url: string }): string {
  const title = escapeAttr(page.title);
  const description = escapeAttr(page.description);
  const url = escapeAttr(page.url);
  const headEnd = html.indexOf("</head>");
  const target = headEnd === -1 ? html : html.slice(0, headEnd);
  let seenMask = 0;
  const replaced = target.replace(PREVIEW_TAG_RE, (match, attr: string | undefined, key: string | undefined) => {
    if (!key) {
      if (seenMask & 1) return match;
      seenMask |= 1;
      return `<title>${title}</title>`;
    }
    if (attr === "name") {
      if (key === "description") {
        if (seenMask & 2) return match;
        seenMask |= 2;
        return `<meta name="description" content="${description}" />`;
      }
      if (key === "twitter:title") {
        if (seenMask & 32) return match;
        seenMask |= 32;
        return `<meta name="twitter:title" content="${title}" />`;
      }
      if (key === "twitter:description") {
        if (seenMask & 64) return match;
        seenMask |= 64;
        return `<meta name="twitter:description" content="${description}" />`;
      }
    } else {
      if (key === "og:url") {
        if (seenMask & 4) return match;
        seenMask |= 4;
        return `<meta property="og:url" content="${url}" />`;
      }
      if (key === "og:title") {
        if (seenMask & 8) return match;
        seenMask |= 8;
        return `<meta property="og:title" content="${title}" />`;
      }
      if (key === "og:description") {
        if (seenMask & 16) return match;
        seenMask |= 16;
        return `<meta property="og:description" content="${description}" />`;
      }
    }
    return match;
  });
  return headEnd === -1 ? replaced : replaced + html.slice(headEnd);
}
