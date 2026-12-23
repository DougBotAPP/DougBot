import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  DEFAULT_PROACTIVITY,
  type Initiative,
  PROACTIVE_SOURCES,
  PROACTIVE_TOPICS,
} from "@dougbot/client/lib/proactivity";
import {
  canResume,
  currentInitiative,
  proactivityChoices,
  tomorrowMorning,
  validSnooze,
} from "@dougbot/client/lib/proactivity-view";
import { createInstance } from "i18next";
import { chatHref } from "../../src/features/links/logic";
import { ymdOf } from "../../src/features/portal/model";

test("the personal route opens from Você and the DM only mounts controls for a proactive agent message", () => {
  const file = (name: string) => readFileSync(join(import.meta.dir, "../../src/features", name), "utf8");
  expect(file("me/MeScreen.tsx")).toContain('open("/me/proactivity")');
  expect(file("chat/MessageRow.tsx")).toContain('isAgent && typeof meta?.proactiveId === "string"');
  expect(file("chat/InitiativeActions.tsx")).toContain("chatHref(channelId, null, item.messageId)");
});
test("a stale, unrelated or already closed message cannot act on a follow-up", () => {
  const item: Initiative = {
    id: "p",
    agentId: "a",
    agentName: "Doug",
    channelId: "c",
    messageId: "m",
    topic: "replies",
    status: "open",
    text: "Aguardando uma resposta",
    until: null,
    createdAt: new Date().toISOString(),
  };
  const message = { id: "m", author: { type: "agent" as const, id: "a" }, meta: { proactiveId: "p" }, channelId: "c" };
  expect(currentInitiative([item], message)).toBe(item);
  expect(chatHref(message.channelId, null, item.messageId)).toBe("/chat/c?m=m");
  expect(currentInitiative([], message)).toBeUndefined();
  expect(currentInitiative([item], { ...message, id: "old" })).toBeUndefined();
  expect(currentInitiative([item], { ...message, channelId: "other" })).toBeUndefined();
  expect(currentInitiative([item], { ...message, author: { type: "agent", id: "other" } })).toBeUndefined();
  expect(currentInitiative([item], { ...message, meta: { proactiveId: 123 } })).toBeUndefined();
  expect(canResume(item)).toBe(false);
  expect(canResume({ ...item, status: "paused" })).toBe(true);
  expect(canResume({ ...item, status: "snoozed" })).toBe(true);
});
test("the device calendar keeps tomorrow at 9 across a year boundary and the server's 365-day window", () => {
  const now = new Date(2026, 11, 31, 23, 59);
  const tomorrow = tomorrowMorning(now);
  expect(ymdOf(tomorrow)).toBe("2027-01-01");
  expect(tomorrow.getHours()).toBe(9);
  expect(validSnooze(now, +now)).toBe(false);
  expect(validSnooze(new Date(""), +now)).toBe(false);
  expect(validSnooze(tomorrow, +now)).toBe(true);
  expect(validSnooze(new Date(+now + 365 * 86_400_000), +now)).toBe(true);
  expect(validSnooze(new Date(+now + 365 * 86_400_000 + 1), +now)).toBe(false);
});
test("the phone pickers keep all other topic and source choices, including an empty list", async () => {
  const i18n = createInstance();
  await i18n.init({ lng: "en", resources: {} });
  const { topics, timing, sources } = proactivityChoices(i18n.t, { ...DEFAULT_PROACTIVITY, sources: ["tasks"] });
  expect(topics).toHaveLength(PROACTIVE_TOPICS.length);
  expect(sources).toHaveLength(PROACTIVE_SOURCES.length);
  expect(sources.find((s) => s.source === "tasks")?.patch).toEqual({ sources: [] });
  expect(sources.find((s) => s.source === "kanban")?.patch).toEqual({ sources: ["tasks", "kanban"] });
  expect(topics[0]?.patch("off")).toEqual({ topics: { ...DEFAULT_PROACTIVITY.topics, deadlines: "off" } });
  expect(timing[0]?.patch("0")).toEqual({ startHour: 0 });
  expect(timing[1]?.options.at(-1)?.value).toBe("23");
  expect(timing[2]?.options.map((o) => o.value)).toEqual(Array.from({ length: 20 }, (_, i) => String(i + 1)));
});
