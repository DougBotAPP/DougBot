import { describe, expect, test } from "bun:test";
import {
  chatHref,
  computerReadyHref,
  hrefForPush,
  hrefFromUrl,
  notificationHref,
  notificationWebPath,
  pushAsNotification,
  routineHref,
} from "../../src/features/links/logic";
import { notification } from "./fixtures";

describe("deep links", () => {
  test("a conversation, with or without its thread", () => {
    expect(chatHref("c1")).toBe("/chat/c1");
    expect(chatHref("c1", "t1")).toBe("/chat/c1?thread=t1");
    expect(chatHref("c1", null, "m1")).toBe("/chat/c1?m=m1");
    expect(chatHref("c1", "t1", "m1")).toBe("/chat/c1?thread=t1&m=m1");
    expect(chatHref("c1", "c1")).toBe("/chat/c1");
  });

  test("agenteschat:// links map to routes, and nothing else does", () => {
    expect(hrefFromUrl("agenteschat://chat/abc")).toBe("/chat/abc");
    expect(hrefFromUrl("agenteschat://chat/abc?thread=t-9")).toBe("/chat/abc?thread=t-9");
    expect(hrefFromUrl("dougbot://chat/abc?thread=t-9&m=m-1")).toBe("/chat/abc?thread=t-9&m=m-1");
    expect(hrefFromUrl("dougbot://chat/abc?m=m-1&session=first")).toBe("/chat/abc?m=m-1&session=first");
    expect(hrefFromUrl("dougbot://chat/abc?m=m-1&session=s-2")).toBe("/chat/abc?m=m-1&session=s-2");
    expect(hrefFromUrl("dougbot://chat/abc?thread=t-9&m=../bad&session=../bad")).toBe("/chat/abc?thread=t-9");
    expect(hrefFromUrl("agenteschat://approval/a1")).toBe("/approval/a1");
    expect(hrefFromUrl("agenteschat://mission/m1")).toBe("/mission/m1");
    expect(hrefFromUrl("agenteschat://activity")).toBe("/activity");
    expect(hrefFromUrl("agenteschat://threads")).toBe("/conversations/threads");
    expect(hrefFromUrl("/agent/x1")).toBe("/agent/x1");
    expect(hrefFromUrl("agenteschat://chat/../../etc")).toBeNull();
    expect(hrefFromUrl("agenteschat://chat")).toBeNull();
    expect(hrefFromUrl("agenteschat://settings/x")).toBeNull();
    expect(hrefFromUrl("agenteschat://chat/abc?thread=<script>")).toBe("/chat/abc");
    expect(hrefFromUrl("agenteschat://join-requests")).toBe("/join-requests");
    expect(hrefFromUrl("/join-requests/")).toBe("/join-requests");
    expect(hrefFromUrl("agenteschat://join")).toBeNull();
  });

  test("Rotinas and a routine", () => {
    expect(hrefFromUrl("agenteschat://routines")).toBe("/routines");
    expect(hrefFromUrl("agenteschat://routines/r-1")).toBe("/routines/r-1");
    expect(hrefFromUrl("/routines/r1/")).toBe("/routines/r1");
    expect(hrefFromUrl("agenteschat://routines/<script>")).toBeNull();
    expect(routineHref("r1")).toBe("/routines/r1");
    expect(routineHref(undefined)).toBe("/routines");
    expect(routineHref("../x")).toBe("/routines");
  });
});

