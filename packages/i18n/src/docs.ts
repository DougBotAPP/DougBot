import type { AppLocale } from "./locale";

/** The product's documentation site. Kept as its own constant because the desktop updater and the About screens link to it by name. */
export const DOCS_SITE = "https://dougbot.app";

/** MausBot (OpenMausBot, Apache-2.0): some of its code is in DougBot, changed; NOTICE records the credits. */
export const MAUSBOT_SITE = "https://mausbot.com";

/**
 * DougBot: this instance's own site, where a person is sent to read. Its app serves the same help pages under its own
 * name (`/docs`, `/docs/<page>`) and its own download page (`/download`), so the apps' links stay here.
 */
export const BRAND_SITE = "https://dougbot.app";

/** A help page on this instance's site (the index without `slug`), at a section: the page reads the reader's language. */
export const appDocsUrl = (slug?: string, section?: string) =>
  `${BRAND_SITE}/docs${slug ? `/${slug}` : ""}${section ? `#${section}` : ""}`;

/** A docs page (the index without `slug`), at a section: this instance's own, which reads the reader's language. */
export const docsUrl = (_locale: AppLocale, slug?: string, section?: string) => appDocsUrl(slug, section);

/** The desktop app's download page, on this instance's site. */
export const DOWNLOAD_URL = `${BRAND_SITE}/download`;
