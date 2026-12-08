import { expect, test } from "bun:test";
import type { TFunction } from "i18next";
import type { AuditRow } from "../src/api/types";
import { toolActivity } from "../src/lib/activity";
import { auditSentence } from "../src/lib/audit";

/**
 * What the apps (web, desktop and phone) read from an agent running as a CLI session
 * (docs/adr/doug-0068-agent-as-cli-session.md, addendum 2026-11-26): its own tools have words when one reaches a step
 * list, and its audit rows read as changes to the agent, never as raw action names.
 */

const t = ((key: string, o?: Record<string, unknown>) =>
  o && Object.keys(o).length ? `${key}(${Object.values(o).join(",")})` : key) as unknown as TFunction;

test("a CLI session's own tools read as what they do; the discovery calls are tool finding (not listed)", () => {
  expect(toolActivity("send_message").kind).toBe("askingAgent");
  expect(toolActivity("await_event").kind).toBe("followingUp");
  expect(toolActivity("edit_instructions").kind).toBe("updatingMemory");
  for (const name of ["tool_search", "tool_describe", "tool_call"])
    expect(toolActivity(name).kind).toBe("findingTools");
});

test("its audit rows read as a change to the agent, with the agent's own verbs", () => {
  const row = (action: string): AuditRow => ({
    id: "a1",
    at: "2026-11-26T12:00:00Z",
    actor: { type: "agent", id: "ag", name: "Ada" },
    action,
    target: { type: "agent", id: "ag" },
    details: {},
    runId: "r1",
    channelId: null,
    channel: null,
    onBehalfOf: { id: "u1", name: "Bia" },
    outcome: null,
    approval: null,
    secret: null,
    seq: null,
    hash: null,
    operationId: null,
    operation: null,
    cause: null,
    annotations: [],
  });
  const verb = (action: string) => auditSentence(t, row(action), "pt-BR").text;
  expect(verb("agent.instructions_changed")).toContain("audit.change.verb.changed");
  expect(verb("agent.cli_session_changed")).toContain("audit.change.verb.changed");
  expect(verb("agent.instructions_restored")).toContain("audit.change.verb.restored");
});