describe("push payloads", () => {
  test("an approval always opens the request (never approved from the push)", () => {
    expect(hrefForPush({ kind: "approval", approvalId: "a1", channelId: "c1" })).toBe("/approval/a1");
  });
  test("a finished or stopped mission opens the mission", () => {
    expect(hrefForPush({ kind: "mission_stopped", missionId: "m1", channelId: "c1" })).toBe("/mission/m1");
  });
  test("messages open their conversation and thread", () => {
    expect(hrefForPush({ kind: "mention", channelId: "c1", threadId: "t1" })).toBe("/chat/c1?thread=t1");
    expect(hrefForPush({ kind: "dm", channelId: "d1" })).toBe("/chat/d1");
  });
  test("someone asking to join opens the requests (never answered from the push)", () => {
    expect(hrefForPush({ kind: "join_request", orgId: "o1", notificationId: "n1" })).toBe("/join-requests");
  });
  test("proposals waiting open their screen", () => {
    expect(hrefForPush({ kind: "proposal_waiting", orgId: "o1", notificationId: "n1" })).toBe("/proposals");
  });
  test("anything else opens Atividade", () => {
    expect(hrefForPush({ kind: "nope" })).toBe("/activity");
    expect(hrefForPush({ channelId: 5 })).toBe("/activity");
  });
  test("each kind opens where its row in Atividade opens, at the message itself", () => {
    const at = { orgId: "o1", notificationId: "n1" };
    expect(hrefForPush({ ...at, kind: "mention", channelId: "c1", messageId: "m1" })).toBe("/chat/c1?m=m1");
    expect(hrefForPush({ ...at, kind: "thread_reply", channelId: "c1", threadId: "t1", messageId: "m2" })).toBe(
      "/chat/c1?thread=t1&m=m2",
    );
    expect(hrefForPush({ ...at, kind: "dm", channelId: "d1", dmId: "d1", messageId: "m3" })).toBe("/chat/d1?m=m3");
    expect(hrefForPush({ ...at, kind: "agent_question", channelId: "c1", messageId: "q1" })).toBe("/chat/c1?m=q1");
    expect(hrefForPush({ ...at, kind: "issue_assigned", issueNumber: "131" })).toBe("/issues/131");
    expect(hrefForPush({ ...at, kind: "routine_failed", routineId: "r1", channelId: "c1" })).toBe("/routines/r1");
    expect(hrefForPush({ ...at, kind: "agent_unreached", agentId: "a1", channelId: "c1" })).toBe("/agent/a1");
    expect(hrefForPush({ ...at, kind: "computer_disk_full", machineId: "k1" })).toBe("/settings/devices/k1");
    expect(hrefForPush({ ...at, kind: "machine_connected", machineId: "k1" })).toBe("/settings/devices/k1");
    // A device's notices open the phone, else the computer, else Devices.
    expect(hrefForPush({ ...at, kind: "device.in_use", phoneId: "p1", machineId: "k1" })).toBe(
      "/settings/devices/phone/p1",
    );
    expect(hrefForPush({ ...at, kind: "device.waiting", machineId: "k1" })).toBe("/settings/devices/k1");
    expect(hrefForPush({ ...at, kind: "device.join_request", requestId: "r1" })).toBe("/settings/devices");
    expect(hrefForPush({ ...at, kind: "browser_handoff", handoffId: "h1", channelId: "c1" })).toBe(
      "/chat/c1?handoff=h1",
    );
    expect(hrefForPush({ ...at, kind: "mission_finished", missionId: "x1", channelId: "c1" })).toBe("/mission/x1");
  });
  test("a push's ids are read checked: anything else is dropped", () => {
    expect(pushAsNotification({ kind: "mention", channelId: "../x", messageId: "m1", issueNumber: "x" })).toEqual({
      kind: "mention",
      source: { messageId: "m1" },
      actors: [],
      latest: {},
    });
  });
});

