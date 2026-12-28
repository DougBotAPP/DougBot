import { Host, TextField, type TextFieldRef, useNativeState } from "@expo/ui/swift-ui";
import {
  accessibilityLabel,
  font,
  foregroundStyle,
  frame,
  lineLimit,
  opacity,
  textFieldStyle,
  tint,
} from "@expo/ui/swift-ui/modifiers";
import { memo, useCallback, useImperativeHandle, useMemo, useRef } from "react";
import { StyleSheet } from "react-native";
import { liquidHere } from "./Glass";
import type { NativeFieldProps } from "./native-field";

export type { NativeFieldHandle, NativeFieldProps } from "./native-field";

/** iOS 26 and on (its Liquid Glass, and a field whose selection the app reads): the field is SwiftUI's own. */
export const NATIVE_FIELD = liquidHere;

const MATCH_CONTENTS = { vertical: true } as const;

/**
 * The conversation's field as iOS draws its own (docs/adr/doug-0070-native-chrome.md, addendum 2026-12-07): SwiftUI's
 * `TextField` growing down to six lines, with the system's placeholder, caret, selection, dictation and text menu. The
 * composer keeps the words in its own state too (drafts, mentions, formatting): what it puts in goes through `set`.
 */
export const NativeField = memo(function NativeField({
  ref,
  initial,
  placeholder,
  color,
  caret,
  scheme,
  hidden,
  minHeight,
  onChange,
  onSelection,
  onFocusChange,
}: NativeFieldProps) {
  const text = useNativeState(initial);
  const field = useRef<TextFieldRef>(null);
  // What the composer put in itself: its echo from the field is no typing (no "está digitando…").
  const putRef = useRef<string | null>(null);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const handleTextChange = useCallback((next: string) => {
    const echo = putRef.current === next;
    putRef.current = null;
    onChangeRef.current(next, echo);
  }, []);
  const modifiers = useMemo(
    () => [
      textFieldStyle("plain"),
      font({ size: 16 }),
      lineLimit({ min: 1, max: 6 }),
      foregroundStyle(color),
      tint(caret),
      // One line sits on the buttons' middle beside it; more lines grow the field upward.
      frame({ minHeight, alignment: "leading" }),
      accessibilityLabel(placeholder),
      opacity(hidden ? 0 : 1),
    ],
    [color, caret, minHeight, placeholder, hidden],
  );
  useImperativeHandle(
    ref,
    () => ({
      set: (next, at = next.length) => {
        putRef.current = next;
        text.set(next);
        void field.current?.setSelection(at, at);
      },
      select: (start, end) => {
        void field.current?.setSelection(start, end);
      },
      focus: () => {
        void field.current?.focus();
      },
      blur: () => {
        void field.current?.blur();
      },
    }),
    [text],
  );
  return (
    <Host matchContents={MATCH_CONTENTS} colorScheme={scheme} style={styles.host}>
      <TextField
        ref={field}
        text={text}
        placeholder={placeholder}
        axis="vertical"
        onTextChange={handleTextChange}
        onSelectionChange={onSelection}
        onFocusChange={onFocusChange}
        modifiers={modifiers}
      />
    </Host>
  );
});

const styles = StyleSheet.create({ host: { flex: 1, minWidth: 0 } });
