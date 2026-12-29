import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const src = (file: string) => readFileSync(join(import.meta.dir, "../../src", file), "utf8").replace(/\s+/g, " ");

test("an agent my message named won't answer me: the phone hears why and says it over the composer, as the web", () => {
  const live = src("features/chat/live.ts");
  // My own topic's `agent.unavailable` for this conversation: the line, and that agent's "pensando…" goes.
  expect(live).toContain("isAgentUnavailable(event) && event.channelId === channelId");
  expect(live).toContain("...unavailableReplies(state, e.channelId, [e])");
  expect(live).toContain("expectReplies(state, action, action.at, state.notices)");
  expect(live).toContain("n.agentId !== e.agentId || n.threadId !== e.threadId");
  const chat = src("features/chat/ChatScreen.tsx");
  expect(chat).toContain("<UnavailableLines notices={notices} />");
  // Worded in the person's language from what the server sent, never its English (`text`).
  const lines = src("features/chat/ReachLines.tsx");
  expect(lines).toContain("unavailableNotice(t)");
  expect(lines).not.toContain("n.text");
  // Only roles that call no agent close a conversation: nobody has an agent to "let" answer someone
  // (docs/adr/doug-0201-agents-answer-the-whole-team.md).
  expect(lines).not.toMatch(/setAudience|useWidenAsk|LetMeTalkButton|reach\.allow/);
});
