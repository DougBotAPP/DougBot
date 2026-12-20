const portuguese =
  /^apont[ae] (?:para o|no) botão ([\p{L}\p{N}][\p{L}\p{M}\p{N}]{0,31})(?:-se e clicar| se clicar| e (?:clicar|clique|clica))\.?$/iu;
const english = /^point (?:at|to) (?:the )?([\p{L}\p{N}][\p{L}\p{M}\p{N}]{0,31}) button and click\.?$/iu;
const reserved =
  /^(?:isso|isto|ele|ela|esse|este|aqui|ali|não|nao|nunca|nem|sem|se|pare|espera|clique|clicar|botão|no|not|never|stop|wait|click|this|that|it|button)$/iu;

export function commandHint() {
  let listening = false;
  let button: string | undefined;
  return (type: string, delta?: string) => {
    const previous = button;
    button = undefined;
    if (type === "session.speech.started") listening = true;
    if (type === "session.input_transcript.delta" && listening) {
      listening = false;
      if (typeof delta !== "string" || delta.length > 180 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(delta)) return;
      const text = delta.trim().normalize("NFC");
      const label = (portuguese.exec(text) ?? english.exec(text))?.[1];
      if (label && !reserved.test(label)) button = label;
    }
    if (type === "session.command.ambiguous") {
      listening = false;
      return { button: previous };
    }
  };
}
