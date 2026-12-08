import { describe, expect, test } from "bun:test";
import type { AppNotification } from "../src/api/types";
import { aiGovernanceNotice, openTarget, targetPath } from "../src/lib/notifications";

// AI governance notices (docs/adr/doug-0152-auditable-ai-governance.md): their words and where they open.
const notice = (latest: Partial<AppNotification["latest"]>, label?: string) =>
  ({
    id: "n1",
    kind: "ai_governance",
    count: 1,
    actors: [],
    source: { label },
    latest,
  }) as unknown as AppNotification;

describe("ai governance notices", () => {
  test("each reason reads as its own words, with the agent, the count and the period", () => {
    expect(aiGovernanceNotice(notice({ reason: "assessment_new" }, "Rosa"))).toEqual({
      key: "aiGov.notice.assessmentNew",
      values: { name: "Rosa", count: 1, period: "" },
    });
    expect(aiGovernanceNotice(notice({ reason: "assessment_new_many", names: ["Rosa", "Bia", "Leo"] }))?.key).toBe(
      "aiGov.notice.assessmentNewMany",
    );
    expect(
      aiGovernanceNotice(notice({ reason: "assessment_new_many", names: ["Rosa", "Bia", "Leo"] }))?.values.count,
    ).toBe(3);
    expect(aiGovernanceNotice(notice({ reason: "access_review_open", title: "2026-Q4" }))?.values.period).toBe(
      "2026-Q4",
    );
    // A reason this build doesn't know reads as the first one's words.
    expect(aiGovernanceNotice(notice({ reason: "later_reason" }))?.key).toBe("aiGov.notice.assessmentNew");
  });

  test("any other kind has none", () => {
    expect(aiGovernanceNotice({ ...notice({}), kind: "mention" } as AppNotification)).toBeNull();
  });

  test("opens Governança on the inventory, or on the reviews for a review", () => {
    const inventory = openTarget(notice({ reason: "assessment_new" }));
    expect(inventory && targetPath("o1", inventory)).toBe("/org/o1/settings/governance?tab=inventory");
    const reviews = openTarget(notice({ reason: "access_review_open" }));
    expect(reviews && targetPath("o1", reviews)).toBe("/org/o1/settings/governance?tab=reviews");
  });
});
