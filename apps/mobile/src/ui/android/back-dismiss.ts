/**
 * Decides whether a hardware Back press on an Android screen should consume the event: ignores unfocused screens so
 * inactive tabs/routes in the stack never intercept Back, closes an open ⓘ hint first, then runs `onBack`.
 * Pure helper (no React Native imports) so unit tests exercise every branch cleanly.
 */
export function androidBackStep({
  focused,
  closeHint,
  onBack,
}: {
  focused: boolean;
  closeHint: () => boolean;
  onBack: () => void;
}): boolean {
  if (!focused) return false;
  if (closeHint()) return true;
  onBack();
  return true;
}
