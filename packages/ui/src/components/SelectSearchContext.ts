import { createContext } from "react";

/** The words of the search a long `Select` gets, read as it draws (the language may land after the app does). */
export interface SelectSearchWords {
  /** The search field's accessible name ("Buscar"). */
  search: string;
  searchPlaceholder: string;
  noResults: string;
}

/** Set once at the app's root: every `Select` past `SEARCH_FROM` options then opens with a search over them. */
export const SelectSearchContext = /* @__PURE__ */ createContext<(() => SelectSearchWords) | null>(null);
