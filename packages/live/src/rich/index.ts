/** Rich text (ADR 0196 §2): the schema, plain data, light Markdown and y-prosemirror's encoding without ProseMirror. */
export type { RichAttrSpec, RichMarkName, RichMarkSpec, RichNodeSpec, RichSchemaSpec } from "./schema";
export { RICH_MARKS, RICH_MAX_LEVEL, RICH_SCHEMA_SPEC } from "./schema";
export {
  clipRich,
  isRichColor,
  isRichHref,
  normalizeRich,
  paragraphAttrs,
  plainRich,
  richFromText,
  richLength,
  richText,
  richToMarkdown,
  runMarks,
  sameRich,
} from "./text";
export type { RichAlign, RichDoc, RichList, RichParagraph, RichRun } from "./types";
export { editParagraphTexts, fragmentText, readRich, richFragment, setRichText, writeRich } from "./yjs";
