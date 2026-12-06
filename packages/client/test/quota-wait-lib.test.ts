import { describe, expect, test } from "bun:test";
import type { TFunction } from "i18next";
import type { AgentStatusLine, AgentWork, ManagedTask } from "../src/api/types";
import { workLine } from "../src/lib/agent-work";
import { agoraPhrase } from "../src/lib/agora";
import { agentStatusText } from "../src/lib/presence";
import { taskWaitWords, waitsFor, waitsOnPerson } from "../src/lib/task-manager";

const t = ((key: string, o?: Record<string, unknown>) => (o?.when ? `${key}(${o.when})` : key)) as unknown as TFunction;
const NOW = new Date("2026-12-04T22:25:00Z");
const quota = { until: "2026-12-05T07:23:00Z" };

// The panel beside the conversation agrees with the note under the message: a spent quota, with when it renews.
describe("a run parked on a spent AI quota", () => {
  const line: AgentStatusLine = {
    by: "wait",
    text: null,
    kind: "provider_down",
    subject: null,
    emoji: null,
    until: null,
  };

  test("its agent's line says the quota and when it renews, never that the provider is down", () => {
    expect(agentStatusText(t, line, "pt-BR", NOW)?.text).toBe("presence.agent.provider_down");
    expect(agentStatusText(t, { ...line, quota }, "pt-BR", NOW)?.text).toStartWith("receipts.status.quotaUntil(");
    expect(agentStatusText(t, { ...line, quota: {} }, "pt-BR", NOW)?.text).toBe("receipts.status.quota");
  });

  const work = { state: "outage", since: NOW.toISOString(), count: 1, routine: false } as unknown as AgentWork;
  const task = {
    status: "waiting_input",
    held: null,
    line: null,
    wait: null,
    background: false,
    work: { state: "outage", since: NOW.toISOString(), card: null },
  } as unknown as ManagedTask;
  const spent = { ...task, work: { ...task.work, quota } } as ManagedTask;

  test("its task waits on the AI, never on a person's answer", () => {
    expect(waitsFor(task)).toBe("provider");
    expect(waitsOnPerson(task)).toBe(false);
    expect(taskWaitWords(t, "pt-BR", task, NOW.getTime())?.state).toBe("presence.agent.provider_down");
    expect(taskWaitWords(t, "pt-BR", spent, NOW.getTime())?.state).toStartWith("receipts.status.quotaUntil(");
  });

  test("a list's short word is out of limit, not an AI that is down", () => {
    const names = { agentName: () => undefined };
    expect(workLine(t, "pt-BR", work, names, NOW.getTime())?.text).toBe("chat.consultPair.waitingProvider");
    expect(workLine(t, "pt-BR", { ...work, quota }, names, NOW.getTime())?.text).toBe(
      "presence.agent.out_of_planShort",
    );
    const item = {
      kind: "task",
      key: "r",
      agentId: "a",
      state: "outage",
      since: NOW.toISOString(),
      task: spent,
    } as const;
    expect(agoraPhrase(t, "pt-BR", item, undefined, NOW.getTime())).toBe("presence.agent.out_of_planShort");
  });
});
