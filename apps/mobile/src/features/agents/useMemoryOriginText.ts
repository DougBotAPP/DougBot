import type { Memory } from "@dougbot/client";
import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import { useMeId, useWhen } from "../shared/hooks";
import { dayWord, memoryOrigin } from "./logic";

const ORIGIN_DATE_CACHE_MAX = 16;
const originDateFormats = new Map<string, Intl.DateTimeFormat>();

function originDateFormat(locale: string): Intl.DateTimeFormat {
  let fmt = originDateFormats.get(locale);
  if (!fmt) {
    if (originDateFormats.size >= ORIGIN_DATE_CACHE_MAX) {
      const oldest = originDateFormats.keys().next().value;
      if (oldest !== undefined) originDateFormats.delete(oldest);
    }
    fmt = new Intl.DateTimeFormat(locale, { day: "numeric", month: "short" });
    originDateFormats.set(locale, fmt);
  }
  return fmt;
}

/** Where a memory came from, in the person's words ("Aprendeu numa conversa · 12 out"). */
export function useMemoryOriginText() {
  const { t } = useTranslation();
  const meId = useMeId();
  const when = useWhen();
  const locale = when.locale;
  return useCallback(
    (m: Memory) => {
      const date = (iso: string) => originDateFormat(locale).format(new Date(iso)).replace(".", "");
      const dayText = (iso: string) => {
        const d = dayWord(iso);
        return d.kind === "date"
          ? t("mobile.intentAgents.knows.when.date", { date: date(iso) })
          : t(`mobile.intentAgents.knows.when.${d.kind}`);
      };
      const o = memoryOrigin(m, meId);
      switch (o.kind) {
        case "saidDm":
          return t("mobile.intentAgents.knows.saidDm", { when: dayText(o.at) });
        case "saidChannel":
          return o.channel
            ? t("mobile.intentAgents.knows.saidChannel", { channel: o.channel, date: date(o.at) })
            : t("mobile.intentAgents.knows.saidSomewhere", { date: date(o.at) });
        case "wrote":
          return t("mobile.intentAgents.knows.wrote", { date: date(o.at) });
        case "learned":
          return t("mobile.intentAgents.knows.learned", { date: date(o.at) });
      }
    },
    [t, meId, locale],
  );
}
