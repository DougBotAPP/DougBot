import { splitAtNames } from "@dougbot/client/lib/text";
import { type AgentAppearance, codeAndBold, Icon } from "@dougbot/ui";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from "react";
import { createPortal } from "react-dom";
import { AgentWho } from "@/components/AgentAvatar";

/**
 * Minimal toasts in the design language (glass, overlay shadow, icon + words, the tone's soft glow from the right).
 * Failed writes show the server's message; confirmations are rare and short.
 */
export interface Toast {
  id: number;
  tone: "success" | "info" | "warning" | "error" | "neutral";
  text: string;
  /** A second, smaller line ("Salvo" → "Autonomia: Pergunta sempre"). */
  detail?: string;
  /** Quick actions ("Ajustar", "Desfazer"); usually one. */
  actions?: ToastAction[];
  /** The agent the words name: its face goes before its name. */
  who?: ToastWho;
  /** Its time is up: it plays its exit (`.ac-toast[data-leaving]`, `--dur-fast`) before it goes. */
  leaving?: boolean;
  /** Visible lifetime in milliseconds (used by `.ac-toast__timer`). */
  duration?: number;
}

/**
 * An agent named in a toast. Toasts draw outside the workspace (no directory there), so the caller hands its look.
 */
export interface ToastWho {
  name: string;
  appearance?: AgentAppearance;
}

/** Words for a toast: plain, or naming an agent (`who`), drawn with its face before its name. */
export type ToastText = string | { text: string; who: ToastWho };

export interface ToastAction {
  label: string;
  run: () => void;
}

interface ToastApi {
  show: (text: ToastText, tone?: Toast["tone"], action?: ToastAction | ToastAction[], detail?: string) => void;
}

const ToastContext = createContext<ToastApi>({ show: () => {} });

/**
 * How long a toast stays; a word said in a toast's place (`useSaid`) stays as long, and so does an action that waits
 * for its Desfazer (cancelling an invitation).
 */
export const TOAST_MS = 6000;
/** Errors and action toasts (Desfazer) stay a bit longer so the person has time to read or act. */
const TOAST_LONG_MS = 10_000;

let nextId = 1;
/** A toast's exit (`--dur-fast`). */
const LEAVE_MS = 140;

