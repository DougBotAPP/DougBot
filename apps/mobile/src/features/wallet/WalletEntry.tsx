import { useWallet } from "@dougbot/client";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/providers/org";
import { GroupedList, GroupedRow } from "@/ui";
import { router } from "@/ui/navigation";
import { useWalletOn } from "./hooks";
import { entryWords, WALLET_HREF } from "./logic";

/**
 * Uso, on top: Doug Wallet's balance and the month's credits, opening its screen (docs/adr/doug-0135-doug-wallet.md
 * §9). Every member sees it; nothing on a server with no wallet.
 */
export function WalletEntry() {
  const { t, i18n } = useTranslation();
  const { orgId } = useOrg();
  const on = useWalletOn();
  const view = useWallet(orgId, on).data;
  if (!on) return null;
  const words = entryWords(t, view, i18n.language);
  return (
    <GroupedList>
      <GroupedRow
        icon="wallet"
        label={t("wallet.title")}
        {...(words.sub ? { sub: words.sub, subLines: 2 } : {})}
        {...(words.value ? { value: words.value } : {})}
        chevron
        onPress={() => router.push(WALLET_HREF as never)}
      />
    </GroupedList>
  );
}
