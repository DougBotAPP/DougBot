import { useAuthConfig } from "@dougbot/client";
import { supportLineOf } from "@dougbot/client/lib/errors";
import { cx } from "@dougbot/ui";
import { useTranslation } from "react-i18next";

/** "Precisa de ajuda? Escreva para …", or to ask who runs the server, as `supportLineOf` says. */
export function SupportLine({ className }: { className?: string }) {
  const { t } = useTranslation();
  const line = supportLineOf(useAuthConfig().data);
  if (!line) return null;
  return (
    <span className={cx("support-line", className)}>
      {line === "ask" ? (
        t("support.ask")
      ) : (
        <>
          {t("support.writeBefore")}
          <a href={`mailto:${line.email}`}>{line.email}</a>
          {t("support.writeAfter")}
        </>
      )}
    </span>
  );
}
