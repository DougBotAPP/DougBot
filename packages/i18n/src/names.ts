/** The app's own starter names (`newAgent.roles.*.agent`) that are feminine without ending in "a". */
const FEMININE = new Set(["iris"]);

/**
 * An agent's grammatical gender, for the languages whose sentences agree with it ("a Ada", "o Theo", she/he) and for
 * the voice it speaks in when nobody picked one: one agent is never "it" in one line and "her" in the next. Agents
 * don't store one, so we infer it from the name: names ending in "a" are feminine. A name someone types that is
 * feminine and ends otherwise ("Beatriz") reads as masculine. One rule for the apps and the server.
 */
export function isFeminineName(name: string) {
  const plain = name.trim().normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
  return plain.endsWith("a") || FEMININE.has(plain);
}
