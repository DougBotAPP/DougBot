import * as Clipboard from "expo-clipboard";
import { File, Paths } from "expo-file-system";
import { Alert } from "react-native";
import { formatBreadcrumbTrail, getBreadcrumbs } from "./breadcrumbs";

type Handler = (error: unknown, isFatal?: boolean) => void;
type ErrorUtilsLike = { getGlobalHandler(): Handler; setGlobalHandler(handler: Handler): void };

/** In the app's own documents: never sent anywhere, gone with the app. */
const NAME = "last-crash.txt";
/** The trail kept under an error: enough to see the way in, short enough to read off a phone. */
const TRAIL_LINES = 25;

/**
 * Keeps the last error that closed the app (its time, message and stack) in a file of the app's own folder before
 * the system's handler ends it, so a crash of a test build can be read off the phone afterwards (`xcrun devicectl
 * device copy from --domain-type appDataContainer`) when nothing was attached to watch it. Errors drawing a screen
 * don't get here: its error boundary shows them (`ScreenError`).
 *
 * The trail of what the person was doing goes under it (`breadcrumbs.ts`): a native crash in a TestFlight build leaves
 * no JavaScript stack anyone can read, and "was on /chat/:id, pulled to refresh, opened a menu" is the part that says
 * where it happened. Both are already scrubbed: a route's pattern, a kind of action, never words typed.
 */
/** Bumped whenever this run writes a fresh crash file so the deferred startup check never deletes a new error. */
let writeGen = 0;

/** Writes an error to the same file: one that closed the app, or one caught on its way to closing it (`caught`). */
export function keepError(error: unknown, where = "") {
  try {
    writeGen += 1;
    const e = error instanceof Error ? error : new Error(String(error));
    const trail = formatBreadcrumbTrail(getBreadcrumbs().slice(-TRAIL_LINES));
    const head = `${new Date().toISOString()}${where ? ` ${where}` : ""}\n${e.message}\n${e.stack ?? ""}\n`;
    new File(Paths.document, NAME).write(trail ? `${head}\n${trail}\n` : head);
  } catch {
    // Nothing to keep it in.
  }
}

/** The error's words for a person to copy and send: when, the message and the first lines of its stack. */
function errorText(error: unknown) {
  const e = error instanceof Error ? error : new Error(String(error));
  return `${new Date().toISOString()}\n${e.name}: ${e.message}\n${(e.stack ?? "").split("\n").slice(0, 25).join("\n")}`;
}

let showing = false;
/** One alert at a time, with the error's words and a way to copy them. */
function showError(title: string, text: string) {
  if (showing) return;
  showing = true;
  Alert.alert(title, text, [
    {
      text: "Copiar texto",
      onPress: () => {
        showing = false;
        void Clipboard.setStringAsync(text).catch(() => undefined);
      },
    },
    { text: "Fechar", style: "cancel", onPress: () => (showing = false) },
  ]);
}

/**
 * Diagnostic build: a fatal JavaScript error is kept, shown on screen with its words to copy, and the app goes on
 * instead of closing, so the error that froze the app on builds 20 to 25 can be read off the phone and sent.
 *
 * The handler that was there goes on after this one: `catchGlobalErrors` (mounted after this, `app/_layout.tsx`) puts
 * the reporter's handler on top of the one set here, and the one set here must keep calling whatever came before it,
 * or an engine's own handler (a development client's red box, a previous diagnostic) is silently lost.
 */
export function keepLastCrash() {
  const errorUtils = (globalThis as { ErrorUtils?: ErrorUtilsLike }).ErrorUtils;
  if (!errorUtils) return;
  const previous = errorUtils.getGlobalHandler();
  errorUtils.setGlobalHandler((error, isFatal) => {
    keepError(error, isFatal ? "fatal" : "");
    showError(isFatal ? "Erro que fecharia o app" : "Erro no app", errorText(error));
    previous(error, isFatal);
  });
  // What the last run kept before it ended (a crash the handler saw), read off the cold-boot path after 4 s.
  const startGen = writeGen;
  setTimeout(() => {
    void (async () => {
      if (writeGen !== startGen) return;
      try {
        const file = new File(Paths.document, NAME);
        if (!file.exists) return;
        const text = await file.text();
        if (writeGen !== startGen) return;
        file.delete();
        if (text.trim()) showError("Erro da última vez", text);
      } catch {
        // Nothing kept.
      }
    })();
  }, 4000);
}
