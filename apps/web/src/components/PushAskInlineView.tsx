import { useWebPushKey } from "@dougbot/client";
import { agentGrammar } from "@dougbot/client/lib/grammar";
import { Button, Icon } from "@dougbot/ui";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { Trans, useTranslation } from "react-i18next";
import { useApi } from "@/api/context";
import { AgentAvatar } from "@/components/AgentAvatar";
import { useOrg } from "@/components/org-context";
import { useToast } from "@/lib/toast";
import { canOfferWebPush, enableWebPush, readPushEnvironment } from "@/lib/web-push";

export interface PushAskInlineProps {
  agent: { id: string; name: string } | undefined;
  onClose: () => void;
}

export function PushAskInlineView({ agent, onClose }: PushAskInlineProps) {
  const { t, i18n } = useTranslation();
  const { org } = useOrg();
  const api = useApi();
  const toast = useToast();
  const publicKey = useWebPushKey(canOfferWebPush(readPushEnvironment())).data;
  const [asking, setAsking] = useState(false);
  const name = agent?.name ?? t("webPushAsk.someone");
  const turnOn = () => {
    if (asking || !publicKey) return;
    setAsking(true);
    // Straight from the click: the browser shows its prompt only during the person's gesture.
    enableWebPush(api, publicKey, i18n.language)
      .then((state) => {
        if (state === "subscribed") toast.show(t("webPushAsk.done"));
        // Chrome's quieter prompts may keep it as a crossed-out bell by the address, with no answer.
        else if (state === "default") toast.show(t("shell.browserNoticesUnanswered"));
      })
      // Its way out right there: the toast's button asks again, from that click.
      .catch(() => toast.show(t("webPushAsk.failed"), "error", { label: t("common.retry"), run: turnOn }))
      .finally(() => {
        setAsking(false);
        onClose();
      });
  };
  return (
    <section className="push-ask" aria-label={t("webPushAsk.inline.title", agentGrammar(name))}>
      <p className="push-ask__title ac-iconline">
        <Icon name="bell" size={16} />
        <b>{t("webPushAsk.inline.title", agentGrammar(name))}</b>
      </p>
      <div className="web-push-ask__example ac-mediarow ac-mediarow--row" aria-hidden="true">
        <span className="ac-mediarow__face">
          <AgentAvatar agentId={agent?.id} name={name} size="sm" />
        </span>
        <span className="ac-mediarow__head">
          <b>{t("webPushAsk.finished.title", { name })}</b>
        </span>
        <span className="ac-mediarow__end ac-mediarow__meta">{t("webPushAsk.now")}</span>
        <span className="ac-mediarow__body web-push-ask__body">{t("webPushAsk.finished.body")}</span>
      </div>
      <p className="push-ask__why">
        <Trans
          t={t}
          i18nKey="webPushAsk.inline.why"
          components={{
            link: (
              <Link
                className="ac-link"
                to="/org/$orgId/settings/$section"
                params={{ orgId: org.id, section: "notifications" }}
                search={{}}
              />
            ),
          }}
        />
      </p>
      <div className="push-ask__acts">
        <Button size="sm" variant="primary" icon="bell" loading={asking} onClick={turnOn}>
          {t("webPushAsk.on")}
        </Button>
        <Button size="sm" variant="ghost" disabled={asking} onClick={onClose}>
          {t("webPushAsk.later")}
        </Button>
      </div>
    </section>
  );
}
