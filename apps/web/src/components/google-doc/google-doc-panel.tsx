import type { GoogleDocTarget } from "@dougbot/client";
import { type GoogleFileLink, googleFileLinkOf, googlePlaceOf } from "@dougbot/client/lib/google-docs-links";
import { createContext, useContext } from "react";

/** A Google file to show beside the conversation: a Docs, Sheets or Slides link, or the document an edit acts on. */
export interface GoogleFileTarget {
  /** Its address; null only for an edit asked before cards kept it. */
  url: string | null;
  /** The edit it was opened from. */
  approvalId?: string;
  /** Its name, as that edit's card says it: until our reading gives it, and all there is of a presentation's. */
  title?: string;
}

/** One open file beside the conversation, among others in tabs (`GoogleDocTabs`). */
export interface DocTab {
  /** `panelKeyOf` its target: the same file opened again is this tab. */
  key: string;
  target: GoogleFileTarget;
  undo: boolean;
  at: number;
}

/** Most files kept open at once: the one opened longest ago goes when another opens. */
export const MOST_TABS = 6;

/**
 * Opens the Google Doc an approval's edit acts on, or a file a message links to, beside the conversation
 * (docs/adr/doug-0219-google-docs-edits.md, step 2). The conversation page holds it (`ChannelPage`); where there is
 * none (Notificações, the right hand's card) the card's link opens the document in Google Docs instead.
 */
export interface GoogleDocPanelControl {
  /** `undo`: opens straight on "Desfazer"'s check of what changes. */
  open: (target: GoogleFileTarget, options?: { undo?: boolean }) => void;
  /** What is in sight, if anything: not a file under another panel. */
  current: GoogleFileTarget | null;
}

export const GoogleDocPanelContext = createContext<GoogleDocPanelControl | null>(null);

export const useGoogleDocPanel = () => useContext(GoogleDocPanelContext);

/** Whether an approval edits a Google Doc the panel can show. */
export const isGoogleDocEdit = (approval: { tool: string; preview?: { target: { kind: string } } | null }) =>
  approval.preview?.target.kind === "google_doc" || /_docs_(edit|undo)$/.test(approval.tool);

const fileOf = (target: GoogleFileTarget) => (target.url ? googleFileLinkOf(target.url) : null);

/**
 * What the panel's element is held by: the file, so another edit of the same one, or its link after its card, never
 * makes it anew and Google's editor in it never loads again.
 */
export const panelKeyOf = (target: GoogleFileTarget) => fileOf(target)?.documentId ?? target.approvalId ?? "";

/** Whether `target` is what the panel shows: a link to another sheet or slide of the open file isn't. */
export const showsDoc = (panel: GoogleDocPanelControl, target: GoogleFileTarget) => {
  if (!panel.current) return false;
  if (target.approvalId) return panel.current.approvalId === target.approvalId;
  if (panelKeyOf(panel.current) !== panelKeyOf(target)) return false;
  const place = googlePlaceOf(target.url);
  return !place || place === googlePlaceOf(panel.current.url);
};

/** What our server reads of it: a document only. In a conversation, only the edits asked there are followed. */
export function readingOf(
  target: GoogleFileTarget,
  file: GoogleFileLink | null,
  channelId: string,
): GoogleDocTarget | null {
  if (target.approvalId) return { approvalId: target.approvalId };
  return file?.kind === "document" ? { documentId: file.documentId, tabId: file.tabId, channelId } : null;
}
