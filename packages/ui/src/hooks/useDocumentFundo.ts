import { useSyncExternalStore } from "react";
import { onThemeChange } from "../theme";

function readDocumentFundo(): "claro" | "escuro" {
  if (typeof document === "undefined") return "escuro";
  return document.documentElement.getAttribute("data-theme") === "light" ? "claro" : "escuro";
}

/** The ground the page stands on, for what is drawn for one or the other; it follows the theme. */
export function useDocumentFundo(): "claro" | "escuro" {
  return useSyncExternalStore(onThemeChange, readDocumentFundo, () => "escuro");
}
