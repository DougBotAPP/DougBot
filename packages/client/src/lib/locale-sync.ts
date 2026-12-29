import { type AppLocale, isAppLocale } from "@dougbot/i18n/locale";
import { useEffect, useRef } from "react";

type Choice = AppLocale | "auto";
type ServerLocale = { locale?: string | null; localeAuto?: boolean };
type Patch = { locale: AppLocale; auto: boolean };
export type SendLocale = (patch: Patch) => Promise<unknown>;

/** What a device keeps: the language it shows (or "auto", this device's own) and whether the server has yet to hear it. */
export interface LocaleState {
  stored: Choice | null;
  /** A local choice still awaiting confirmation. Retry at the next sign-in. */
  pending: boolean;
}

/**
 * Once signed in, the language every device of the person shows (ADR 0122):
 * 1. A pick on this device the server hasn't heard (`pending`) wins and is sent, "auto" included.
 * 2. A language kept on this device while the server has none picked (`localeAuto` not false) is the person's pick
 *    too: one made before the server kept picks, or one whose send failed. It wins and is sent.
 * 3. Else a language the person picked anywhere (`localeAuto` false) wins.
 * 4. Else each device follows its own (`detected`), and the server keeps the last one detected for emails and pushes.
 */
export function localeSync(input: { state: LocaleState; detected: AppLocale; server: ServerLocale }): {
  use: AppLocale;
  store: Choice;
  patch?: Patch;
} {
  const { state, detected, server } = input;
  const pending = state.pending && state.stored !== null;
  const own = state.stored && state.stored !== "auto" ? state.stored : null;
  const picked = server.localeAuto === false && isAppLocale(server.locale) ? server.locale : null;
  if (own && (pending || !picked)) return { use: own, store: own, patch: { locale: own, auto: false } };
  if (picked && !pending) return { use: picked, store: picked };
  return {
    use: detected,
    store: "auto",
    ...(server.locale !== detected || server.localeAuto === false ? { patch: { locale: detected, auto: true } } : {}),
  };
}

/** The device keeps the latest pick immediately. Serialize sends, dropping superseded queued picks. */
export function localePreferences(
  key: string,
  flag: string,
  get: (key: string) => string | null,
  set: (key: string, value: string | null) => void,
) {
  let latest: { store: Choice; locale: AppLocale; pending: boolean; send: SendLocale } | undefined;
  let sending = false;
  function read(): LocaleState {
    try {
      const v = get(key);
      const stored = v === "auto" || isAppLocale(v) ? v : null;
      return { stored, pending: stored !== null && get(flag) === "1" };
    } catch {
      return { stored: null, pending: false };
    }
  }
  function remember(store: Choice, pending: boolean) {
    latest = undefined;
    try {
      set(key, store);
      set(flag, pending ? "1" : null);
    } catch {
      /* A device can refuse storage. */
    }
  }
  async function flush() {
    sending = true;
    while (latest) {
      const job = latest;
      try {
        await job.send({ locale: job.locale, auto: job.store === "auto" });
        // A later pick can have the same value. Another window can change the stored value.
        if (job === latest && job.pending && read().stored === job.store) set(flag, null);
      } catch {
        // Leave a failed pick pending for the next sign-in.
      }
      if (job === latest) latest = undefined;
    }
    sending = false;
  }
  function save(store: Choice, locale: AppLocale, pending: boolean, send?: SendLocale) {
    remember(store, pending);
    if (!send) return;
    latest = { store, locale, pending, send };
    if (!sending) void flush();
  }
  return {
    read,
    remember,
    pick: (store: Choice, locale: AppLocale, send?: SendLocale) => save(store, locale, true, send),
    sync(server: ServerLocale, detected: AppLocale, send: SendLocale) {
      const state = read();
      const { use, store, patch } = localeSync({ state, detected, server });
      // Device detection alone must never override a later explicit pick on another device.
      save(store, use, !!patch && (state.pending || !patch.auto), patch ? send : undefined);
      return use;
    },
  };
}

/** Reconcile each sign-in, including a return by the same person. */
export function useLocaleSync(opts: {
  user: ({ id: string } & ServerLocale) | null | undefined;
  preferences: ReturnType<typeof localePreferences>;
  detected: () => AppLocale;
  apply: (code: AppLocale) => void;
  send: SendLocale;
}) {
  const done = useRef<string | null>(null);
  const { user, preferences, detected, apply, send } = opts;
  useEffect(() => {
    if (!user) {
      done.current = null;
      return;
    }
    if (done.current === user.id) return;
    done.current = user.id;
    apply(preferences.sync(user, detected(), send));
  }, [user, preferences, detected, apply, send]);
}
