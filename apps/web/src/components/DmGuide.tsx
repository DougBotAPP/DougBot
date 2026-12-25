import { Button, Icon } from "@dougbot/ui";
import { Link } from "@tanstack/react-router";
import { type ReactNode, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useAncestorAttr } from "@/lib/dom-flag";
import { storage } from "@/lib/storage";
import { useOrg } from "./org-context";
import "./dm-guide.css";

function DmGuideFrame({ step, label, children }: { step: string; label: string; children: ReactNode }) {
  const ref = useRef<HTMLElement>(null);
  useAncestorAttr(ref, ".channel__col", "data-dm-guide", step);
  useAncestorAttr(ref, ".shell__main--chat", "data-dm-guide", step);
  useAncestorAttr(ref, ".shell", "data-dm-guide", step);
  return (
    <section ref={ref} className="dm-guide" aria-label={label} data-step={step}>
      {children}
    </section>
  );
}

const steps = [
  { key: "ask", icon: "message" },
  { key: "attach", icon: "plus" },
  { key: "reply", icon: "reply" },
  { key: "threads", icon: "thread" },
  { key: "find", icon: "search" },
] as const;

/** A first look at the actual controls, without taking focus from a draft or covering the chat. */
export function useDmGuide(enabled: boolean) {
  const { t } = useTranslation();
  const { org, me } = useOrg();
  const key = `dougbot.dmGuide.${me.user.id}.${org.id}`;
  const trigger = useRef<HTMLButtonElement>(null);
  const [index, setIndex] = useState(() => (storage.get(key) ? -1 : 0));
  const step = steps[index];
  const close = () => {
    storage.set(key, "1");
    setIndex(-1);
    trigger.current?.focus();
  };
  if (!enabled) return {};
  const last = index === steps.length - 1;
  return {
    button: (
      <Button
        ref={trigger}
        size="sm"
        variant="ghost"
        iconOnly
        icon="question"
        className="channel__icon dm-guide-toggle"
        aria-label={t("dmGuide.title")}
        title={t("dmGuide.title")}
        aria-expanded={!!step}
        onClick={() => (step ? close() : setIndex(0))}
      />
    ),
    steps: step && (
      <DmGuideFrame step={step.key} label={t("dmGuide.title")}>
        <div className="dm-guide__copy" aria-live="polite" aria-atomic="true">
          <strong className="ac-iconline">
            <Icon name={step.icon} size={16} />
            <span>{t(`dmGuide.${step.key}.title`)}</span>
            <span className="muted ac-num">
              {index + 1}/{steps.length}
            </span>
          </strong>
          <p>{t(`dmGuide.${step.key}.text`)}</p>
          {last && (
            <div className="dm-guide__links">
              {!org.hiddenTools?.includes("issues") && (
                <Link
                  className="ac-link ac-iconline"
                  to="/org/$orgId/issues"
                  params={{ orgId: org.id }}
                  onClick={close}
                >
                  <Icon name="issues" size={16} />
                  {t("shell.issues")}
                </Link>
              )}
              {!org.hiddenTools?.includes("drive") && (
                <Link className="ac-link ac-iconline" to="/org/$orgId/drive" params={{ orgId: org.id }} onClick={close}>
                  <Icon name="drive" size={16} />
                  {t("shell.drive")}
                </Link>
              )}
            </div>
          )}
        </div>
        <div className="ac-acts">
          {index > 0 && (
            <Button size="sm" variant="ghost" onClick={() => setIndex(index - 1)}>
              {t("common.back")}
            </Button>
          )}
          <Button size="sm" onClick={() => (last ? close() : setIndex(index + 1))}>
            {t(last ? "dmGuide.done" : "dmGuide.next")}
          </Button>
          {!last && (
            <Button
              size="sm"
              variant="ghost"
              iconOnly
              icon="close"
              aria-label={t("dmGuide.skip")}
              title={t("dmGuide.skip")}
              onClick={close}
            />
          )}
        </div>
      </DmGuideFrame>
    ),
  };
}
