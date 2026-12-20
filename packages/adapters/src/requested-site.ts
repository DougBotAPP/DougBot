import { parse } from "tldts";

// Not a valid app name. Carries the unpinned Mac session over the relay only.
export const MAC_DESKTOP = "@mac-desktop";

const sites = new Map([
  ["google", "google.com"],
  ["youtube", "youtube.com"],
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
export function requestedSite(text: string): string | undefined {
  if (text.length > 512 || /[\r\n]/u.test(text)) return;
  const command = text
    .trim()
    .replace(/[.!?]+$/u, "")
    .replace(/^(?:hey |ei )?(?:doug|dougbot)[, ]+/iu, "")
    .replace(/^(?:por favor|please)[, ]+/iu, "")
    .replace(/(?:,? +)(?:por favor|please|pra mim|para mim|no navegador|no meu mac|in my browser|on my mac)$/iu, "");
  const target =
    /^(?:(?:pode |você pode )?(?:abr[ae]|abrir|acesse|acessa|entre (?:em|no|na)|entra (?:em|no|na)) +(?:o |a )?(?:site (?:d[aoe] )?)?|(?:(?:can|could) you )?(?:open|visit|go to) +(?:the )?(?:website )?)(.+)$/iu.exec(
      command,
    )?.[1];
  if (!target) return;
  const address = sites.get(target.toLowerCase()) ?? target.replace(/ +(?:ponto|dot) +/giu, ".");
  const match = /^(?:https:\/\/)?([a-z0-9.-]+)(\/[a-z0-9._~/-]*)?$/i.exec(address);
  if (!match?.[1]) return;
  const host = match[1].toLowerCase();
  if (
    host.split(".").some((label) => !label || label.startsWith("xn--") || label.startsWith("-") || label.endsWith("-"))
  )
    return;
  const { domain, isIcann } = parse(host);
  if (!domain || !isIcann) return;
  return new URL(`https://${host}${match[2] ?? "/"}`).href;
}
