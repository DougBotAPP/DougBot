import { cacheMessageMeta, type Message, useApi } from "@dougbot/client";
import { type BrowserOpenRequest, type OpenInBrowserCard, openInBrowserState } from "@dougbot/client/lib/action-cards";
import { errorText } from "@dougbot/client/lib/errors";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { View } from "react-native";
import { useOrg } from "@/providers/org";
import { EventPillAction, EventPillText, Text } from "@/ui";
import { AskDone, AskWaiting } from "../chat/asks";
import { useDirectory, useMeId } from "../shared/hooks";

/**
 * "Abrir no meu navegador" (`person_browser_open`, docs/adr/doug-0079-person-browser.md, addendum 2026-12-18), as on
 * the web. The site opens only in the person's Chrome with the DougBot extension, so the phone says to open the
 * conversation there and keeps "Agora não", which ends the agent's wait. Opened, declined or expired, one line.
 */
export function OpenInBrowser({ message, card }: { message: Message; card: OpenInBrowserCard }) {
  const { t } = useTranslation();
  const { orgId } = useOrg();
  const api = useApi();
  const qc = useQueryClient();
  const meId = useMeId();
  const dir = useDirectory();
  const [error, setError] = useState<string | null>(null);
  const state = openInBrowserState(card, meId);
  const host = card.request.host;
  const title = t("actionCard.open_in_browser.title", { host });
  const decline = useMutation({
    meta: { silent: true },
    mutationFn: () => {
      const opens = api.browserOpens;
      if (!opens) throw new Error("unavailable");
      return opens.decline(orgId, card.request.id);
    },
    onMutate: () => setError(null),
    onSuccess: (request: BrowserOpenRequest) =>
      cacheMessageMeta(qc, orgId, message.channelId, message.id, (meta) => {
        const was = (meta.actionCard ?? {}) as { params?: Record<string, unknown> };
        return { actionCard: { ...was, params: { ...(was.params ?? {}), request } } };
      }),
    onError: (err) => setError(errorText(t, err)),
  });

  if (state === "opened") {
    return (
      <View>
        <AskDone done words={`${t("actionCard.open_in_browser.opened")}: ${host}`} />
      </View>
    );
  }
  if (state === "declined" || state === "expired") {
    return (
      <View>
        <AskDone
          done={false}
          words={t(
            state === "declined" ? "actionCard.open_in_browser.declined" : "actionCard.open_in_browser.expired",
            { host },
          )}
        />
      </View>
    );
  }
  const mine = state === "open";
  const person = card.forUserId ? (dir.memberById.get(card.forUserId)?.name ?? null) : null;
  return (
    <AskWaiting
      forMe={mine}
      mark="globe"
      words={title}
      actions={
        mine && card.request.state === "waiting" ? (
          <EventPillAction
            label={t("actionCard.open_in_browser.decline")}
            onPress={() => decline.mutate()}
            loading={decline.isPending}
          />
        ) : null
      }
      below={
        <EventPillText>
          {card.why ? <Text variant="footnote">{card.why}</Text> : null}
          <Text variant="footnote" tone="muted">
            {mine
              ? t("actionCard.open_in_browser.inChrome")
              : person
                ? t("actionCard.open_in_browser.waitingFor", { name: person, host })
                : t("actionCard.open_in_browser.inChrome")}
          </Text>
          {error ? (
            <Text variant="footnote" tone="danger" accessibilityRole="alert">
              {error}
            </Text>
          ) : null}
        </EventPillText>
      }
    />
  );
}