describe("inbox items", () => {
  test("approvals, missions, threads, DMs", () => {
    expect(notificationHref(notification({ id: "n", kind: "approval", source: { approvalId: "a1" } }))).toBe(
      "/approval/a1",
    );
    expect(notificationHref(notification({ id: "n", kind: "mission_finished", source: { missionId: "m1" } }))).toBe(
      "/mission/m1",
    );
    // The right hand paused what it does without asking: its own settings. Who approves for whom: Perfil › Aprovações.
    expect(notificationHref(notification({ id: "n", kind: "right_hand_paused", source: {} }))).toBe(
      "/settings/right-hand",
    );
    expect(notificationHref(notification({ id: "n", kind: "approval_cover", source: {} }))).toBe("/me/approvals");
    expect(
      notificationHref(notification({ id: "n", kind: "thread_reply", source: { channelId: "c1", threadId: "t1" } })),
    ).toBe("/chat/c1?thread=t1");
    expect(notificationHref(notification({ id: "n", kind: "dm", source: { dmId: "d1" } }))).toBe("/chat/d1");
  });
  test("an admin asked to connect an app for an agent opens Conectores, never the conversation (doug-0039)", () => {
    const n = notification({
      id: "n",
      kind: "admin_ask",
      waiting: true,
      actors: [{ type: "agent", id: "a1" }],
      source: { channelId: "dm1", messageId: "m1", agentId: "a1" },
      latest: { reason: "connector", title: "Linear", text: "para abrir as issues" },
    });
    expect(notificationHref(n)).toBe("/connectors");
    // Its push carries the reason (a word): it opens there too. An older server's, without it, opens the conversation.
    expect(hrefForPush({ kind: "admin_ask", channelId: "dm1", messageId: "m1", reason: "connector" })).toBe(
      "/connectors",
    );
    expect(hrefForPush({ kind: "admin_ask", channelId: "dm1", messageId: "m1" })).toBe("/chat/dm1?m=m1");
    expect(pushAsNotification({ kind: "admin_ask", reason: "<b>x</b>" }).latest).toEqual({});
    // Roles are given in Membros, webhooks set up in Rotinas, and adding an agent opens the channel.
    expect(notificationHref(notification({ id: "n", kind: "admin_ask", latest: { reason: "create_agents" } }))).toBe(
      "/me/members",
    );
    expect(notificationHref(notification({ id: "n", kind: "admin_ask", latest: { reason: "webhook" } }))).toBe(
      "/routines",
    );
    expect(notificationHref({ ...n, latest: { reason: "channel_agent" } })).toBe("/chat/dm1?m=m1");
    // A change request is decided on its own card in Activity, never opening the asker's private DM.
    expect(
      notificationHref(
        notification({ id: "n", kind: "change_request", source: { channelId: "dm1", messageId: "m1" } }),
      ),
    ).toBeNull();
  });
  test("a request to join opens the requests, whoever asked", () => {
    const n = notification({ id: "n", kind: "join_request", actors: [], count: 3, source: { label: "Alves Studio" } });
    expect(notificationHref({ ...n, latest: { title: "Ana Souza" } })).toBe("/join-requests");
  });
  test("a task opens its screen", () => {
    expect(
      notificationHref(notification({ id: "n", kind: "issue_comment", source: { issueId: "i1", issueNumber: 7 } })),
    ).toBe("/issues/7");
    // A reply in its conversation (ADR 0145): the task, which opens its conversation at that message.
    const messageId = "0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";
    expect(
      notificationHref(
        notification({ id: "n", kind: "issue_comment", source: { issueId: "i1", issueNumber: 7, messageId } }),
      ),
    ).toBe(`/issues/7?m=${messageId}`);
    expect(
      notificationHref(notification({ id: "n", kind: "issue_comment", source: { issueId: "i1", channelId: "c1" } })),
    ).toBe("/issues");
    // Only external billing hold or an operator's company request has a web path without a native screen.
    const hold = notification({ id: "n", kind: "org_standing", latest: { billingHold: "past_due" } });
    expect(notificationHref(hold)).toBeNull();
    expect(notificationWebPath(hold, "o1")).toBe("/org/o1/settings/billing");
    const company = notification({ id: "n", kind: "company_request", source: { companyRequestId: "cr1" } });
    expect(notificationHref(company)).toBeNull();
    expect(notificationWebPath(company, "o1")).toBe("/org/o1/settings/companies");
  });

  test("people, connectors, computers and an agent's hold open their screens", () => {
    const joined = notification({ id: "n", kind: "invitation_accepted", source: { label: "Acme" } });
    expect(notificationHref(joined)).toBe("/me/members");
    expect(notificationHref(notification({ id: "n", kind: "approval_cover", source: {} }))).toBe("/me/approvals");
    expect(notificationHref(notification({ id: "n", kind: "skill_update", source: { skillId: "s1" } }))).toBe(
      "/settings/skills/s1",
    );
    expect(notificationHref(notification({ id: "n", kind: "skill_update", source: {} }))).toBe("/settings/skills");
    expect(notificationHref(notification({ id: "n", kind: "machine_connected", source: {} }))).toBe(
      "/settings/devices",
    );
    expect(notificationHref(notification({ id: "n", kind: "org_standing", source: { agentId: "a1" } }))).toBe(
      "/agent/a1",
    );
  });

  test("a message opens at the message itself", () => {
    const n = notification({ id: "n", kind: "mention", source: { channelId: "c1", messageId: "m1" } });
    expect(notificationHref(n)).toBe("/chat/c1?m=m1");
    expect(notificationHref({ ...n, kind: "reaction" })).toBe("/chat/c1?m=m1");
  });

  test("routines: what one found opens the agent's message; its trouble opens the routine (as on the web)", () => {
    const dev = [{ type: "agent" as const, id: "dev" }];
    const finished = notification({
      id: "n",
      kind: "routine_finished",
      actors: dev,
      source: { routineId: "r1", channelId: "c1", messageId: "m1" },
    });
    expect(notificationHref(finished)).toBe("/chat/c1?m=m1");
    expect(notificationHref({ ...finished, source: { ...finished.source, threadId: "t1" } })).toBe(
      "/chat/c1?thread=t1&m=m1",
    );
    // What it found without a message to open: the routine.
    expect(notificationHref({ ...finished, source: { routineId: "r1", channelId: "c1" } })).toBe("/routines/r1");
    for (const kind of ["routine_failed", "routine_paused", "routine_stalled"] as const) {
      const n = notification({ id: "n", kind, actors: dev, source: { routineId: "r1", channelId: "c1" } });
      expect(notificationHref(n)).toBe("/routines/r1");
      // Without the routine's id, Rotinas itself.
      expect(notificationHref({ ...n, source: { channelId: "c1" } })).toBe("/routines");
    }
  });

  test("a routine's alert opens its message, or its own words in a sheet, never the routine (doug-0165)", () => {
    const n = notification({ id: "n1", kind: "routine_alert", waiting: true, source: { routineId: "r1" } });
    expect(notificationHref(n)).toBe("/alert/n1");
    expect(notificationHref({ ...n, source: { routineId: "r1", channelId: "c1", messageId: "m1" } })).toBe(
      "/chat/c1?m=m1",
    );
    expect(hrefForPush({ orgId: "o", kind: "routine_alert", notificationId: "n1", routineId: "r1" })).toBe("/alert/n1");
    expect(
      hrefForPush({ orgId: "o", kind: "routine_alert", notificationId: "n1", channelId: "c1", messageId: "m1" }),
    ).toBe("/chat/c1?m=m1");
  });

  test("a routine that couldn't call an agent opens the agent's page (who talks to it), not the report", () => {
    const n = notification({
      id: "n",
      kind: "agent_unreached",
      actors: [{ type: "agent" as const, id: "a1" }],
      source: { routineId: "r1", agentId: "a1", userId: "u1", channelId: "c1", messageId: "m1" },
    });
    expect(notificationHref(n)).toBe("/agent/a1");
  });

  test("asking for one more browser profile opens the agent's page", () => {
    const n = notification({
      id: "n",
      kind: "browser_profile_request",
      actors: [{ type: "user" as const, id: "u1" }],
      source: { agentId: "a1", label: "Ada" },
    });
    expect(notificationHref(n)).toBe("/agent/a1");
  });

  test("a computer's disk almost full opens that computer, where the shared folder's size shows (ADR 0115)", () => {
    const n = notification({
      id: "n",
      kind: "computer_disk_full",
      actors: [],
      source: { machineId: "m1", label: "Build box" },
    });
    expect(notificationHref(n)).toBe("/settings/devices/m1");
    expect(notificationHref({ ...n, source: { label: "Build box" } })).toBe("/settings/devices");
    // A computer without Google Chrome (ADR 0133) opens it too.
    expect(notificationHref({ ...n, kind: "computer_no_chrome" })).toBe("/settings/devices/m1");
  });
});

