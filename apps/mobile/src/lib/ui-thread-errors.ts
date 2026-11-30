import { scheduleOnRN, scheduleOnUI } from "react-native-worklets";
import { recordAction } from "./breadcrumbs";
import { reportError } from "./error-reports";
import { guardUiRuntime, shouldReport } from "./ui-guard";

/**
 * Errors the UI thread caught instead of dying (ADR 0104's addendum of 2026-11-30): reported like any other, tagged
 * `ui_thread` with where it was caught (`scroll:<screen part>`, `mapper`, `frame`, `frame_callback`, `microtask`), and
 * left in the breadcrumbs. Never more than once in `REPORT_WINDOW_MS` for the same place and message: a mapper that
 * throws throws on every frame.
 */
const REPORT_WINDOW_MS = 30_000;

/** On the React Native thread: what the UI thread sent over. */
function reportUiThreadError(where: string, name: string, message: string, stack: string) {
  recordAction("UiThread", `caught:${where}`);
  const error = new Error(message);
  error.name = name || "UiThreadError";
  if (stack) error.stack = stack;
  reportError(error, { ui_thread: where }, false);
}

/**
 * A worklet's catch: hands the error to the React Native thread to be reported, and never throws itself. Every scroll
 * handler of ours wraps its body in `try { … } catch (e) { uiThreadCaught("scroll:…", e) }`: a scroll event's handler
 * runs straight from the native event, where nothing above it catches.
 */
export function uiThreadCaught(where: string, error: unknown): void {
  "worklet";
  try {
    const failure = error as { name?: unknown; message?: unknown; stack?: unknown } | null;
    const message = typeof failure?.message === "string" ? failure.message : String(error);
    const g = globalThis as unknown as { __dougUiCaught?: Map<string, number> };
    if (!g.__dougUiCaught) g.__dougUiCaught = new Map();
    if (!shouldReport(g.__dougUiCaught, `${where}|${message}`, Date.now(), REPORT_WINDOW_MS)) return;
    scheduleOnRN(
      reportUiThreadError,
      where,
      typeof failure?.name === "string" ? failure.name : "",
      message.slice(0, 500),
      typeof failure?.stack === "string" ? failure.stack.slice(0, 4000) : "",
    );
  } catch {
    // Reporting must never be what throws.
  }
}

/**
 * Guards the UI runtime (`ui-guard.ts`): once, as the app starts, before any screen starts a mapper. Called at the
 * top of the root layout, beside `catchGlobalErrors`.
 */
export function installUiThreadGuard() {
  try {
    scheduleOnUI(() => {
      "worklet";
      // On the UI thread a throw closes the app: a guard that fails to install must cost only the guard.
      try {
        guardUiRuntime(globalThis as unknown as Record<string, unknown>, uiThreadCaught);
      } catch {
        // Left unguarded; the screens still run as before.
      }
    });
  } catch (error) {
    reportError(error, { ui_thread: "install" }, false);
  }
}
