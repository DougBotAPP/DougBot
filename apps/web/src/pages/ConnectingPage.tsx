import type { MachineAccountKind } from "@dougbot/client";
import { Avatar } from "@dougbot/ui";
import { Button } from "@dougbot/ui/boot";
import { useTranslation } from "react-i18next";
import { AuthShell } from "@/components/AuthLayout";

/** Closes the popup. A browser closes no tab a link or the person opened: that one goes to the app instead. */
function leave() {
  window.close();
  if (!window.opener) window.location.assign("/");
}

/**
 * The sign-in popup while the computer looks up the provider's page: the opener sends it there (`sendPopup`), or closes
 * it and says why in the dialog. Fechar is the way out if the opener never does.
 */
export function ConnectingPage({ kind }: { kind?: MachineAccountKind }) {
  const { t } = useTranslation();
  return (
    <AuthShell>
      <div className="auth__form">
        <header className="auth__ask">
          <Avatar kind="agent" name="DougBot" who={{ name: "DougBot" }} size="lg" state="writing" />
          <div className="auth__bubble" aria-live="polite">
            <h1 className="auth__title">
              {kind ? t("connectAi.popup.title", { name: t(`aiAccounts.connect.${kind}`) }) : t("connectAi.popup.any")}
            </h1>
            <p className="auth__lead">{t("connectAi.popup.text")}</p>
          </div>
        </header>
        <Button onClick={leave}>{t("common.close")}</Button>
      </div>
    </AuthShell>
  );
}
