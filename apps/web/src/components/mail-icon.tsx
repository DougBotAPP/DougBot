import type { MailProviders } from "@dougbot/client";
import { MAIL_BRANDS, type MailChoice, mailChoiceName } from "@dougbot/client/lib/mail";
import { Icon } from "@dougbot/ui";
import { useTranslation } from "react-i18next";
import { ConnectorIcon } from "@/components/connector-icon";

export { mailChoiceName };

/** The catalog cards this server can connect (Gmail via native Google or Composio, Outlook via Composio, rest IMAP). */
export function mailChoices(providers: MailProviders | undefined): MailChoice[] {
  if (!providers) return [];
  return [
    ...(providers.google || providers.composio ? (["gmail"] as const) : []),
    ...(providers.composio ? (["outlook"] as const) : []),
    ...(providers.imap && providers.presets.some((p) => p.id === "icloud") ? (["icloud"] as const) : []),
    ...(providers.imap ? (["other"] as const) : []),
  ];
}

export function MailIcon({ choice, size = "md" }: { choice: MailChoice; size?: "md" | "lg" }) {
  const { t } = useTranslation();
  if (choice === "other") {
    return (
      <span
        className={`connector-icon${size === "lg" ? " connector-icon--lg" : ""} connector-icon--mono`}
        aria-hidden="true"
      >
        <Icon name="mail" />
      </span>
    );
  }
  return <ConnectorIcon def={MAIL_BRANDS[choice] ?? null} label={mailChoiceName(t, choice)} size={size} />;
}

/** How a mailbox connects, for the card's one tag. */
export const mailAuthKind = (choice: MailChoice) =>
  choice === "gmail" || choice === "outlook" ? "oneClick" : "appPassword";
