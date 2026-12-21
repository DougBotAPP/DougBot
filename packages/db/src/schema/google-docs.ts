import { index, jsonb, pgTable, text, timestamp, unique, uuid } from "drizzle-orm/pg-core";
import { organizations } from "./tenancy";

/**
 * A Drive picture an edit puts in a Google Doc: the very version its card showed, and its size on the page in points.
 * The link Google fetches it from is made when the edit runs and never kept.
 */
export interface GoogleDocImage {
  artifactId: string;
  version: number;
  name: string;
  width: number;
  height: number;
  /** The web address it was downloaded from, when it came from the internet: the card names it, and the edit reuses that copy. */
  source?: string;
}

/**
 * One change to a range of a Google Doc, kept so it can be undone: where it was resolved and how to put it back. The
 * same shape stores a change an edit made (`docs_edit`) and its inverse (`docs_undo`): `start`/`end` are the
 * document's own indexes (UTF-16 code units), `old` the text the range holds, `text` the text it gets.
 */
export interface GoogleDocChange {
  /** One replacement requested from a previous action in this conversation. */
  redoOf?: { editId: string; actionIndex: number };
  kind: "replace" | "insert" | "delete" | "format" | "restore";
  start: number;
  end: number;
  old: string;
  text: string;
  /** What a style change sets (`format`), or an insertion sets on the paragraphs it adds (spaces in points). */
  style?: {
    bold?: boolean;
    italic?: boolean;
    heading?: string;
    bullets?: boolean;
    alignment?: string;
    spaceBefore?: number;
    spaceAfter?: number;
  };
  /**
   * The picture an insertion puts in, at the one object character of its `text`; on the deletion that undoes it, with
   * the id Google gave it (`objectId`): only that picture is ever taken out.
   */
  image?: GoogleDocImage & { objectId?: string };
  /** The paragraphs an insertion with a `style` adds, as offsets in its `text`. */
  paragraphs?: { from: number; to: number }[];
  /**
   * Puts styles back (`restore`): each run's bold and italic and each paragraph's style (null: inherited). On an
   * insertion that styled the paragraph it went into, and on the deletion that undoes it: that paragraph's own.
   */
  restore?: {
    runs: { start: number; end: number; bold: boolean | null; italic: boolean | null }[];
    paragraphs: {
      start: number;
      end: number;
      heading: string | null;
      bullet: boolean;
      alignment?: string | null;
      spaceBefore?: number | null;
      spaceAfter?: number | null;
    }[];
    fields: {
      bold?: true;
      italic?: true;
      heading?: true;
      bullets?: "created" | "deleted";
      alignment?: true;
      spaceBefore?: true;
      spaceAfter?: true;
    };
  };
  /**
   * An inverse's place once the document moves: the text around it as the edit left it and, for each reach the plan
   * compares (`docs-plan.ts`), which one of how many places alike it was.
   */
  near?: { before: string; after: string; nth: number[]; of: number[] };
}

/**
 * An action of an edit that no longer stands as the edit made it: `index`, its place in `inverse` (the order of the
 * places the edit changed). `withdrawn`: put back, by a person or by an agent's `docs_undo`.
 */
export interface GoogleDocSettled {
  index: number;
  state: "withdrawn" | "redone";
  at: string;
  byUserId?: string;
  byAgentId?: string;
}

/**
 * An edit an agent made to a Google Doc through the native Google connector (docs/adr/doug-0219-google-docs-edits.md):
 * the document, the connection and account it went through, the revision it left the document at and the changes that
 * undo it (`inverse`, in that revision's indexes). `docs_undo` applies them where that text stands now, only while it
 * is as the edit left it, then sets `undone_at`. A person may also put back one action of it (`settled`): the others'
 * `inverse` is then told again by what stands around each. Made by `EXTRA_COLUMNS` (`packages/db/src/client.ts`), not by a numbered
 * migration.
 */
