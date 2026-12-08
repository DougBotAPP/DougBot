import type { Ref } from "react";

/** What the composer does to the system's field (`NativeField`): its words, its selection and its focus. */
export interface NativeFieldHandle {
  /** Puts these words in the field, the caret at `at` (their end by default). */
  set: (text: string, at?: number) => void;
  select: (start: number, end: number) => void;
  focus: () => void;
  blur: () => void;
}

export interface NativeFieldProps {
  ref?: Ref<NativeFieldHandle>;
  /** The words it opens with (a draft brought back). */
  initial: string;
  placeholder: string;
  /** The words' color and the caret's. */
  color: string;
  caret: string;
  scheme: "light" | "dark";
  /** Under the dictation's overlay: kept in place, not seen. */
  hidden: boolean;
  /** One line's height: the buttons beside it. */
  minHeight: number;
  /** Every change of the words; `echo` when they are what `set` just put. */
  onChange: (text: string, echo: boolean) => void;
  onSelection: (selection: { start: number; end: number }) => void;
  onFocusChange: (focused: boolean) => void;
}
