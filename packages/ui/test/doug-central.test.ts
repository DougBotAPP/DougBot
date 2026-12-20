import { describe, expect, test } from "bun:test";
import {
  compareDougCentralDecisions,
  DOUG_CENTRAL_SOON_MS,
  dougCentralUrgency,
  shouldOfferDougCentral,
} from "../src/doug-central";

/** docs/adr/doug-0212-doug-central.md §3, §8: the rules the server and every app share. */

const at = (h: number) => new Date(Date.UTC(2026, 11, 18, h)).toISOString();

describe("the triage's order", () => {
  test("due first, a date before none, then the riskier, then the oldest, the key last", () => {
    const list = [
      { key: "e", dueAt: null, risk: "low" as const, createdAt: at(1) },
      { key: "d", dueAt: null, risk: "high" as const, createdAt: at(5) },
      { key: "c", dueAt: at(20), risk: "low" as const, createdAt: at(1) },
      { key: "b", dueAt: at(20), risk: "high" as const, createdAt: at(3) },
      { key: "a2", dueAt: at(12), risk: "medium" as const, createdAt: at(2) },
      { key: "a1", dueAt: at(12), risk: "medium" as const, createdAt: at(2) },
      { key: "f", dueAt: "not a date", risk: "high" as const, createdAt: at(0) },
    ];
    expect([...list].sort(compareDougCentralDecisions).map((d) => d.key)).toEqual([
      "a1",
      "a2",
      "b",
      "c",
      "f",
      "d",
      "e",
    ]);
  });
});

describe("how urgent a decision reads", () => {
  const now = new Date(at(12));
  test("past, within two hours, within the day, later, no date", () => {
    expect(dougCentralUrgency(at(11), now)).toBe("overdue");
    expect(dougCentralUrgency(new Date(now.getTime() + DOUG_CENTRAL_SOON_MS).toISOString(), now)).toBe("soon");
    expect(dougCentralUrgency(at(23), now)).toBe("today");
    expect(dougCentralUrgency(new Date(now.getTime() + 25 * 3600_000).toISOString(), now)).toBe("later");
    expect(dougCentralUrgency(null, now)).toBe("none");
    expect(dougCentralUrgency("garbage", now)).toBe("none");
  });
});

describe("when Doug Central is offered", () => {
  test("two or more workspaces, not on, never refused", () => {
    const off = { enabled: false, offerDismissed: false };
    expect(shouldOfferDougCentral(off, 1)).toBe(false);
    expect(shouldOfferDougCentral(off, 2)).toBe(true);
    expect(shouldOfferDougCentral({ ...off, enabled: true }, 5)).toBe(false);
    expect(shouldOfferDougCentral({ ...off, offerDismissed: true }, 5)).toBe(false);
  });
});
