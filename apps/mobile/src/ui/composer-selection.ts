/**
 * Pure caret, selection, and Android keyboard-reopen rules for `Composer`:
 * kept free of React Native imports so Bun unit tests exercise them directly.
 */

export interface SelectionRange {
  start: number;
  end: number;
}

/** Clamps a caret offset into `[0, text.length]`, falling back to the end for non-finite values. */
export function clampCaret(text: string, caret: number): number {
  if (!Number.isFinite(caret)) return text.length;
  return Math.max(0, Math.min(Math.trunc(caret), text.length));
}

/**
 * Best-effort caret position right after `onChangeText`, before (or without) `onSelectionChange`.
 * Keeps typing `@` at the end or inserting/deleting in the middle from lagging behind the text.
 */
export function nextCaretOnChange(prevText: string, prevCaret: number, nextText: string): number {
  const clamped = clampCaret(prevText, prevCaret);
  const delta = nextText.length - prevText.length;
  if (clamped === prevText.length) return nextText.length;
  if (delta === 0) return clamped;
  const candidate = clampCaret(nextText, clamped + delta);
  const suffix = prevText.slice(clamped);
  if (nextText.endsWith(suffix)) {
    const expectedStart = candidate - (delta > 0 ? delta : 0);
    if (prevText.slice(0, expectedStart) === nextText.slice(0, expectedStart)) return candidate;
  }
  return clampCaret(nextText, clamped);
}

/** Whether a native `onSelectionChange` event matches the pending programmatic selection. */
export function isSelectionMatch(pending: SelectionRange, incoming: SelectionRange): boolean {
  return pending.start === incoming.start && pending.end === incoming.end;
}

/**
 * On Android, dismissing the soft keyboard leaves the `EditText` focused so `focus()` alone is a no-op.
 * Re-open only when explicitly focusing a field that already holds focus while the soft keyboard is hidden.
 */
export function shouldReopenAndroidKeyboard(input: {
  os: string;
  focused: boolean;
  keyboardVisible: boolean;
}): boolean {
  return input.os === "android" && input.focused && !input.keyboardVisible;
}
