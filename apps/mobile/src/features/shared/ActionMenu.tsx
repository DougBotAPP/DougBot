import { useTranslation } from "react-i18next";
import { ActionSheetIOS, Platform } from "react-native";
import type { IconName } from "@/ui";
import { type ActionItem, ActionList } from "./parts";
import { useSheet } from "./SheetHost";

export interface MenuItem {
  key: string;
  icon: IconName;
  label: string;
  danger?: boolean;
  run: () => void;
}

/** iOS uses the system menu. Android hosts the action list outside recycled cells. */
export function useActionMenu() {
  const { t } = useTranslation();
  const sheet = useSheet();
  return (title: string, items: readonly MenuItem[]) => {
    if (items.length === 0) return;
    if (Platform.OS === "ios") {
      const danger = items.findIndex((i) => i.danger);
      ActionSheetIOS.showActionSheetWithOptions(
        {
          title,
          options: [...items.map((i) => i.label), t("mobile.common.cancel")],
          cancelButtonIndex: items.length,
          ...(danger >= 0 ? { destructiveButtonIndex: danger } : {}),
        },
        (i) => items[i]?.run(),
      );
      return;
    }
    const list: ActionItem[] = items.map((i) => ({
      key: i.key,
      icon: i.icon,
      label: i.label,
      ...(i.danger ? { danger: true } : {}),
      onPress: () => {
        sheet.close();
        i.run();
      },
    }));
    sheet.open(<ActionList items={list} />);
  };
}
