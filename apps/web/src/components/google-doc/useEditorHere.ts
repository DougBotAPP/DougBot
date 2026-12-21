import { useMatchMedia } from "@/hooks/useMatchMedia";
import { inDesktopApp } from "@/lib/desktop-env";
import { inExtension } from "@/lib/extension-env";

/**
 * Whether a file opens in Google's own editor first: a browser's window on a computer, the one place where someone
 * signed in typed in it inside our page. On a phone, in the desktop app (its own cookies, no Google account) and in
 * the extension's panel it is unproven: a document starts on our reading there, the editor one press away.
 */
export const useEditorHere = () => useMatchMedia("(min-width: 861px)") && !inDesktopApp() && !inExtension();
