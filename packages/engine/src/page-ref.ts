import {
  cleanRead,
  PAGE_LIMITS,
  type PageAnnotation,
  type PageRef,
  type PageRefInput,
  pageRefOf,
} from "@dougbot/tokens/page-ref";
import { ValidationError } from "./errors";
import {
  HIDDEN_INSTRUCTIONS_CUE,
  type HiddenInstructions,
  mergeHiddenHosts,
  screenHtmlPage,
  screenPageText,
} from "./hidden-instructions";
import { untrustedBlock } from "./untrusted";

export {
  ANNOTATION_FRAMEWORKS,
  ANNOTATION_STYLE_KEYS,
  type AnnotationFrameworkKind,
  type AnnotationStyleKey,
  PAGE_LIMITS,
  type PageAnnotation,
  type PageAnnotationFramework,
  type PageAnnotationFrameworkSource,
  type PageAnnotationRect,
  type PageAnnotationStyles,
  type PageRef,
  type PageRefInput,
  type PageViewport,
  pageRefOf,
  pageUrl,
  sanitizeOuterHtmlSnippet,
} from "@dougbot/tokens/page-ref";

/** The longest piece of the page's text the agent reads under the message (the rest is cut with a note). */
const PAGE_TEXT_IN_CONTEXT = 12_000;
/** The longest per-annotation DOM payload handed to the model inside `<external_data>`. */
const ANNOTATION_CONTEXT_MAX = 3500;

/** The page as stored, with the engine's validation error for a bad address. */
export function cleanPageRef(input: PageRefInput): PageRef {
  const page = cleanRead(input, "message");
  if (!page) throw new ValidationError("A page is sent with its http or https address", "message.page");
  return page;
}

/**
 * A page sent along, screened for instructions it hid for agents (ADR 0117, addendum): its words as the browser read
 * them and the markup of each pinned element, those cut out of it. A person's own pin notes are theirs, never screened.
 */
function screenPageRef(page: PageRef): { page: PageRef; reports: HiddenInstructions[] } {
  const reports: HiddenInstructions[] = [];
  const words = (text: string) => {
    const read = screenPageText(page.url, text);
    reports.push(read.report);
    return read.text;
  };
  const title = words(page.title);
  const selection = page.selection ? words(page.selection) : undefined;
  const text = page.text ? words(page.text) : undefined;
  const annotations = page.annotations?.map((a) => {
    const elementText = a.text ? words(a.text) : undefined;
    const markup = a.outerHtmlSnippet ? screenHtmlPage(page.url, a.outerHtmlSnippet) : null;
    if (markup) reports.push(markup.report);
    return {
      ...a,
      ...(elementText ? { text: elementText } : {}),
      // Left as it was when nothing in it was hidden: the markup is what the person pinned.
      ...(markup?.report.detected ? { outerHtmlSnippet: markup.html } : {}),
    };
  });
  return {
    page: {
      ...page,
      title,
      ...(selection ? { selection } : {}),
      ...(text ? { text } : {}),
      ...(annotations ? { annotations } : {}),
    },
    reports,
  };
}

type ScreenedPageRef = { page: PageRef; reports: HiddenInstructions[]; hiddenHosts: string[] };

const screenedPageCache = new WeakMap<object, ScreenedPageRef | null>();

function screenedPageRefOf(meta: Record<string, unknown> | null | undefined): ScreenedPageRef | null {
  const raw = meta?.page;
  if (!raw || typeof raw !== "object") return null;
  const cached = screenedPageCache.get(raw);
  if (cached !== undefined) return cached;
  const sent = pageRefOf(meta);
  if (!sent) {
    screenedPageCache.set(raw, null);
    return null;
  }
  const { page, reports } = screenPageRef(sent);
  const hiddenHosts = mergeHiddenHosts(
    [],
    reports.flatMap((r) => (r.detected && r.host ? [r.host] : [])),
  );
  const result: ScreenedPageRef = { page, reports, hiddenHosts };
  screenedPageCache.set(raw, result);
  return result;
}

/** The sites of the page a message was sent with, when it hid instructions for agents. */
export function hiddenInPageRef(meta: Record<string, unknown> | null | undefined): string[] {
  const screened = screenedPageRefOf(meta);
  return screened ? [...screened.hiddenHosts] : [];
}

