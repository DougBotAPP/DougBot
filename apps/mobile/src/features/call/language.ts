/** The app's language as speech engines name it ("pt-BR"). */
export function speechLanguage(lang: string) {
  if (lang.startsWith("pt")) return "pt-BR";
  return lang || "pt-BR";
}
