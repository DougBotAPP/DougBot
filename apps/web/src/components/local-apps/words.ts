import { errorText } from "@dougbot/client/lib/errors";
import { en, STRINGS } from "@dougbot/i18n";
import { appLocale } from "@dougbot/i18n/locale";
import { useTranslation } from "react-i18next";

interface RawLocalApps {
  title: string;
  subtitle: string;
  saveAsApp: string;
  saving: string;
  openApp: string;
  openInWorkspace: string;
  openWindow: string;
  openChat: string;
  back: string;
  rename: string;
  renameHint: string;
  saveName: string;
  savedName: string;
  remove: string;
  removed: string;
  undo: string;
  restored: string;
  installApp: string;
  uninstallApp: string;
  installed: string;
  uninstalled: string;
  addToDesktop: string;
  removeFromDesktop: string;
  addedToDesktop: string;
  removedFromDesktop: string;
  search: string;
  clearSearch: string;
  filterLabel: string;
  moreActions: string;
  tabs: { all: string; saved: string; samples: string };
  badges: { sample: string; saved: string; pinned: string; installed: string; desktop: string };
  empty: { allTitle: string; allText: string; filteredTitle: string; filteredText: string; reset: string };
  versions: {
    label: string;
    latest: string;
    revision: string;
    pin: string;
    unpin: string;
    pinnedToast: string;
    unpinnedToast: string;
  };
  connectors: { label: string; title: string; note: string };
  frame: {
    loading: string;
    failed: string;
    sourceDeleted: string;
    notFoundTitle: string;
    notFoundText: string;
    backToApps: string;
    disabledTitle: string;
    disabledText: string;
  };
  meta: { sample: string; count: string };
}

function formatVars(template: string, vars: Record<string, string | number>): string {
  return template.replace(/\{\{\s*(\w+)\s*\}\}/g, (match, key: string) => (key in vars ? String(vars[key]) : match));
}

function buildWords(raw: RawLocalApps) {
  return {
    ...raw,
    removed: (name: string) => formatVars(raw.removed, { name }),
    versions: {
      ...raw.versions,
      revision: (rev: number) => formatVars(raw.versions.revision, { rev }),
      pinnedToast: (rev: number) => formatVars(raw.versions.pinnedToast, { rev }),
    },
    connectors: {
      ...raw.connectors,
      label: (n: number) => formatVars(raw.connectors.label, { count: n }),
    },
    meta: {
      ...raw.meta,
      count: (n: number) => formatVars(raw.meta.count, { count: n }),
    },
  };
}

export type LocalAppsWords = ReturnType<typeof buildWords>;

/** Returns localized Mini-Apps copy from the canonical 14-locale `@dougbot/i18n` catalog. */
export function localAppsWords(lang?: string): LocalAppsWords {
  const code = appLocale([lang]) ?? "en";
  const tree = STRINGS[code] as { localApps?: RawLocalApps };
  const fallback = (en as unknown as { localApps: RawLocalApps }).localApps;
  return buildWords(tree.localApps ?? fallback);
}

export function useLocalAppsWords(): LocalAppsWords {
  const { i18n } = useTranslation();
  return localAppsWords(i18n.language);
}

export function useLocalAppError() {
  const { t, i18n } = useTranslation();
  return (error: unknown) => errorText(t, error, i18n.language);
}

/** Builds the live URL for a hosted app slug using the active `APPS_DOMAIN` (+ optional `APPS_HOST_PREFIX`) or `/a/<slug>` fallback. */
export function appLiveUrl(slug: string, appsDomain?: string | null, appsHostPrefix?: string | null): string {
  const clean = slug.trim().toLowerCase();
  if (appsDomain?.trim()) {
    const prefix = (appsHostPrefix ?? "").trim().toLowerCase();
    const domain = appsDomain
      .trim()
      .replace(/^https?:\/\//i, "")
      .replace(/\/+$/, "");
    return `https://${prefix}${clean}.${domain}`;
  }
  const origin = typeof window !== "undefined" ? window.location.origin : "https://example.net";
  return `${origin}/a/${clean}`;
}
