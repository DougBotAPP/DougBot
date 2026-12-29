import { partOpen, setAllParts, togglePart } from "@dougbot/client/lib/lab-list";
import { useState } from "react";
import { STORAGE_KEYS, storage, storedStrings } from "@/lib/storage";

/**
 * The fixed sections, a channel category as `category:<id>` (ADR 0080), a group of agents as `group:<id>` (ADR 0083,
 * also a sector of the lab's list, issue #486) and the lab list's own parts as `lab:<name>`.
 */
export type SectionId = "channels" | "agents" | "people" | `category:${string}` | `group:${string}` | `lab:${string}`;

/**
 * Which sidebar categories are closed, remembered in this browser for each person in each workspace. One closed by
 * default (`byDefault` false) and opened by the person is kept as `+<id>`. The full sidebar and the lab's list share
 * it: a sector closed in one is closed in the other.
 */
export function useSidebarSections(userId: string, orgId: string) {
  const key = `${STORAGE_KEYS.sidebarSections}.${userId}.${orgId}`;
  const [saved, setSaved] = useState(() => ({ key, closed: new Set(storedStrings(key)) }));
  // The sidebar stays mounted when the workspace changes: that one's own state.
  if (saved.key !== key) setSaved({ key, closed: new Set(storedStrings(key)) });
  const change = (edit: (stored: string[]) => string[]) =>
    setSaved((prev) => {
      const closed = new Set(edit([...prev.closed]));
      storage.set(prev.key, JSON.stringify([...closed]));
      return { key: prev.key, closed };
    });
  return {
    isOpen: (id: SectionId, byDefault = true) => partOpen(saved.closed, id, byDefault),
    toggle: (id: SectionId, byDefault = true) => change((stored) => togglePart(stored, id, byDefault)),
    setAll: (ids: SectionId[], open: boolean) => change((stored) => setAllParts(stored, ids, open)),
  };
}
