import type { NativeFieldProps } from "./native-field";

export type { NativeFieldHandle, NativeFieldProps } from "./native-field";

/** Android and the board keep React Native's field (already the platform's own): SwiftUI's is iOS's alone. */
export const NATIVE_FIELD = false;

/** Never drawn where `NATIVE_FIELD` is off. */
export function NativeField(_props: NativeFieldProps): null {
  return null;
}
