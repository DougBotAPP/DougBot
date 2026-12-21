/** Per call. A pause alone never causes speech. Questions bypass this gate. */
export function pointerFeedback(pt: boolean, now = () => performance.now()) {
  let lastVoice = now();
  let lastFailure = -Infinity;
  let clicks = 0;
  let index = 0;
  const lines = pt
    ? ["Cliquei. Confere se ficou certo?", "Pronto, cliquei.", "Cliquei. Dá uma olhada."]
    : ["I clicked it. Does that look right?", "Done, I clicked it."];
  function quiet() {
    clicks = 0;
    lastVoice = now();
  }
  return {
    quiet,
    result(kind: string) {
      const at = now();
      if (kind === "failed") {
        quiet();
        if (at - lastFailure < 15000) return;
        lastFailure = at;
        return pt ? "Não consegui confirmar. Pode conferir?" : "I couldn't confirm it. Could you check?";
      }
      if (kind !== "click" || ++clicks < 4 || at - lastVoice < 45000) return;
      quiet();
      return lines[index++ % lines.length];
    },
  };
}
