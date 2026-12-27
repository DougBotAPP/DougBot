import { createRequire } from "node:module";

let tldtsParse: typeof import("tldts").parse | null = null;

/** Lazily loads `tldts` on the first non-preset host so server boot avoids parsing the Public Suffix List trie. */
function parseHost(host: string) {
  if (!tldtsParse) {
    const req = createRequire(import.meta.url);
    tldtsParse = (req("tldts") as typeof import("tldts")).parse;
  }
  return tldtsParse(host);
}

// Not a valid app name. Carries the unpinned Mac session over the relay only.
export const MAC_DESKTOP = "@mac-desktop";

const sites = new Map([
  ["google", "google.com"],
  ["youtube", "youtube.com"],
  ["you tube", "youtube.com"],
  ["gmail", "mail.google.com"],
  ["github", "github.com"],
  ["instagram", "instagram.com"],
  ["facebook", "facebook.com"],
  ["linkedin", "linkedin.com"],
  ["wikipedia", "wikipedia.org"],
  ["wikipédia", "wikipedia.org"],
  ["chatgpt", "chatgpt.com"],
  ["dougbot", "dougbot.app"],
]);

/** One explicit request. Never infer a host from an arbitrary app name or a fragment of a longer task. */
function commandOf(text: string): string | undefined {
  if (text.length > 512 || /[\r\n]/u.test(text)) return;
  return text
    .trim()
    .replace(/[.!?]+$/u, "")
    .replace(/^(?:hey |ei )?(?:doug|dougbot)[, ]+/iu, "")
    .replace(/^(?:por favor|please)[, ]+/iu, "");
}

export function requestedSite(text: string): string | undefined {
  const command = commandOf(text)?.replace(
    /(?:,? +)(?:por favor|please|pra mim|para mim|no navegador|no meu mac|na minha tela|aqui|in my browser|on my mac)$/iu,
    "",
  );
  if (!command) return;
  const target =
    /^(?:(?:pode |você pode )?(?:abr[ae]|abrir|acesse|acessa|entre (?:em|no|na)|entra (?:em|no|na)) +(?:(?:pra mim|para mim|aí|aqui) +)?(?:o |a )?(?:site (?:d[aoe] )?)?|(?:(?:can|could) you )?(?:open|visit|go to) +(?:the )?(?:website )?)(.+)$/iu.exec(
      command,
    )?.[1];
  if (!target) return;
  const known = sites.get(target.toLowerCase());
  if (known) return `https://${known}/`;
  const address = target.replace(/ +(?:ponto|dot) +/giu, ".");
  const match = /^(?:https:\/\/)?([a-z0-9.-]+)(\/[a-z0-9._~/-]*)?$/i.exec(address);
  if (!match?.[1]) return;
  const host = match[1].toLowerCase();
  if (
    !host.includes(".") ||
    host.split(".").some((label) => !label || label.startsWith("xn--") || label.startsWith("-") || label.endsWith("-"))
  )
    return;
  const { domain, isIcann } = parseHost(host);
  if (!domain || !isIcann) return;
  return new URL(`https://${host}${match[2] ?? "/"}`).href;
}

// Only these installed bundles can reach the native launcher. No path or argument comes from the transcript.
const macApps = new Map<string, string>([
  ["mail", "/System/Applications/Mail.app"],
  ["calendar", "/System/Applications/Calendar.app"],
  ["calendario", "/System/Applications/Calendar.app"],
  ["notes", "/System/Applications/Notes.app"],
  ["notas", "/System/Applications/Notes.app"],
  ["maps", "/System/Applications/Maps.app"],
  ["mapas", "/System/Applications/Maps.app"],
  ["music", "/System/Applications/Music.app"],
  ["musica", "/System/Applications/Music.app"],
  ["apple music", "/System/Applications/Music.app"],
  ["finder", "/System/Library/CoreServices/Finder.app"],
  ["safari", "/Applications/Safari.app"],
  ["chrome", "/Applications/Google Chrome.app"],
  ["google chrome", "/Applications/Google Chrome.app"],
  ["textedit", "/System/Applications/TextEdit.app"],
  ["text edit", "/System/Applications/TextEdit.app"],
  ["editor de texto", "/System/Applications/TextEdit.app"],
  ["calculator", "/System/Applications/Calculator.app"],
  ["calculadora", "/System/Applications/Calculator.app"],
  ["reminders", "/System/Applications/Reminders.app"],
  ["lembretes", "/System/Applications/Reminders.app"],
  ["messages", "/System/Applications/Messages.app"],
  ["mensagens", "/System/Applications/Messages.app"],
  ["photos", "/System/Applications/Photos.app"],
  ["fotos", "/System/Applications/Photos.app"],
]);

export function requestedMacApp(text: string): string | undefined {
  const command = commandOf(text)
    ?.replace(/,? +(?:por favor|please|pra mim|para mim)$/iu, "")
    .replace(/,? +(?:no (?:meu )?mac|on (?:my )?mac)$/iu, "");
  if (!command) return;
  const name =
    /^(?:(?:(?:você |voce )?pode )?(?:abr[ae]|abrir) +(?:(?:o|a|os|as) )?(?:(?:app|aplicativo) )?|(?:(?:can|could) you )?(?:open|launch) +(?:the )?(?:app )?)(.+?)$/iu.exec(
      command,
    )?.[1];
  if (!name) return;
  return macApps.get(name.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "").replace(/ app$/u, ""));
}

export function requestedMacDestination(text: string): string | undefined {
  return requestedMacApp(text) ?? requestedSite(text);
}
