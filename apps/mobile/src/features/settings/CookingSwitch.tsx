import { useTranslation } from "react-i18next";
import { GroupedHeader, GroupedList, GroupedRow } from "@/ui";
import { useCookingVisibility } from "../shell/useCookingVisibility";

export function CookingSwitch({ sheet = false }: { sheet?: boolean }) {
  const { t } = useTranslation();
  const { available, visible, setVisible } = useCookingVisibility();
  if (!available) return null;
  return (
    <>
      {sheet ? null : <GroupedHeader>{t("mobile.cook.navigation")}</GroupedHeader>}
      <GroupedList>
        <GroupedRow
          label={t("mobile.cook.show")}
          labelLines={0}
          sub={t("mobile.cook.showHelp")}
          subLines={0}
          toggle={visible}
          onPress={() => setVisible(!visible)}
        />
      </GroupedList>
    </>
  );
}
