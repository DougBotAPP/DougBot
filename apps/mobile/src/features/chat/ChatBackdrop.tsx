import { memo } from "react";
import { Stage } from "@/ui/Stage";

/**
 * The conversation's background: the redesign's stage (docs/adr/doug-0056-redesign-vidro-celular.md), the same soft
 * lights as every screen and no texture (the dot grid is gone: the mockups' background is almost plain). One static
 * drawing under the list, never inside it, so scrolling never draws it again. `accent` is kept for callers.
 */
export const ChatBackdrop = memo(function ChatBackdrop(_props: { accent?: string | null }) {
  return <Stage />;
});
