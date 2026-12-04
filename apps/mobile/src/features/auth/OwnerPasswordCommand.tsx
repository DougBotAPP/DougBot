import { passwordLinkCommand } from "@dougbot/client/lib/text";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { copyText, MONO } from "@/features/shared/parts";
import { haptics, Text } from "@/ui";
import { Quiet } from "./AuthFlow";

/**
 * On a server that sends no email (ADR 0158), the one way in for its owner, who has no owner above them to ask: a
 * new-password link made on the server itself (the web's twin).
 */
export function OwnerPasswordCommand({ email }: { email: string }) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  const command = passwordLinkCommand(email);
  return (
    <>
      <Text variant="small" tone="muted" style={{ textAlign: "center" }}>
        {t("auth.forgotHere.server")}
      </Text>
      <Text variant="footnote" selectable style={{ fontFamily: MONO, textAlign: "center" }}>
        {command}
      </Text>
      <Quiet
        label={t(copied ? "common.copied" : "common.copy")}
        onPress={() =>
          void copyText(command).then((ok) => {
            if (!ok) return;
            haptics.success();
            setCopied(true);
          })
        }
      />
    </>
  );
}
