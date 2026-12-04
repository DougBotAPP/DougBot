import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "../..");
const src = (path: string) => readFileSync(join(ROOT, "src", path), "utf8");
const app = (path: string) => readFileSync(join(ROOT, "app", path), "utf8");

describe("ADR 0273 phone request review and warning palette", () => {
  test("ApprovalSheet follows the ADR 0273 reading order without countdowns or undo chips", () => {
    const sheet = src("features/approvals/ApprovalSheet.tsx");
    const top = sheet.slice(sheet.indexOf("function RequestTop("), sheet.indexOf("function RequestText("));
    const jsx = top.slice(top.indexOf("return ("));
    const order = [
      "approvalHeadline(t, a, i18n.language)",
      "{where.target}",
      "<ApprovalWarningLine approval={a} large />",
      "{said}",
    ];
    const indices = order.map((needle) => jsx.indexOf(needle));
    expect(indices.every((i) => i >= 0)).toBe(true);
    expect(indices).toEqual([...indices].sort((a, b) => a - b));

    // Pushes details and full text to dedicated screens while keeping native sheet behavior.
    // biome-ignore lint/suspicious/noTemplateCurlyInString: checking source template literal
    expect(sheet).toContain("router.push(`/approval-details/${a.id}`)");
    // biome-ignore lint/suspicious/noTemplateCurlyInString: checking source template literal
    expect(sheet).toContain("router.push(`/approval-text/${a.id}`)");
    expect(sheet).toContain("<SheetScreen>");
    expect(sheet).not.toContain("ApprovalFuse");
    expect(sheet).not.toContain("ApprovalUndoChip");
    expect(sheet).not.toContain("fuseRemaining");
  });

  test("RequestScreens render full details, exact call in code ticks, valid-until deadline, and full text", () => {
    const screens = src("features/approvals/RequestScreens.tsx");
    expect(screens).toContain("export function ApprovalDetailsScreen(");
    expect(screens).toContain("export function ApprovalTextScreen(");
    expect(screens).toContain('t("approval.requestDetails")');
    expect(screens).toContain('t("mobile.approval.details.exact", { call })');
    expect(screens).toContain('t("approval.validUntil", { when: upcomingAt(t, i18n.language, a.expiresAt) })');
    expect(screens).toContain("<PushedLargeTitle");
    expect(screens).not.toContain("fuseRemaining");
    expect(screens).not.toContain("minutesLeft");

    const layout = app("(app)/_layout.tsx");
    expect(layout).toContain('<Stack.Screen name="approval-details/[id]" options={{ ...pushed, ...scrollUnder }} />');
    expect(layout).toContain('<Stack.Screen name="approval-text/[id]" options={{ ...pushed, ...scrollUnder }} />');
    expect(app("(app)/approval-details/[id].tsx")).toContain("<ApprovalDetailsScreen");
    expect(app("(app)/approval-text/[id].tsx")).toContain("<ApprovalTextScreen");
  });

  test("red warning color (c.danger) is strictly reserved for production warnings", () => {
    const parts = src("features/approvals/parts.tsx");
    const fn = parts.slice(
      parts.indexOf("export function ApprovalWarningLine("),
      parts.indexOf("export function ApprovalChangePreview("),
    );
    expect(fn).toContain('found.tone === "danger" ? c.danger : found.tone === "warn" ? c.amberInk : c.muted');
    expect(fn).toContain("const found = approvalWarning(a);");
    expect(fn).not.toContain("approvalRisk");
  });

  test("countdown components and helpers are gone from mobile approvals, secrets, browser handoffs, and waiting cards", () => {
    for (const file of [
      "features/chat/asks.tsx",
      "features/chat/cards.tsx",
      "features/chat/SecretCard.tsx",
      "features/approvals/parts.tsx",
      "features/approvals/ApprovalSheet.tsx",
      "features/browser/HandoffCard.tsx",
      "features/shared/WaitingCard.tsx",
      "features/activity/ActivityScreen.tsx",
      "features/chats/waiting.ts",
      "features/shared/logic.ts",
    ]) {
      const code = src(file);
      for (const banned of ["ExpiryLine", "ApprovalFuse", "fuseRemaining", "minutesLeft", "waitingMinutes"]) {
        expect([file, banned, code.includes(banned)]).toEqual([file, banned, false]);
      }
    }
  });
});
