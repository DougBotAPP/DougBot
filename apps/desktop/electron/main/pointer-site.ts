import { requestedSite } from "@dougbot/adapters/requested-site";
import { api } from "./api";

let reviewing = false;

/** The workspace controls the transcript. Only a native decision may send a URL to the OS. */
export async function reviewSite(text: string, pt: boolean, active: () => boolean) {
  const url = requestedSite(text);
  if (!url || reviewing || !active()) return false;
  reviewing = true;
  try {
    const { response } = await api().dialog.showMessageBox({
      type: "question",
      message: pt ? "Abrir no navegador padrão deste Mac?" : "Open in this Mac’s default browser?",
      detail: url,
      buttons: pt ? ["Cancelar", "Abrir"] : ["Cancel", "Open"],
      defaultId: 0,
      cancelId: 0,
    });
    if (response !== 1 || !active()) return false;
    await api().shell.openExternal(url);
    return true;
  } finally {
    reviewing = false;
  }
}
