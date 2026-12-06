import "./lab-home.css";
import { useChannels, useDms } from "@dougbot/client/core-queries";
import { channelTitle } from "@dougbot/client/lib/channel-name";
import { capitalize, firstName } from "@dougbot/client/lib/format";
import { dayPart } from "@dougbot/client/lib/welcome";
import { Button, Icon } from "@dougbot/ui/boot";
import { Link } from "@tanstack/react-router";
import { useEffect, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/components/org-context";
import { onBootCoverRemoved } from "@/lib/boot-cover";

const MAX_QUICK_PLACES = 6;

/**
 * Lightweight first-paint Home view (`labShape`): renders greeting, customize action, and compact joined conversations
 * without pulling `LabHome` (98 chunks / 531 KB br / Radix Menu + EmojiPicker / `queries.ts`).
 */
export function LabHomeFastView({ onUpgrade }: { onUpgrade: () => void }) {
  const { t, i18n } = useTranslation();
  const { org, me } = useOrg();
  const channels = useChannels(org.id).data ?? [];
  const dms = useDms(org.id).data ?? [];

  useEffect(() => {
    const inTest = Boolean((globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT);
    if (inTest) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const kick = () => {
      if (typeof window.requestIdleCallback === "function") {
        window.requestIdleCallback(() => onUpgrade(), { timeout: 2000 });
      } else {
        onUpgrade();
      }
    };
    const off = onBootCoverRemoved(() => {
      timer = setTimeout(kick, 5500);
    });
    const fallback = setTimeout(kick, 12000);
    return () => {
      off();
      if (timer !== null) clearTimeout(timer);
      clearTimeout(fallback);
    };
  }, [onUpgrade]);

  const greeting = useMemo(() => {
    const first = firstName(me.user.name);
    return first ? t(`home.greeting.${dayPart(new Date().getHours())}`, { name: first }) : t("lab.home.title");
  }, [me.user.name, t]);

  const dateLabel = useMemo(
    () =>
      capitalize(
        new Intl.DateTimeFormat(i18n.language, { weekday: "long", day: "numeric", month: "short" }).format(new Date()),
        i18n.language,
      ),
    [i18n.language],
  );

  const quickPlaces = useMemo(() => {
    const joined = channels
      .filter((c) => c.isMember)
      .slice(0, 4)
      .map((c) => ({
        key: `c:${c.id}`,
        icon: "channel" as const,
        label: channelTitle(c),
        link: { to: "/org/$orgId/c/$channelId" as const, params: { orgId: org.id, channelId: c.id } },
      }));
    const direct = dms.slice(0, Math.max(0, MAX_QUICK_PLACES - joined.length)).map((d) => ({
      key: `dm:${d.channelId}`,
      icon: "message" as const,
      label: d.with.name,
      link:
        d.with.type === "agent"
          ? { to: "/org/$orgId/dm/agent/$agentId" as const, params: { orgId: org.id, agentId: d.with.id } }
          : { to: "/org/$orgId/dm/person/$userId" as const, params: { orgId: org.id, userId: d.with.id } },
    }));
    return [...joined, ...direct];
  }, [channels, dms, org.id]);

  return (
    <div className="lab-home">
      <div className="lab-home__wrap">
        <header className="lab-home__header">
          <div className="lab-home__greet">
            <h1 className="lab-home__title">{greeting}</h1>
            <p className="lab-home__subtitle">
              {dateLabel} · {t("lab.home.subtitle")}
            </p>
          </div>
          <div className="lab-home__actions">
            <Button size="sm" onClick={onUpgrade}>
              {t("home.customize.button")}
            </Button>
          </div>
        </header>

        {quickPlaces.length > 0 && (
          <div className="lab-mural__stack">
            <section className="lab-mural__tile" aria-label={t("places.conversations")}>
              <div className="lab-mural__head">
                <h2 className="lab-mural__title">{t("places.conversations")}</h2>
              </div>
              <ul className="lab-mural__list lab-mural__list--compact">
                {quickPlaces.map((item) => (
                  <li key={item.key}>
                    <Link className="lab-mural__row" to={item.link.to} params={item.link.params as never}>
                      <Icon name={item.icon} size={16} />
                      <span className="lab-mural__row-body">
                        <span className="lab-mural__row-title">{item.label}</span>
                      </span>
                    </Link>
                  </li>
                ))}
              </ul>
            </section>
          </div>
        )}
      </div>
    </div>
  );
}
