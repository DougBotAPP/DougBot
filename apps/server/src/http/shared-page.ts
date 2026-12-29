import { foldedText } from "@dougbot/ui/clip";

/**
 * The app's page for a shared bot's or skill's link (`/s/<shareId>`, doug-0114 addendum 2026-12-10), with the link's own
 * title and description in the tags a chat app or a social network reads for its preview. The rest of the page is the
 * app as built; the app then draws the item itself.
 */

const escapeAttr = (value: string) =>
  value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** One line, cut at a word near `max` characters, for a preview's description. */
export function previewLine(text: string, max = 200): string {
  return foldedText(text.replace(/\s+/g, " ").trim(), max);
}

export function withSharedPreview(html: string, page: { title: string; description: string; url: string }): string {
  const title = escapeAttr(page.title);
  const description = escapeAttr(page.description);
  const url = escapeAttr(page.url);
  // A callback keeps literal dollar signs in titles and descriptions.
  return html.replace(
    /<title>[^<]*<\/title>|<meta (name="(?:description|twitter:title|twitter:description)"|property="og:(?:url|title|description)") content="[^"]*"\s*\/?>/g,
    (_, attr?: string) => {
      if (!attr) return `<title>${title}</title>`;
      const value = attr.endsWith(':url"') ? url : attr.endsWith(':title"') ? title : description;
      return `<meta ${attr} content="${value}" />`;
    },
  );
}
