import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { conversationStart, introAtTop } from "../../src/features/chat/conversation-start";
import { agentHeaderLine, rightHandRole, shortRole } from "../../src/features/chat/header-line";
import {
  type ChatSession,
  freshSession,
  localOf,
  localSessions,
  withLocalStart,
} from "../../src/features/chat/sessions-logic";

const src = (path: string) => readFileSync(join(import.meta.dir, "../../src", path), "utf8");
const session = (id: string, startedAt: string, current = false): ChatSession => ({
  id,
  title: null,
  startedAt,
  lastAt: null,
  current,
});

describe("a session started with the pencil opens empty (the owner's TestFlight build 39)", () => {
  test("the server's sessions: only a session after an earlier one is fresh", () => {
    expect(freshSession([session("a", "2026-11-20T10:00:00Z", true)])).toBe(false);
    expect(freshSession([session("b", "2026-11-21T10:00:00Z", true), session("a", "2026-11-20T10:00:00Z")])).toBe(true);
    // Reopening the first session brings its greeting back.
    expect(freshSession([session("b", "2026-11-21T10:00:00Z"), session("a", "2026-11-20T10:00:00Z", true)])).toBe(
      false,
    );
    expect(freshSession([])).toBe(false);
  });

  test("without the server's route: the phone's own boundary is fresh, the whole conversation isn't", () => {
    const none = localOf(null, "o", "c");
    expect(freshSession(localSessions(none))).toBe(false);
    const started = withLocalStart(none, new Date("2026-11-21T10:00:00Z"));
    expect(freshSession(localSessions(started))).toBe(true);
    expect(freshSession(localSessions({ ...started, current: "local-all" }))).toBe(false);
  });

  test("a fresh session shows nothing at its start: no greeting, checklist, first day or channel hello", () => {
    const base = { isThread: false, dmAgent: true, rightHand: true, setupIntro: true, channelHello: true };
    expect(conversationStart({ ...base, fresh: true })).toBe("fresh");
    expect(conversationStart({ ...base, dmAgent: false, rightHand: false, fresh: true })).toBe("fresh");
    expect(introAtTop("fresh")).toBe(false);
    // The first session keeps them, as before.
    expect(conversationStart({ ...base, fresh: false })).toBe("rightHand");
    expect(conversationStart({ ...base, rightHand: false, fresh: false })).toBe("setup");
    expect(conversationStart({ ...base, rightHand: false, setupIntro: false, fresh: false })).toBe("firstDay");
    expect(introAtTop("rightHand")).toBe(true);
  });

  test("the conversation reads the rule in both places it draws its start, and the empty view is the faint logo alone", () => {
    const chat = src("features/chat/ChatScreen.tsx");
    expect(chat).toContain("const fresh = controls.sessions && (inTab || freshSession(session.view?.sessions ?? []));");
    expect(chat).toContain("const setupIntro = setupSteps && !fresh;");
    expect(chat).toContain('start === "fresh" ? (');
    expect(chat).toContain("dmAgent && introAtTop(start)");
    expect(chat).not.toMatch(/dmAgent && rightHand \? \(\s*<RightHandIntro/);
    const empty = src("features/chat/FreshSession.tsx");
    expect(empty).not.toMatch(/<Text|<Button|onAsk|RightHandIntro|SetupCard/);
  });
});

describe("no ready-made asks anywhere on the phone (the redesign's rule 1)", () => {
  test("the setup cards, the first day and a channel's hello offer no suggestion rows", () => {
    expect(src("features/right-hand/FirstRun.tsx")).not.toMatch(/SetupAsks|firstRun\.asks|firstRunAsks/);
    const card = src("features/agents/setup/SetupCard.tsx");
    expect(card).not.toMatch(/SetupAsks|tasksLead|tasksAllDone|setupTaskKeys/);
    expect(src("features/chat/FirstDay.tsx")).not.toMatch(/onAsk\(|intent\.start\./);
    expect(src("features/chat/ChannelHello.tsx")).not.toMatch(/onAsk\(|greetingSuggestions/);
  });
});

describe("the header's line under an agent's name (the mock's `.ctop`)", () => {
  test("while it works: what it does, short, else the plain word", () => {
    expect(agentHeaderLine("Montando o relatório", "CEO", "trabalhando…")).toBe("montando o relatório");
    expect(agentHeaderLine("Consultando a planilha de clientes da semana", "CEO", "trabalhando…")).toBe("trabalhando…");
  });

  test("otherwise only the role's first clause, never a presence word", () => {
    expect(agentHeaderLine(null, "CEO · braço direito", "trabalhando…")).toBe("CEO");
    expect(shortRole("Design, capas e posts")).toBe("Design");
    expect(shortRole("Faz as capas e posts do estúdio")).toBe("Faz as capas");
    expect(shortRole("Coordenadora de atendimento ao cliente")).toBe("Coordenadora");
    expect(shortRole("")).toBeUndefined();
    expect(src("features/chat/ChatScreen.tsx")).toContain(
      "subtitle={dmAgentId ? undefined : (dmLine ?? dmDoing ?? subtitle)}",
    );
    expect(src("features/chat/ChatScreen.tsx")).toContain("const dmLine = useDmStatusLine(");
    expect(src("features/chat/ChatScreen.tsx")).not.toContain("subtitleDot=");
  });

  test("the right hand has one role word: the one its workspace gave it, else the label's first clause", () => {
    expect(rightHandRole("Braço direito", "CEO · braço direito")).toBe("Braço direito");
    expect(rightHandRole("  ", "CEO · braço direito")).toBe("CEO");
    expect(rightHandRole(null, "CEO · braço direito")).toBe("CEO");
    // The header (and the "···" sheet, which reads the same line) and the profile ask the same helper.
    expect(src("features/chat/ChatScreen.tsx")).toContain(
      'rightHandRole(dir.agentById.get(dmAgentId)?.role, t("rightHand.label"))',
    );
    expect(src("features/agents/AgentProfileScreen.tsx")).toContain('rightHandRole(roleName, t("rightHand.label"))');
  });
});

describe("the session in the header (the lab's session tab)", () => {
  test("its title, or that it is new, and nothing while the conversation has one session only", async () => {
    const { headerSession } = await import("../../src/features/chat/sessions-logic");
    const one = { id: "first", title: null, summary: null, startedAt: "2026-11-20T10:00:00Z", current: true };
    expect(headerSession([one] as never)).toBeNull();
    const old = { ...one, current: false };
    const now = { id: "s2", title: null, summary: null, startedAt: "2026-11-26T10:00:00Z", current: true };
    expect(headerSession([old, now] as never)).toEqual({ title: null, fresh: true });
    expect(headerSession([old, { ...now, title: "Relatório de novembro" }] as never)).toEqual({
      title: "Relatório de novembro",
      fresh: true,
    });
    expect(src("features/chat/ChatScreen.tsx")).toContain("subtitle={sessionWords ?? groupLine}");
  });
});
