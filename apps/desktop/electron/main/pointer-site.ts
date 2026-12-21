import { localFavorite, requestedMacDestination } from "@dougbot/adapters/requested-site";
import { api } from "./api";

let reviewing = false;

/** The workspace controls the transcript. Only a native decision may send a destination to the OS. */
export async function reviewSite(text: string, pt: boolean, active: () => boolean) {
  const destination = requestedMacDestination(text);
  if (!destination || reviewing || !active()) return false;
  const app = destination.startsWith("/");
  reviewing = true;
  try {
    const { response } = await api().dialog.showMessageBox({
      type: "question",
      message: app
        ? pt
          ? "Abrir este aplicativo neste Mac?"
          : "Open this application on this Mac?"
        : pt
          ? "Abrir no navegador padrão deste Mac?"
          : "Open in this Mac’s default browser?",
      detail: destination,
      buttons: pt ? ["Cancelar", "Abrir"] : ["Cancel", "Open"],
      defaultId: 0,
      cancelId: 0,
    });
    if (response !== 1 || !active()) return false;
    if (app) return (await api().shell.openPath(destination)) === "";
    await api().shell.openExternal(destination);
    return true;
  } finally {
    reviewing = false;
  }
}

export function openDownloads(text: string) {
  return /^(?:(?:doug[, ]+)?(?:abra|abre|abrir) (?:a )?(?:pasta (?:de )?)?downloads|(?:doug[, ]+)?open (?:the |my )?downloads(?: folder)?)[.!]?$/iu.test(
    text.trim(),
  );
}

/** Called only for a complete utterance from the local Mac speech process. */
export async function openLocalDestination(text: string, pt: boolean, active: () => boolean) {
  const destination = requestedMacDestination(text);
  if (!active() || reviewing) return false;
  if (openDownloads(text)) return (await api().shell.openPath(api().app.getPath("downloads"))) === "";
  if (!destination) return false;
  if (destination.startsWith("/")) return (await api().shell.openPath(destination)) === "";
  if (!localFavorite(destination)) return reviewSite(text, pt, active);
  await api().shell.openExternal(destination);
  return true;
}

// A near match from speech can suggest only a built-in site. Never execute it
// without the same native confirmation required for an untrusted transcript.
export function suggestedLocalSite(words: string) {
  const match =
    /^(?:(?:dad|dog|dá)[, ]+)?(?:abre|abra|abrir|abriu|abreu|abrau)[, ]+(?:(?:pra|para) mim )?(?:no |um |o )?(you ?tube|google)[.!]?$/iu.exec(
      words.trim(),
    );
  if (!match) return;
  return `Abra ${match[1]}`;
}
