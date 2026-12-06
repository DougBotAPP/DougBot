import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const mobileSrc = resolve(here, "../../src");

function readSrc(rel: string): string {
  return readFileSync(resolve(mobileSrc, rel), "utf8");
}

describe("mobile message UX improvements", () => {
  test("agents write editorial prose directly on the canvas without bubbles while keeping group and user bubbles", () => {
    const messageRow = readSrc("features/chat/MessageRow.tsx");
    const messageText = readSrc("features/chat/MessageText.tsx");
    const chatLook = readSrc("features/me/ChatLookPage.tsx");

    expect(messageRow).toContain(
      "const inBubble = bubbled && !isAgent && Boolean(body) && !brainWait && !deviceWait && !choiceReply;",
    );
    expect(messageRow).toContain("editorial={isAgent && !inBubble}");
    expect(messageRow).toContain("styles.agentTime");

    expect(messageText).toContain("editorial?: boolean;");
    expect(messageText).toContain("headingEditorial");
    expect(messageText).toContain("editorialBlock");

    expect(chatLook).toContain("!right && bubbled");
    expect(chatLook).toContain("editorial={!right && bubbled}");
    expect(chatLook).toContain("stampRoom(line.time, false)");
  });

  test("editable outbound approval previews and solid draft bottom sheet wire into chat cards and ApprovalSheet", () => {
    const draftSheet = readSrc("features/approvals/ApprovalDraftSheet.tsx");
    const cards = readSrc("features/chat/cards.tsx");
    const approvalSheet = readSrc("features/approvals/ApprovalSheet.tsx");

    expect(draftSheet).toContain("@dougbot/client/lib/approval-draft");
    expect(draftSheet).toContain("export function useMobileDraftButton");
    expect(draftSheet).toContain("export function ApprovalDraftPreview");
    expect(draftSheet).toContain("<Sheet open={open} onClose={() => setOpen(false)} solid>");

    expect(cards).toContain("ApprovalDraftPreview");
    expect(cards).toContain("useMobileDraftButton");
    expect(cards).toContain("disabled={pending || refusing || draft.blocked}");
    expect(cards).toContain("draft.edited ? draft.holdLabel");

    expect(approvalSheet).toContain("ApprovalDraftPreview");
    expect(approvalSheet).toContain("useMobileDraftButton");
    expect(approvalSheet).toContain("disabled={draft.blocked}");
  });

  test("SpecBlock row with 2+ cards renders a horizontal snap carousel with pagination dots", () => {
    const specBlock = readSrc("features/blocks/SpecBlock.tsx");

    expect(specBlock).toContain('if (p.parts.length >= 2 && p.parts.every((child) => child.kind === "card"))');
    expect(specBlock).toContain("return <RowCarousel parts={p.parts} values={values} accent={accent} />;");
    expect(specBlock).toContain("function RowCarousel(");
    expect(specBlock).toContain("snapToInterval={step}");
    expect(specBlock).toContain('decelerationRate="fast"');
  });

  test("message UX views follow mobile rendering rules (no boxShadow, BlurView, or allowFontScaling={false})", () => {
    const files = [
      "features/chat/MessageRow.tsx",
      "features/chat/MessageText.tsx",
      "features/me/ChatLookPage.tsx",
      "features/approvals/ApprovalDraftSheet.tsx",
      "features/approvals/ApprovalSheet.tsx",
      "features/chat/cards.tsx",
      "features/blocks/SpecBlock.tsx",
    ];
    for (const rel of files) {
      const src = readSrc(rel);
      expect(src).not.toContain("allowFontScaling={false}");
      expect(src).not.toContain("BlurView");
    }
    for (const rel of [
      "features/chat/MessageText.tsx",
      "features/approvals/ApprovalDraftSheet.tsx",
      "features/approvals/ApprovalSheet.tsx",
      "features/chat/cards.tsx",
    ]) {
      expect(readSrc(rel)).not.toContain("boxShadow");
    }
  });
});
