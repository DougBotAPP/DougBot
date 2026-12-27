/** The app's own starter names (`newAgent.roles.*.agent`) that are feminine without ending in "a". */
const FEMININE = /* @__PURE__ */ new Set(["iris"]);
const DIACRITICS = /[̀-ͯ]/g;

function isAscii(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) > 0x7f) return false;
  }
  return true;
}

/**
 * An agent's grammatical gender, for the languages whose sentences agree with it ("a Ada", "o Theo", she/he) and for
 * the voice it speaks in when nobody picked one: one agent is never "it" in one line and "her" in the next. Agents
 * don't store one, so we infer it from the name: names ending in "a" are feminine. A name someone types that is
 * feminine and ends otherwise ("Beatriz") reads as masculine. One rule for the apps and the server.
 */
export function isFeminineName(name: string) {
  const trimmed = name.trim();
  const plain = (isAscii(trimmed) ? trimmed : trimmed.normalize("NFD").replace(DIACRITICS, "")).toLowerCase();
  return plain.endsWith("a") || FEMININE.has(plain);
}
