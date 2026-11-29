import { el, followTheme, savedServer, setupForm, t } from "./setup";

/** The options page: the same "Conectar ao DougBot" form, to connect a server or change it. */
const root = document.getElementById("root") as HTMLElement;
document.documentElement.lang = chrome.i18n.getUILanguage();
followTheme();
void savedServer().then((current) => {
  root.replaceChildren(
    setupForm(current, (origin) => {
      root.replaceChildren(
        el("div", { className: "view" }, el("h1", {}, t("setupTitle")), el("p", { className: "lead" }, origin)),
      );
    }),
  );
});
