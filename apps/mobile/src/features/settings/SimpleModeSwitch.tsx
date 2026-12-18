import { useSetChatPrefs } from "@dougbot/client";
import { simpleModeOf } from "@dougbot/client/lib/chat-look";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/providers/org";
import { GroupedList, GroupedRow, useToast } from "@/ui";
import { Gap } from "./parts";

/** Present on both ways into settings. The sheet already spaces its rows. */
export function SimpleModeSwitch({ sheet = false }: { sheet?: boolean }) {
  const { t } = useTranslation();
  const { org, orgId } = useOrg();
  const prefs = useSetChatPrefs(orgId);
  const toast = useToast();
  if (org?.chatPrefs === undefined) return null;
  const on = simpleModeOf(org.chatPrefs);
  return (
    <>
      {sheet ? null : <Gap />}
      <GroupedList>
        <GroupedRow
          label={t("places.settings.simpleMode")}
          labelLines={0}
          sub={t("places.settings.simpleModeHelp")}
          subLines={0}
          toggle={on}
          disabled={prefs.isPending}
          onPress={() =>
            prefs.mutate(
              { simpleMode: !on },
              { onError: () => toast({ title: t("simpleMode.toggle.failed"), icon: "x" }) },
            )
          }
        />
      </GroupedList>
    </>
  );
}
