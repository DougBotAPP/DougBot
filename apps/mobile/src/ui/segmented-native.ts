/** A segmented control of words alone, as the system draws it (`SegmentedNative`). */
export interface SegmentedNativeProps {
  labels: readonly string[];
  index: number;
  onIndex: (index: number) => void;
  /** What a screen reader calls the whole control. */
  label?: string;
}
