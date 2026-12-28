import type { Agent, LiveKind, LiveRef, LiveSelection } from "@dougbot/client";
import type { TFunction } from "i18next";
import { createContext, useContext, useSyncExternalStore } from "react";
import type { LiveAskRequest } from "./editor";

/*
 * A live file's own conversation, seen from the file (ADR 0199): the chat shown beside the file reads what the person
 * selected there (the quote over its composer, `meta.liveRef` on the next message), takes the text the file's buttons
 * put in it ("Pedir ao Atlas"), and sends a message's line about the file back to it. A module of its own, with no
 * editor in it, so every conversation can read it without loading the file's page.
 */

export interface FileTalkPrefill {
  text: string;
  key: number;
}

/**
 * The open file, as its conversation beside it needs it. Reactive selection (`about`) and `prefill` live behind
 * external-store subscriptions so `FileTalkContext` stays referentially static across cursor and selection changes.
 */
export interface FileTalk {
  artifactId: string;
  kind: LiveKind;
  title: string;
  /** The conversation's root (the panel's thread), once it exists. */
  rootId: string | null;
  /** Current selection quote over the composer, read imperatively (e.g. on send) without re-rendering on selection moves. */
  getAbout(): LiveSelection | null;
  /** Subscribes to changes in `getAbout()`. */
  subscribeAbout(listener: () => void): () => void;
  /** The quote's ×, and once a message carried it: it goes until the selection changes. */
  dropAbout(): void;
  /** Words to put in the composer ("@Atlas faz variações desta imagem"), a new `key` for each request. */
  getPrefill(): FileTalkPrefill | null;
  /** Subscribes to changes in `getPrefill()`. */
  subscribePrefill(listener: () => void): () => void;
  /** The composer took `prefill`. */
  tookPrefill(): void;
  /** A message's line about this file was clicked: the editor selects that part. */
  reveal(selection: LiveSelection): void;
}

const NOOP_SUBSCRIBE = () => () => {};

export const FileTalkContext = createContext<FileTalk | null>(null);

/** The file open beside this conversation, if any (null in every other chat). */
export const useFileTalk = () => useContext(FileTalkContext);

/** Subscribes only the caller to the file's current composer selection quote. */
export function useFileTalkAbout(talk: FileTalk | null): LiveSelection | null {
  return useSyncExternalStore(
    talk ? talk.subscribeAbout : NOOP_SUBSCRIBE,
    () => talk?.getAbout() ?? null,
    () => talk?.getAbout() ?? null,
  );
}

/** Narrow boolean subscription for whether the file currently has an active composer selection quote. */
export function useFileTalkHasAbout(talk: FileTalk | null): boolean {
  return useSyncExternalStore(
    talk ? talk.subscribeAbout : NOOP_SUBSCRIBE,
    () => Boolean(talk?.getAbout()),
    () => Boolean(talk?.getAbout()),
  );
}

/** Subscribes only the caller to composer prefill requests from the file's buttons. */
export function useFileTalkPrefill(talk: FileTalk | null): FileTalkPrefill | null {
  return useSyncExternalStore(
    talk ? talk.subscribePrefill : NOOP_SUBSCRIBE,
    () => talk?.getPrefill() ?? null,
    () => talk?.getPrefill() ?? null,
  );
}

export const LiveAskContext = createContext<((request?: LiveAskRequest) => void) | null>(null);

/** Two selections are the same part of the file (the quote dropped for one stays dropped until it changes). */
export const selectionKey = (s: LiveSelection | null | undefined) =>
  s ? JSON.stringify([s.label, s.sheet, s.range, s.slide, s.shapes, s.point, s.text, s.block]) : "";

/** A part of a file a message's line named in another chat, kept until the file's page opens and shows it. */
const waiting = new Map<string, LiveSelection>();

export const revealOnOpen = (fileId: string, selection: LiveSelection) => void waiting.set(fileId, selection);

/** The part to show when the page opens (once). */
export function takeRevealOnOpen(fileId: string): LiveSelection | null {
  const selection = waiting.get(fileId) ?? null;
  waiting.delete(fileId);
  return selection;
}

/** A spreadsheet's label is "Sheet!Range": its range and its sheet's name ("C2:D6", "Custos"). */
function sheetParts(label: string): { range: string; sheet: string } | null {
  const at = label.lastIndexOf("!");
  if (at <= 0 || at === label.length - 1) return null;
  return { sheet: label.slice(0, at), range: label.slice(at + 1) };
}

/**
 * The quote over the composer: "Sobre C2:D6 em Custos", "Sobre 1 imagem no quadro", "Sobre o slide 1", "Sobre o
 * trecho selecionado".
 */
export function aboutWords(t: TFunction, kind: LiveKind, selection: LiveSelection): string {
  const label = selection.label;
  const sheet = kind === "spreadsheet" ? sheetParts(label) : null;
  if (sheet) return t("live.conversation.about.range", sheet);
  const slide = kind === "slides" ? /\d+/.exec(label)?.[0] : undefined;
  if (slide) return t("live.conversation.about.slide", { n: slide });
  // A comment pinned on a canvas points at a spot, not at shapes.
  if (kind === "canvas" && selection.point && !selection.shapes?.length) return t("live.conversation.about.point");
  if (kind === "canvas") return t("live.conversation.about.canvas", { label });
  if (String(kind) === "document") return t("live.conversation.about.text");
  return t("live.conversation.about.other", { label });
}

/**
 * A message's line about the file: what (bold) and where (quiet): "C2:D6" in "Custos", "Slide 3" in the file,
 * "1 imagem" in "Banner de verão"; the file alone when nothing in particular was selected.
 */
export function aboutParts(t: TFunction, ref: LiveRef): { what: string; where: string } {
  const selection = ref.selection;
  const title = ref.title || t("live.conversation.untitled");
  if (!selection) return { what: title, where: t(`live.kinds.${ref.kind}` as "live.kinds.canvas") };
  const sheet = ref.kind === "spreadsheet" ? sheetParts(selection.label) : null;
  if (sheet) return { what: sheet.range, where: sheet.sheet };
  return { what: selection.label, where: title };
}

export const FileAgentContext = createContext<Agent | null>(null);

/**
 * The open file's agent (`useFileAgent` on the page, ADR 0199): whose face and name "Pedir ao Atlas" shows. Null
 * outside a file's page, or with no agent this person may ask.
 */
export const useFileAgentHere = () => useContext(FileAgentContext);
