import type { Message } from "@dougbot/client";
import { FactContext, type PickedFact, useFacts } from "@dougbot/client/lib/origins";
import { useFactDetail } from "@dougbot/client/lib/use-fact-detail";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Pressable, View } from "react-native";
import { openLink } from "@/lib/open-link";
import { Text } from "@/ui";
import { useOrgId } from "../shared/hooks";
import { FileRefText } from "./FileRefText";
import { MessageRefText } from "./MessageRefText";

export function FactSource({ message, children }: { message: Message; children: ReactNode }) {
  const { reader, chosen, close } = useFacts(message);
  if (!reader) return children;
  return (
    <>
      <FactContext.Provider value={reader}>{children}</FactContext.Provider>
      {chosen && <Detail message={message} fact={chosen} close={close} />}
    </>
  );
}

function Detail({ message, fact, close }: { message: Message; fact: PickedFact; close: () => void }) {
  const { t } = useTranslation();
  const { chat, file, url, detail, kind, quote, page } = useFactDetail(useOrgId(), message, fact);
  return (
    <View style={{ gap: 8, paddingVertical: 8 }} accessibilityLiveRegion="polite">
      <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
        <Text variant="footnote" style={{ flex: 1, fontWeight: "600" }}>
          {t(`origin.${kind}`)}
        </Text>
        <Pressable hitSlop={8} accessibilityRole="button" onPress={close}>
          <Text variant="caption">{t("common.close")}</Text>
        </Pressable>
      </View>
      {url ? (
        <Text accessibilityRole="link" onPress={() => openLink(url)}>
          {detail}
        </Text>
      ) : detail ? (
        <Text variant="footnote">{detail}</Text>
      ) : null}
      {chat && (
        <Text>
          <MessageRefText link={chat} />
        </Text>
      )}
      {file && (
        <Text>
          <FileRefText link={file} />
        </Text>
      )}
      {page ? <Text variant="caption">{t("origin.page", { page })}</Text> : null}
      {quote ? (
        <Text variant="footnote" tone="muted">
          {quote}
        </Text>
      ) : null}
    </View>
  );
}
