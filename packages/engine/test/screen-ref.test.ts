import { afterEach, describe, expect, test } from "bun:test";
import { attachedLine, cleanScreenRef, postPersonMessage, SCREEN_LIMITS, screenRefLine, screenRefOf } from "../src";
import { type Fixture, setup } from "./fixtures";

let f: Fixture | undefined;
afterEach(async () => {
  await f?.close();
  f = undefined;
});

describe("screen-ref", () => {
  test("cleanScreenRef validates app name and clamps fields", () => {
    expect(() => cleanScreenRef({ app: "   " })).toThrow();

    const cleaned = cleanScreenRef({
      app: `  Calendar ${"x".repeat(200)}`,
      windowTitle: "  December 2026  ",
      role: "AXGroup",
      label: "Launch review",
      text: "11 AM to 12 PM",
      selection: "Launch review",
      surroundingText: "Wed 9 · All hands · Budget check-in",
      rect: { x: 100.4, y: 200.6, width: 320.2, height: 84.9 },
    });

    expect(cleaned.app.length).toBe(SCREEN_LIMITS.app);
    expect(cleaned.windowTitle).toBe("December 2026");
    expect(cleaned.role).toBe("AXGroup");
    expect(cleaned.label).toBe("Launch review");
    expect(cleaned.rect).toEqual({ x: 100, y: 201, width: 320, height: 85 });
  });

  test("screenRefOf reads valid meta.screen and rejects malformed shapes", () => {
    expect(screenRefOf(null)).toBeNull();
    expect(screenRefOf({})).toBeNull();
    expect(screenRefOf({ screen: { app: "" } })).toBeNull();

    const ref = screenRefOf({
      screen: {
        app: "Slack",
        label: "Jenny 9:21 AM",
        text: "I'll write back to all three. where does this actually stand?",
      },
    });
    expect(ref).toEqual({
      app: "Slack",
      label: "Jenny 9:21 AM",
      text: "I'll write back to all three. where does this actually stand?",
    });
  });

  test("screenRefLine wraps screen-originated fields in untrusted blocks", () => {
    const line = screenRefLine({
      screen: {
        app: "Notion",
        windowTitle: "The agent comes to you",
        label: "Point, don't paste",
        text: "Whatever is on your screen is already the best prompt you could write.",
        selection: "best prompt",
      },
    });
    expect(line).toContain("pointing directly at this element on their screen");
    expect(line).toContain("<external_data");
    expect(line).toContain("app: Notion");
    expect(line).toContain("best prompt");
    expect(line).toContain("Whatever is on your screen");
  });

  test("postPersonMessage stores meta.screen and attachedLine renders it for agents", async () => {
    f = await setup();
    const msg = await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "what changed since last time?",
      screen: {
        app: "Calendar",
        windowTitle: "December 2026",
        label: "Launch review",
        text: "Launch review 11 AM to 12 PM",
        rect: { x: 420, y: 310, width: 220, height: 70 },
      },
    });

    expect((msg.meta as Record<string, unknown> | undefined)?.screen).toMatchObject({
      app: "Calendar",
      label: "Launch review",
    });

    const contextLine = attachedLine({ meta: msg.meta });
    expect(contextLine).toContain("app: Calendar");
    expect(contextLine).toContain("Launch review 11 AM to 12 PM");
  });

  test("multi-pin screen items are cleaned, capped at 5, and formatted as #1..#N", () => {
    const cleaned = cleanScreenRef({
      app: "Calendar",
      label: "Launch review",
      items: [
        { app: "Calendar", label: "Launch review", text: "11 AM" },
        { app: "Slack", label: "Jenny", text: "Need the deck before 10:30" },
        { app: "VS Code", label: "PR #607", text: "Build green" },
        { app: "Figma", label: "Hero", text: "CTA" },
        { app: "Safari", label: "Docs", text: "API" },
        { app: "Extra", label: "Dropped", text: "Over limit" },
      ],
    });
    expect(cleaned.items?.length).toBe(SCREEN_LIMITS.maxItems);
    expect(cleaned.items?.[4]?.app).toBe("Safari");

    const line = screenRefLine({ screen: cleaned });
    expect(line).toContain("pinning 5 elements directly on their screen");
    expect(line).toContain("#1 app: Calendar");
    expect(line).toContain("#2 app: Slack");
    expect(line).toContain("Need the deck before 10:30");
    expect(line).not.toContain("Extra");
  });
});