export const googleDocEdits = pgTable(
  "google_doc_edits",
  {
    id: uuid().primaryKey(),
    orgId: uuid()
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    connectionId: uuid().notNull(),
    agentId: uuid(),
    runId: uuid(),
    documentId: text().notNull(),
    /** The tab it changed; null: a document read without tabs. */
    tabId: text(),
    title: text().notNull(),
    /** The Google account it went through (its email), as the agent and the person read it. */
    account: text(),
    revisionBefore: text().notNull(),
    revisionAfter: text().notNull(),
    changes: jsonb().$type<GoogleDocChange[]>().notNull(),
    inverse: jsonb().$type<GoogleDocChange[]>().notNull(),
    /** The actions put back one by one; the others stand. */
    settled: jsonb().$type<GoogleDocSettled[]>().notNull().default([]),
    /** Undone (`docs_undo`, or its last action put back), and the revision that left. */
    undoneAt: timestamp({ withTimezone: true }),
    undoRevision: text(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index().on(t.orgId, t.documentId, t.createdAt)],
);

/** A piece of a slide's text with one style, as Google gives it (`TextStyle`; what isn't said is inherited). */
export interface GoogleSlideRun {
  start: number;
  end: number;
  style: Record<string, unknown>;
}

/**
 * One thing an edit of a Google Slides presentation changed (docs/adr/doug-0220-google-slides-edits.md): the words of
 * a text box or table cell, a slide or an element put in or taken out, or a slide's looks.
 */
export interface GoogleSlideChange {
  kind: "text" | "slide_added" | "slide_removed" | "slide_moved" | "item_added" | "item_removed" | "look";
  objectId: string;
  /** The table cell, when the text is one's. */
  cell?: { row: number; column: number };
  /** The slide's number when it was changed, 1 the first. */
  slide: number;
  pageId?: string;
  imageAdded?: boolean;
  previousTransform?: {
    scaleX?: number;
    scaleY?: number;
    shearX?: number;
    shearY?: number;
    translateX?: number;
    translateY?: number;
    unit?: string;
  };
  picture?: { png: string; corners: [number, number][] };
  /** What the text is on the slide (TITLE, BODY, NOTES…); null: a text box, or no text. */
  role: string | null;
  old: string;
  text: string;
  /** The styles `old` had, to put back with it. */
  oldRuns?: GoogleSlideRun[];
  /** The addresses it writes: where a link goes, where a picture comes from. */
  links?: string[];
  /** A print of the thing as the edit left it: it goes back only while it stands so. None: it can't go back. */
  after?: string;
}

/**
 * An edit an agent made to a Google Slides presentation (docs/adr/doug-0220-google-slides-edits.md), kept to list it
 * and to put it back, thing by thing (`settled`). Made by `EXTRA_COLUMNS`, not by a numbered migration.
 */
export const googleSlideEdits = pgTable(
  "google_slide_edits",
  {
    id: uuid().primaryKey(),
    orgId: uuid()
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    connectionId: uuid().notNull(),
    agentId: uuid(),
    runId: uuid(),
    presentationId: text().notNull(),
    title: text().notNull(),
    account: text(),
    changes: jsonb().$type<GoogleSlideChange[]>().notNull(),
    settled: jsonb().$type<GoogleDocSettled[]>().notNull().default([]),
    /** The action of an earlier edit it was asked to do again ("Refazer"). */
    redoOf: jsonb().$type<{ editId: string; actionIndex: number }>(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index().on(t.orgId, t.presentationId, t.createdAt)],
);

/** A workspace administrator's explicit approval for edits to one Google file. */
export const googleFileEditRules = pgTable(
  "google_file_edit_rules",
  {
    id: uuid().primaryKey().defaultRandom(),
    orgId: uuid()
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    kind: text().$type<"document" | "presentation" | `spreadsheets:${string}`>().notNull(),
    fileId: text().notNull(),
    createdByUserId: text().notNull(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [unique().on(t.orgId, t.kind, t.fileId)],
);
