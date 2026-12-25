import { afterEach, describe, expect, test } from "bun:test";
import type { AppNotification } from "../src/api/types";
import type { SoundName } from "../src/lib/sounds";
import { playSound, setSoundPlayer, soundForEvent, soundForNotification } from "../src/lib/sounds";

const fresh = { waiting: false, count: 1, readAt: null, doneAt: null };

describe("soundForNotification", () => {
  test("by what it is: waits on you, someone called you, work ended or went wrong", () => {
    expect(soundForNotification({ ...fresh, kind: "approval", waiting: true })).toBe("attention");
    expect(soundForNotification({ ...fresh, kind: "agent_question", waiting: true })).toBe("attention");
    expect(soundForNotification({ ...fresh, kind: "mention" })).toBe("mention");
    expect(soundForNotification({ ...fresh, kind: "mission_finished" })).toBe("done");
    expect(soundForNotification({ ...fresh, kind: "routine_failed" })).toBe("error");
    expect(soundForNotification({ ...fresh, kind: "reaction" })).toBeNull();
  });

  test("once: a merge into one already there, a read or a done one plays nothing", () => {
    expect(soundForNotification({ ...fresh, kind: "mention", count: 2 })).toBeNull();
    expect(soundForNotification({ ...fresh, kind: "mention", readAt: "2026-10-26T12:00:00Z" })).toBeNull();
    expect(soundForNotification({ ...fresh, kind: "approval", doneAt: "2026-10-26T12:00:00Z" })).toBeNull();
  });

  test("a WhatsApp conversation rings again as it goes on, only when its event says so", () => {
    const n = { ...fresh, kind: "whatsapp_message", count: 4 } as AppNotification;
    expect(soundForEvent({ type: "notification.upserted", notification: n, alert: true })).toBe("mention");
    expect(soundForEvent({ type: "notification.upserted", notification: n, alert: false })).toBeNull();
  });

  test("the conversation itself is silent: an agent's answer, a direct message, a thread's reply", () => {
    for (const kind of ["agent_reply", "dm", "thread_reply"] as const)
      expect(soundForNotification({ ...fresh, kind })).toBeNull();
  });

  test("anything else waiting on you asks for attention", () => {
    expect(soundForNotification({ ...fresh, kind: "issue_assigned", waiting: true })).toBe("attention");
  });
});

describe("soundForEvent", () => {
  test("what is not news (the person's own undo, a kind they turned off) plays nothing", () => {
    const notification = { ...fresh, kind: "mention" } as AppNotification;
    expect(soundForEvent({ type: "notification.upserted", notification })).toBe("mention");
    expect(soundForEvent({ type: "notification.upserted", notification, alert: true })).toBe("mention");
    expect(soundForEvent({ type: "notification.upserted", notification, alert: false })).toBeNull();
  });
});

describe("playSound", () => {
  afterEach(() => setSoundPlayer(null));

  test("goes to the app's player; without one it is silence", () => {
    const heard: SoundName[] = [];
    playSound("mention");
    setSoundPlayer((name) => heard.push(name));
    playSound("stop");
    expect(heard).toEqual(["stop"]);
  });

  test("a failing player never breaks what played it", () => {
    setSoundPlayer(() => {
      throw new Error("no audio");
    });
    expect(() => playSound("mention")).not.toThrow();
  });
});