describe("the workspace's computer is ready", () => {
  const noAi = { any: false, agents: [{ agentId: "a1", state: "no_ai" as const }] };
  const someAi = { any: true, agents: [{ agentId: "a1", state: "ready" as const }] };

  test("Connect an AI, saying it's ready, while no agent has an AI; else the computer's wait", () => {
    expect(computerReadyHref(noAi)).toBe("/connect-ai?ready=1");
    expect(computerReadyHref(someAi)).toBe("/computer-setup");
    // No agents yet, or the status not known: nothing to connect for, the computer.
    expect(computerReadyHref({ any: false, agents: [] })).toBe("/computer-setup");
    expect(computerReadyHref(undefined)).toBe("/computer-setup");
  });

  test("its push and its row in Atividade open the same place", () => {
    expect(hrefForPush({ kind: "computer_ready", orgId: "o1", notificationId: "n1" }, noAi)).toBe(
      "/connect-ai?ready=1",
    );
    expect(hrefForPush({ kind: "computer_ready", orgId: "o1" })).toBe("/computer-setup");
    const n = notification({ id: "n", kind: "computer_ready", actors: [], source: { machineId: "m1", label: "Acme" } });
    expect(notificationHref(n, noAi)).toBe("/connect-ai?ready=1");
    expect(notificationHref(n, someAi)).toBe("/computer-setup");
  });
});

describe("a push about a message of an earlier session (docs/adr/doug-0068, addendum 2026-11-27)", () => {
  const C = "0193cccc-0000-7000-8000-000000000001";
  const M = "0193cccc-0000-7000-8000-000000000002";
  const S = "0193cccc-0000-7000-8000-000000000003";
  test("opens the conversation with that session over it, at the message; the first session by name", () => {
    expect(hrefForPush({ kind: "message", channelId: C, messageId: M, sessionId: S })).toBe(
      `/chat/${C}?m=${M}&session=${S}`,
    );
    expect(hrefForPush({ kind: "message", channelId: C, messageId: M, sessionId: "first" })).toBe(
      `/chat/${C}?m=${M}&session=first`,
    );
    // The current session's message: the conversation as before.
    expect(hrefForPush({ kind: "message", channelId: C, messageId: M })).toBe(`/chat/${C}?m=${M}`);
    expect(hrefForPush({ kind: "message", channelId: C, messageId: M, sessionId: "../x" })).toBe(`/chat/${C}?m=${M}`);
  });

  test("a WhatsApp message's notice opens its conversation", () => {
    const n = notification({ kind: "whatsapp_message", source: { accountId: "w1", chatId: "k1" } });
    expect(notificationHref(n)).toBe("/whatsapp/chat?account=w1&chat=k1");
  });
});