/** A tiny store so non-React code (the QueryClient) can raise toasts. */
export function createToastStore() {
  let toasts: Toast[] = [];
  const timers = new Map<
    number,
    {
      fade?: ReturnType<typeof setTimeout>;
      drop?: ReturnType<typeof setTimeout>;
      start: number;
      remaining: number;
      paused: boolean;
    }
  >();
  const listeners = new Set<() => void>();
  const emit = () => {
    for (const l of listeners) l();
  };
  const clearTimers = (id: number) => {
    const entry = timers.get(id);
    if (!entry) return;
    if (entry.fade) clearTimeout(entry.fade);
    if (entry.drop) clearTimeout(entry.drop);
  };
  const schedule = (id: number, ms: number) => {
    clearTimers(id);
    const entry = {
      start: Date.now(),
      remaining: ms,
      paused: false,
      fade: undefined as ReturnType<typeof setTimeout> | undefined,
      drop: undefined as ReturnType<typeof setTimeout> | undefined,
    };
    entry.fade = setTimeout(
      () => {
        toasts = toasts.map((t) => (t.id === id ? { ...t, leaving: true } : t));
        emit();
        entry.drop = setTimeout(() => {
          timers.delete(id);
          toasts = toasts.filter((t) => t.id !== id);
          emit();
        }, LEAVE_MS);
      },
      Math.max(0, ms),
    );
    timers.set(id, entry);
  };
  return {
    show(words: ToastText, tone: Toast["tone"] = "success", action?: ToastAction | ToastAction[], detail?: string) {
      const actions = action ? (Array.isArray(action) ? action : [action]) : [];
      const text = typeof words === "string" ? words : words.text;
      const duration = tone === "error" || actions.length > 0 ? TOAST_LONG_MS : TOAST_MS;
      const toast = {
        id: nextId++,
        tone,
        text,
        duration,
        ...(typeof words === "string" ? {} : { who: words.who }),
        ...(detail ? { detail } : {}),
        ...(actions.length > 0 ? { actions } : {}),
      };
      // Deduplicate plain status toasts, but keep separate Undoable action toasts so rapid triage never drops Undo.
      const dedupe = (t: Toast) => {
        if (t.text !== text) return true;
        if (actions.length > 0 && t.actions?.length) return true;
        clearTimers(t.id);
        timers.delete(t.id);
        return false;
      };
      toasts = [...toasts.filter(dedupe), toast].slice(-3);
      emit();
      schedule(toast.id, duration);
    },
    pause(id: number) {
      const entry = timers.get(id);
      if (!entry || entry.paused) return;
      clearTimers(id);
      entry.paused = true;
      entry.remaining = Math.max(200, entry.remaining - (Date.now() - entry.start));
    },
    resume(id: number) {
      const entry = timers.get(id);
      if (!entry?.paused) return;
      schedule(id, entry.remaining);
    },
    dismiss(id: number) {
      clearTimers(id);
      timers.delete(id);
      toasts = toasts.filter((t) => t.id !== id);
      emit();
    },
    get: () => toasts,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
export type ToastStore = ReturnType<typeof createToastStore>;

export function ToastProvider({
  store,
  closeLabel,
  lead,
  children,
}: {
  store: ToastStore;
  closeLabel: string;
  /** What stays at the top of the stack until it is put away (the update card). */
  lead?: ReactNode;
  children: ReactNode;
}) {
  const toasts = useSyncExternalStore(store.subscribe, store.get, store.get);
  const show = useCallback(
    (text: ToastText, tone?: Toast["tone"], action?: ToastAction | ToastAction[], detail?: string) =>
      store.show(text, tone, action, detail),
    [store],
  );
  // Stable: a toast appearing must not re-render everything that can show one.
  const value = useMemo(() => ({ show }), [show]);
  return (
    <ToastContext.Provider value={value}>
      {children}
      {/* In <body>, beside any side panel (also there): everything else goes inert under one, and a Desfazer must not. */}
      {createPortal(
        // `aria-live` here, there before any dialog opens: a modal hides from assistive tech all but live regions, and a
        // toast raised under one must keep its Desfazer within reach.
        <div className="ac-toasts" aria-live="polite">
          {lead}
          {toasts.map((toast) => (
            // biome-ignore lint/a11y/noStaticElementInteractions: hover/focus pauses auto-dismiss while reading.
            <div
              key={toast.id}
              className={`ac-toast ac-toast--${toast.tone}`}
              role={toast.tone === "error" || toast.tone === "warning" ? "alert" : "status"}
              aria-live={toast.tone === "error" || toast.tone === "warning" ? "assertive" : "polite"}
              data-leaving={toast.leaving || undefined}
              onPointerEnter={() => store.pause(toast.id)}
              onPointerLeave={() => store.resume(toast.id)}
              onFocus={() => store.pause(toast.id)}
              onBlur={(e) => {
                if (!e.currentTarget.contains(e.relatedTarget)) store.resume(toast.id);
              }}
            >
              {/* The tone's own mark in a round tile of its colour (the vidro toast, 24 November 2026). */}
              <span className="ac-toast__badge" aria-hidden="true">
                <Icon
                  name={
                    toast.tone === "error" || toast.tone === "warning"
                      ? "alert"
                      : toast.tone === "info"
                        ? "info"
                        : "check"
                  }
                  size={16}
                />
              </span>
              {/* Actions that don't fit beside the words go under them, the × stays beside the first line. */}
              <span className="ac-actline">
                <span className="ac-toast__text">
                  {toast.detail ? (
                    <>
                      <b className="ac-toast__title">
                        <ToastWords toast={toast} />
                      </b>
                      <small className="ac-toast__detail">{codeAndBold(toast.detail)}</small>
                    </>
                  ) : (
                    <ToastWords toast={toast} />
                  )}
                </span>
                {toast.actions?.length ? (
                  <span className="ac-toast__acts ac-acts">
                    {toast.actions.map((action) => (
                      <button
                        key={action.label}
                        type="button"
                        className="ac-btn ac-btn--ghost ac-btn--sm"
                        onClick={() => {
                          action.run();
                          store.dismiss(toast.id);
                        }}
                      >
                        {action.label}
                      </button>
                    ))}
                  </span>
                ) : null}
              </span>
              <button
                type="button"
                className="ac-btn ac-btn--ghost ac-btn--sm ac-btn--icon ac-toast__close"
                aria-label={closeLabel}
                onClick={() => store.dismiss(toast.id)}
              >
                <Icon name="close" size={16} />
              </button>
              {/* How long it stays: a thin line along its foot that runs out as it goes. */}
              {!toast.leaving && (
                <span
                  className="ac-toast__timer"
                  aria-hidden="true"
                  style={{ animationDuration: `${toast.duration ?? TOAST_MS}ms` }}
                />
              )}
            </div>
          ))}
        </div>,
        document.body,
      )}
    </ToastContext.Provider>
  );
}

export const useToast = () => useContext(ToastContext);

/**
 * A toast's words, a command or a setting in them as code; the agent it names with its face before the name
 * (`.ac-who`), as in the conversation.
 */
function ToastWords({ toast }: { toast: Toast }) {
  const who = toast.who;
  if (!who) return <>{codeAndBold(toast.text)}</>;
  return (
    <>
      {splitAtNames(toast.text, [who.name]).map((part, i) =>
        typeof part === "string" ? (
          codeAndBold(part, `w${i}`)
        ) : (
          <AgentWho key="who" name={who.name} appearance={who.appearance} />
        ),
      )}
    </>
  );
}

/**
 * A word said in a toast's place, for as long as a toast would stay: a window that fills the page says it in a line
 * of its own, where a toast would land on its corner. `at` makes the same words said again new.
 */
export function useSaid() {
  const [said, setSaid] = useState<{ text: string; error: boolean; at: number } | null>(null);
  useEffect(() => {
    if (!said) return;
    const id = setTimeout(() => setSaid(null), TOAST_MS);
    return () => clearTimeout(id);
  }, [said]);
  const say = useCallback((text: string, error = false) => setSaid({ text, error, at: Date.now() }), []);
  const unsay = useCallback(() => setSaid(null), []);
  return { said, say, unsay };
}
