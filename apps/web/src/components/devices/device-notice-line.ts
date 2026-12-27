import type { AppNotification } from "@dougbot/client";
import { deviceNoticeOf, joinFacts } from "@dougbot/client/lib/devices";
import type { TFunction } from "i18next";

/** A device notice's second line: a joining computer's facts, or what the agent is doing. */
export function deviceNoticeLine(t: TFunction, n: AppNotification): string | null {
  const d = deviceNoticeOf(n);
  if (!d) return null;
  // The server writes a joining computer's facts as one line (`latest.text`: "Linux · 203.0.113.7 · Frankfurt").
  if (d.join?.os)
    return joinFacts(t, { hostname: d.join.name, os: d.join.os, arch: "", ip: d.join.ip, location: d.join.location });
  if (d.kind === "device.internet_shared") return t("devices.notice.internetSharedLine");
  return d.text;
}
