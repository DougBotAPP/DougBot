import { useSetChatPrefs } from "@dougbot/client";
import { simpleModeOf } from "@dougbot/client/lib/chat-look";
import { Switch } from "@dougbot/ui";
import { useId } from "react";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/components/org-context";
import { useToast } from "@/lib/toast";

/** The same personal switch on the settings landing page and in the phone's account sheet. */
export function SimpleModeCard() {
  const { t } = useTranslation();
  const { org } = useOrg();
  const prefs = useSetChatPrefs(org.id);
  const toast = useToast();
  const id = useId();
  if (org.chatPrefs === undefined) return null;
  const title = t("places.settings.simpleMode");
  return (
    <div className="vd-menu vd-card">
      <label className="vd-menu__row" data-row="simple-mode" data-setting="simple-mode" htmlFor={id}>
        <span className="vd-menu__text">
          <span className="vd-menu__title">{title}</span>
          <small className="vd-menu__sub" id={`${id}-help`}>
            {t("places.settings.simpleModeHelp")}
          </small>
        </span>
        <Switch
          id={id}
          checked={simpleModeOf(org.chatPrefs)}
          disabled={prefs.isPending}
          onCheckedChange={(simpleMode) =>
            prefs.mutate({ simpleMode }, { onError: () => toast.show(t("simpleMode.toggle.failed"), "error") })
          }
          aria-label={title}
          aria-describedby={`${id}-help`}
        />
      </label>
    </div>
  );
}