function formatAnnotationDom(a: PageAnnotation): string {
  const lines: string[] = [];
  lines.push(`tag: <${a.tag}>`);
  if (a.id) lines.push(`id: ${a.id}`);
  if (a.classes?.length) lines.push(`classes: ${a.classes.join(" ")}`);
  if (a.role) lines.push(`role: ${a.role}`);
  if (a.accessibleName) lines.push(`accessibleName: ${a.accessibleName}`);
  if (a.dataTestId) lines.push(`data-testid: ${a.dataTestId}`);
  lines.push(`selector: ${a.selector}`);
  if (a.ancestorChain?.length) lines.push(`ancestors: ${a.ancestorChain.join(" > ")}`);
  lines.push(`rect: x=${a.rect.x}, y=${a.rect.y}, w=${a.rect.width}, h=${a.rect.height}`);
  if (a.styles) {
    const styleParts = Object.entries(a.styles).map(([k, v]) => `${k}: ${v}`);
    if (styleParts.length > 0) lines.push(`styles: ${styleParts.join("; ")}`);
  }
  if (a.framework) {
    const fwParts: string[] = [];
    if (a.framework.kind) fwParts.push(a.framework.kind);
    if (a.framework.component) fwParts.push(`<${a.framework.component}>`);
    if (a.framework.ancestors?.length) fwParts.push(`tree=[${a.framework.ancestors.join(" > ")}]`);
    if (a.framework.source) {
      const s = a.framework.source;
      const loc = s.line !== undefined ? `${s.file}:${s.line}${s.col !== undefined ? `:${s.col}` : ""}` : s.file;
      fwParts.push(`source=${loc}`);
    }
    if (fwParts.length > 0) lines.push(`framework: ${fwParts.join(" ")}`);
  }
  if (a.text) lines.push(`text: ${a.text}`);
  if (a.outerHtmlSnippet) lines.push(`html: ${a.outerHtmlSnippet}`);
  return lines.join("\n");
}

/**
 * What the agent reads under a message sent with a page: the address, the title, the selection, the text, and any
 * pinned visual annotations. The person's note on each pin is trusted author text; every DOM-originated field goes
 * inside its own `untrustedBlock`.
 */
export function pageRefLine(meta: Record<string, unknown> | null | undefined): string {
  const screened = screenedPageRefOf(meta);
  if (!screened) return "";
  const { page, reports } = screened;
  const cue = reports.some((r) => r.detected) ? `\n${HIDDEN_INSTRUCTIONS_CUE}` : "";
  const head = untrustedBlock("the page's address and title", `${page.url}\n${page.title}`, PAGE_LIMITS.url + 400);
  const selection = page.selection
    ? `\nWhat they selected on it:\n${untrustedBlock("the page's words", page.selection, PAGE_LIMITS.selection)}`
    : "";
  const annotations = page.annotations?.length
    ? `\nVisual element annotations (${page.annotations.length} pin${page.annotations.length === 1 ? "" : "s"}${
        page.viewport
          ? `, viewport ${page.viewport.width}x${page.viewport.height}${page.viewport.dpr ? ` @${page.viewport.dpr}x` : ""}`
          : ""
      }):\n${page.annotations
        .map((a) => {
          const noteLine = a.note
            ? `Pin #${a.index} (person's note): ${a.note}`
            : `Pin #${a.index} (person pinned this element with no note)`;
          return `${noteLine}\n${untrustedBlock(`annotated element #${a.index}`, formatAnnotationDom(a), ANNOTATION_CONTEXT_MAX)}`;
        })
        .join("\n")}`
    : "";
  const text = page.text
    ? `\nThe page's text, as their browser read it:\n${untrustedBlock("the page's text", page.text, PAGE_TEXT_IN_CONTEXT)}`
    : page.annotations?.length
      ? ""
      : "\n(only its address and title came: the page's text could not be read)";
  // From the panel the page is the tab the agent works in (docs/adr/doug-0079-person-browser.md): its words came with
  // the request, so the work starts from them rather than from a first read of the tab.
  const lead =
    meta?.fromBrowser === true
      ? "sent from their DougBot panel with the tab it sits beside, read as they sent this; start from its words here, and read the tab again (person_browser_read) only to act on it or for what isn't here"
      : "sent with the web page they have open beside the conversation, read in their own browser; you can't click on it, but you can open its address with your web tools";
  return `\n(${lead})\n${head}${selection}${annotations}${text}${cue}`;
}

/**
 * A message typed in the DougBot panel of the person's own Chrome (`meta.fromBrowser`, docs/adr/doug-0079-person-browser.md,
 * addendum 2026-12-07): this turn's web work happens in that browser, where they watch it, never in the agent's own
 * browser on its computer or the server's. As OpenDoug's extension says it, on the message itself.
 */
export const FROM_BROWSER_NOTE =
  "(The person sent this from the DougBot panel in their own Chrome, beside the tab they are looking at. For any web work this asks — opening a site, reading or checking a page, filling a form, clicking, signing up, booking — use THEIR browser: person_browser_task does a whole task there in one call (the default), person_browser_do and person_browser_read act step by step on that tab, where they watch every step. person_browser_devtools reads that tab's console and requests (with what the API answered) when the question is about what happens behind the page. person_browser_listen hears the voice messages and audio on it (WhatsApp Web's too) and gives you their words: never ask them to forward or download one you can hear there. Don't use browser_do, browser_open, browser_read or web_task for it, and don't say you can't reach the web. If person_browser_do isn't among your tools, their panel just closed: tell them in one line to open it again (the DougBot button in Chrome's toolbar).)";

export function fromBrowserLine(meta: Record<string, unknown> | null | undefined): string {
  return meta?.fromBrowser === true ? `\n${FROM_BROWSER_NOTE}` : "";
}
