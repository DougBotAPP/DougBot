import { useChannels, useDms, useMembers } from "@dougbot/client";
import type { SearchDirectory } from "@dougbot/client/lib/search-filters";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { readValue, writeValue } from "@/lib/storage";
import { useDirectory, useOrgId } from "../shared/hooks";

/** Who and where a search's filters can name (ADR 0123): the workspace's people and agents, my channels and DMs. */
export function useSearchDirectory(): SearchDirectory {
  const orgId = useOrgId();
  const dir = useDirectory();
  const members = useMembers(orgId);
  const channels = useChannels(orgId);
  const dms = useDms(orgId);
  return useMemo<SearchDirectory>(
    () => ({
      actors: [
        ...(members.data ?? []).map((m) => ({ type: "person" as const, id: m.userId, name: m.name, handle: m.handle })),
        ...dir.agents.map((a) => ({ type: "agent" as const, id: a.id, name: a.name, handle: a.handle })),
      ],
      places: [
        ...(channels.data ?? [])
          .filter((c) => c.isMember)
          .map((c) => {
            const label = c.displayName?.trim();
            return { id: c.id, name: c.name, ...(label ? { label } : {}) };
          }),
        ...(dms.data ?? []).map((d) => ({ id: d.channelId, name: d.with.name, dm: true })),
      ],
    }),
    [members.data, dir.agents, channels.data, dms.data],
  );
}

/** This phone's recent searches kept under `key` in the stored value `name` (JSON by key), and their setter. */
export function useRecentSearches(name: string, key: string) {
  const [byKey, setByKey] = useState<Record<string, string[]>>({});
  const dirtyKeys = useRef(new Set<string>());
  useEffect(() => {
    let alive = true;
    dirtyKeys.current = new Set();
    void readValue(name).then((v) => {
      if (!alive) return;
      try {
        const parsed: unknown = JSON.parse(v ?? "{}");
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          const loaded = parsed as Record<string, string[]>;
          setByKey((prev) => {
            const next: Record<string, string[]> = { ...loaded };
            for (const dirty of dirtyKeys.current) {
              if (dirty in prev) next[dirty] = prev[dirty] ?? [];
            }
            return next;
          });
        }
      } catch {
        // Nothing kept.
      }
    });
    return () => {
      alive = false;
    };
  }, [name]);
  const save = useCallback(
    (list: string[]) => {
      dirtyKeys.current.add(key);
      setByKey((prev) => {
        const next = { ...prev, [key]: list };
        void writeValue(name, JSON.stringify(next));
        return next;
      });
    },
    [name, key],
  );
  return [byKey[key] ?? [], save] as const;
}
