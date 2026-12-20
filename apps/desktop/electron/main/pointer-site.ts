import { requestedMacDestination } from "@dougbot/adapters/requested-site";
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
