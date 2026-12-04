import { sayablePrice, type WalletServiceView } from "@dougbot/client";
import { Button, Icon, SettingNote } from "@dougbot/ui";
import { type ReactNode, useState } from "react";
import { useTranslation } from "react-i18next";
import { CreditsLink } from "./wallet-links";
import "./wallet.css";

/*
 * A card with a key of one's own, where Doug Wallet answers for that service (docs/adr/doug-0135-doug-wallet.md §9):
 * its first line says the wallet pays it, with the price where there is one and the way to the wallet; the key becomes
 * the advanced way, behind a quiet "Usar minha própria chave" that opens it in place. With a key of one's own set, the
 * card says that key is what is used and nothing goes to the wallet.
 */

/** "A Doug Wallet paga isto aqui: 20 créditos por minuto." and the way to the wallet. */
export function WalletPaysLine({ service }: { service: WalletServiceView }) {
  const { t, i18n } = useTranslation();
  const price = sayablePrice(service.price)
    ? t(`wallet.price.${service.price.unit}`, { credits: service.price.credits.toLocaleString(i18n.language) })
    : null;
  return (
    <p className="wallet-pays ac-iconline">
      <Icon name="wallet" size={16} />
      <span>
        {price ? t("wallet.card.paysPrice", { price }) : t("wallet.card.pays")}{" "}
        <CreditsLink className="ac-link">{t("wallet.card.open")}</CreditsLink>
      </span>
    </p>
  );
}

/** "Usar minha própria chave": quiet, it opens the card's key steps in place. */
export function OwnKeyButton({ onClick }: { onClick: () => void }) {
  const { t } = useTranslation();
  return (
    <span className="wallet-ownkey">
      <Button size="sm" variant="ghost" aria-expanded={false} onClick={onClick}>
        {t("wallet.card.ownKey")}
      </Button>
    </span>
  );
}

/** The key of one's own as the advanced way: `OwnKeyButton` until pressed, then what was the card's key part. */
export function OwnKeyFold({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return open ? <>{children}</> : <OwnKeyButton onClick={() => setOpen(true)} />;
}

/** A key of one's own is set: it is what is used, and nothing is charged to the wallet. */
export function OwnKeyNote() {
  const { t } = useTranslation();
  return <SettingNote icon="key">{t("wallet.card.ownKeyUsed")}</SettingNote>;
}
