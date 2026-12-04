import { passwordLinkCommand } from "@dougbot/client/lib/text";
import { useTranslation } from "react-i18next";
import { CommandBlock } from "@/components/machine-bits";

/**
 * On a server that sends no email (ADR 0158), the one way in for its owner, who has no owner above them to ask: a
 * new-password link made on the server itself.
 */
export function OwnerPasswordCommand({ email }: { email: string }) {
  const { t } = useTranslation();
  return (
    <>
      <p className="auth__fine">{t("auth.forgotHere.server")}</p>
      <CommandBlock command={passwordLinkCommand(email)} labelled />
    </>
  );
}
