import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ToolItem, ToolLine } from "@dougbot/client/lib/work";
import { bubbleGlass } from "../../src/features/chat/bubble-glass";
import { liveVoiceReady } from "../../src/features/chat/live-voice";
import {
  ALL_ID,
  afterSession,
  earlierSessions,
  localOf,
  localSessions,
  sessionStart,
  withLocal,
  withLocalStart,
} from "../../src/features/chat/sessions-logic";
import { planTimeline, stepsTimeline } from "../../src/features/chat/steps-timeline";

const src = (path: string) => readFileSync(join(import.meta.dir, "../../src", path), "utf8");

describe("Nova sessão (the redesign's pencil)", () => {
  const now = new Date("2026-11-21T10:00:00.000Z");

  test("a conversation with no boundary shows everything, and its list holds only the whole conversation", () => {
    const local = localOf(null, "o", "c");
    expect(local).toEqual({ starts: [], current: null });
    const list = localSessions(local);
    expect(list.map((s) => s.id)).toEqual([ALL_ID]);
    expect(sessionStart(list)).toBeNull();
    expect(earlierSessions(list)).toEqual([]);
  });

  test("the pencil starts a session now: the screen starts there, the whole conversation is an earlier one", () => {
    const started = withLocalStart(localOf(null, "o", "c"), now);
    const list = localSessions(started);
    expect(sessionStart(list)).toBe(now.toISOString());
    expect(earlierSessions(list).map((s) => s.id)).toEqual([ALL_ID]);
  });

  test("each conversation keeps its own boundaries in the one stored value", () => {
    const raw = withLocal(null, "o", "a", withLocalStart({ starts: [], current: null }, now));
    const both = withLocal(raw, "o", "b", { starts: [], current: null });
    expect(localOf(both, "o", "a").starts).toHaveLength(1);
    expect(localOf(both, "o", "b").starts).toHaveLength(0);
    expect(localOf("not json", "o", "a")).toEqual({ starts: [], current: null });
  });

  test("reopening an earlier session moves the screen's start back, newest earlier first", () => {
    const first = withLocalStart({ starts: [], current: null }, now);
    const second = withLocalStart(first, new Date(now.getTime() + 60_000));
    const back = { ...second, current: first.current };
    const list = localSessions(back);
    expect(sessionStart(list)).toBe(now.toISOString());
    expect(earlierSessions(list).map((s) => s.id)).toEqual([second.current, ALL_ID]);
    expect(sessionStart(localSessions({ ...second, current: ALL_ID }))).toBeNull();
  });

  test("the screen keeps the session's messages and mine still being sent", () => {
    const messages = [
      { id: "old", createdAt: "2026-11-21T09:00:00.000Z" },
      { id: "new", createdAt: "2026-11-21T10:05:00.000Z" },
      { id: "sending", createdAt: "2026-11-21T09:59:00.000Z", local: "pending" },
    ];
    expect(afterSession(messages, now.toISOString()).map((m) => m.id)).toEqual(["new", "sending"]);
    expect(afterSession(messages, null)).toBe(messages);
  });
});

describe("the steps sheet's timeline", () => {
  const line = (key: string, state: ToolLine["state"], count = 1) => ({ key, state, count }) as unknown as ToolLine;
  test("only the calls, in order: done, then the one running now", () => {
    const items: ToolItem[] = [
      { kind: "say", key: "s", text: "Vou ler os posts" },
      { kind: "call", key: "a", line: line("a", "done", 3) },
      { kind: "steer", key: "m", messageId: "m1", now: false },
      { kind: "call", key: "b", line: line("b", "run") },
    ];
    const steps = stepsTimeline(
      items,
      (l) => `step ${l.key}`,
      (l) => (l.count > 1 ? `${l.count}x` : null),
    );
    expect(steps).toEqual([
      { key: "a", label: "step a", hint: "3x", state: "done" },
      { key: "b", label: "step b", hint: null, state: "now" },
    ]);
  });
});

describe("the conversation's glass", () => {
  test("mine is neutral glass in dark and pale green glass in light; a bubble's rim is a border", () => {
    expect(bubbleGlass("dark", true).look.fill).toEqual(bubbleGlass("dark", false).look.fill);
    expect(bubbleGlass("light", true).look.fill[0]).toContain("214, 255");
    for (const scheme of ["dark", "light"] as const)
      for (const mine of [true, false]) {
        const g = bubbleGlass(scheme, mine);
        expect(g.base).toMatch(/^#[0-9A-F]{6}$/i);
        expect(Object.values(g.look.rim).join(" ")).not.toMatch(/px|inset/);
      }
  });

  test("live voice stops only where the server said it is off", () => {
    expect(liveVoiceReady({ state: "ok" })).toBe(true);
    expect(liveVoiceReady(undefined)).toBe(true);
    expect(liveVoiceReady({ state: "off" })).toBe(false);
  });

  test("no bar, pill or bubble of the conversation draws a box shadow or a blur of its own", () => {
    for (const file of [
      "features/chat/ChatTopPill.tsx",
      "features/chat/BubbleSheen.tsx",
      "features/chat/StepsSheet.tsx",
    ]) {
      const text = src(file);
      expect(text).not.toMatch(/boxShadow/);
      expect(text).not.toMatch(/BlurView/);
    }
  });
});

describe("the steps sheet with a long work's plan (the passos mockup)", () => {
  test("done with its check, the step it is on, what comes next, each with what it found", () => {
    expect(
      planTimeline([
        { text: "Li os posts da semana", state: "done", detail: "18 posts em 3 contas" },
        { text: "Montando a planilha", state: "doing", detail: "Planilhas Google" },
        { text: "Te mostrar antes de enviar", state: "todo", detail: null },
      ]),
    ).toEqual([
      { key: "plan-0", label: "Li os posts da semana", hint: "18 posts em 3 contas", state: "done" },
      { key: "plan-1", label: "Montando a planilha", hint: "Planilhas Google", state: "now" },
      { key: "plan-2", label: "Te mostrar antes de enviar", hint: null, state: "next" },
    ]);
  });
});
