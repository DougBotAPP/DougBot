import {
  useAiAccounts,
  useAuthConfig,
  useCredentials,
  useFixedIp,
  useHouseAi,
  useJevKey,
  useServerTelemetry,
  useSettings,
  useWorkspaceUsesApi,
} from "@dougbot/client";
import { can } from "@dougbot/client/lib/permissions";
import { shownKeys } from "@dougbot/client/lib/providers";
import { Icon, SearchField } from "@dougbot/ui";
import { Link, useNavigate } from "@tanstack/react-router";
import { type KeyboardEvent, type ReactNode, useEffect, useId, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { usePersonalView } from "@/hooks/usePersonalView";
import type { SettingsFacts, SettingsPlace } from "@/pages/settings-index";
import { useOrg } from "../org-context";
import "./settings-finder.css";

type SettingsIndexModule = typeof import("@/pages/settings-index");
let settingsIndexCache: SettingsIndexModule | null = null;
let settingsIndexPromise: Promise<SettingsIndexModule> | null = null;

function loadSettingsIndex(): Promise<SettingsIndexModule> {
  if (settingsIndexCache) return Promise.resolve(settingsIndexCache);
  if (!settingsIndexPromise) {
    settingsIndexPromise = import("@/pages/settings-index").then((m) => {
      settingsIndexCache = m;
      return m;
    });
  }
  return settingsIndexPromise;
}

/**
 * "Buscar configuração", over the settings' list (`children`): what is typed swaps the list for the sections and the
 * settings it names, each with where it is, and picking one goes straight there (`useSettingLanding`). Only what this
 * person can open is searched (`settingsIndex`). The arrows walk the results from the field, Enter opens the marked
 * one and Escape clears.
 */
export function SettingsFinder({ children }: { children: ReactNode }) {
  const { t } = useTranslation();
  const { org, me } = useOrg();
  const server = useAuthConfig().data;
  const { others } = usePersonalView();
  const navigate = useNavigate();
  const id = useId();
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const [facts, setFacts] = useState<SettingsFacts>({});
  const [indexMod, setIndexMod] = useState<SettingsIndexModule | null>(() => settingsIndexCache);
  const searching = query.trim() !== "";
  useEffect(() => {
    if (!searching || indexMod) return;
    let alive = true;
    void loadSettingsIndex().then((m) => {
      if (alive) setIndexMod(m);
    });
    return () => {
      alive = false;
    };
  }, [searching, indexMod]);
  const index = useMemo(
    () =>
      searching && indexMod
        ? indexMod.settingsIndex({ t, org, server, others, hasPassword: me.user.hasPassword, facts })
        : [],
    [searching, indexMod, t, org, server, others, me.user.hasPassword, facts],
  );
  const found = useMemo(() => (indexMod ? indexMod.findSettings(index, query) : []), [indexMod, index, query]);
  const at = Math.min(active, found.length - 1);
  const current = found[at];
  const optionId = (place: SettingsPlace) => `${id}-${place.key}`;
  useEffect(() => {
    if (current) document.getElementById(`${id}-${current.key}`)?.scrollIntoView({ block: "nearest" });
  }, [id, current]);

  const ask = (next: string) => {
    setQuery(next);
    setActive(0);
  };
  const place = (p: SettingsPlace) => ({
    to: "/org/$orgId/settings/$section" as const,
    params: { orgId: org.id, section: p.section },
    search: { tab: p.tab, setting: p.setting },
  });
  const onKeyDown = (e: KeyboardEvent) => {
    // Enter and the arrows that write a word (Japanese, Chinese) belong to the keyboard's own list.
    if (e.nativeEvent.isComposing || found.length === 0) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      setActive((at + (e.key === "ArrowDown" ? 1 : found.length - 1)) % found.length);
    } else if (e.key === "Enter" && current) {
      e.preventDefault();
      ask("");
      void navigate(place(current));
    }
  };

  return (
    <>
      <SearchField
        className="settings-find__field"
        role="combobox"
        aria-label={t("settingsFinder.label")}
        placeholder={t("settingsFinder.label")}
        aria-expanded={found.length > 0}
        aria-controls={found.length > 0 ? `${id}-list` : undefined}
        aria-activedescendant={current ? optionId(current) : undefined}
        aria-autocomplete="list"
        value={query}
        onFocus={() => {
          if (!indexMod) void loadSettingsIndex().then(setIndexMod);
        }}
        onChange={(e) => ask(e.target.value)}
        onClear={() => ask("")}
        clearLabel={t("filters.clearSearch")}
        onKeyDown={onKeyDown}
      />
      <span className="ac-visually-hidden" role="status">
        {found.length > 0 && t("settingsFinder.count", { count: found.length })}
      </span>
      {searching && <Facts onFacts={setFacts} />}
      {found.length > 0 && (
        <div className="settings-find__list" id={`${id}-list`} role="listbox" aria-label={t("settingsFinder.results")}>
          {found.map((p) => (
            <Link
              key={p.key}
              id={optionId(p)}
              role="option"
              tabIndex={-1}
              aria-selected={p === current}
              className="settings-find__row ac-iconline"
              {...place(p)}
              onClick={(e) => {
                // A new tab leaves the search as it is here.
                if (!e.metaKey && !e.ctrlKey && !e.shiftKey) ask("");
              }}
            >
              <Icon name={p.icon} size={18} />
              <span className="settings-find__text ac-menu__label">
                <span className="settings-find__title">{p.title}</span>
                <span className="settings-find__path ac-menu__desc">{p.path}</span>
              </span>
            </Link>
          ))}
        </div>
      )}
      {searching && indexMod !== null && found.length === 0 && (
        <p className="settings-find__empty" role="status">
          {t("settingsFinder.empty", { query: query.trim() })}
        </p>
      )}
      {/* Hidden, not gone: the strip keeps where it was scrolled. */}
      <div className="settings-find__rest" hidden={searching}>
        {children}
      </div>
    </>
  );
}

/** What the cards of the section themselves ask before they show; asked here only while someone searches. */
function Facts({ onFacts }: { onFacts: (facts: SettingsFacts) => void }) {
  const { org } = useOrg();
  const holdsKeys = can(org, "manage_credentials");
  const credentials = useCredentials(org.id, holdsKeys).data;
  const accounts = useAiAccounts(org.id, holdsKeys).data?.accounts.length ?? 0;
  const telemetry = Boolean(useServerTelemetry().data);
  const keys = holdsKeys && (shownKeys(credentials ?? []).length > 0 || accounts === 0);
  const usesApi = useWorkspaceUsesApi(org.id);
  const houseAi = Boolean(useHouseAi(org.id).data?.available);
  const fixedIp = Boolean(useFixedIp(org.id).data?.available);
  const jev = Boolean(useJevKey().data);
  const projectManagement = useSettings(org.id).data?.projectManagement !== undefined;
  useEffect(() => {
    onFacts({ telemetry, keys, usesApi, houseAi, fixedIp, jev, projectManagement });
  }, [onFacts, telemetry, keys, usesApi, houseAi, fixedIp, jev, projectManagement]);
  return null;
}
