import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  POST_CARD_GAP,
  POST_ROW_SIDE,
  postCardWidth,
  postEndKey,
  postEndTone,
  postSnapInterval,
  postWordsQuiet,
} from "../../src/features/approvals/post-draft-look";

const src = (path: string) => readFileSync(join(import.meta.dir, "../../src/features", path), "utf8");

/** Post and message drafts on the phone (docs/adr/doug-0140-post-draft-cards.md). */
describe("post draft cards", () => {
  test("the conversation's approval card draws drafts as posts before any other card", () => {
    const cards = src("chat/cards.tsx");
    const inline = cards.slice(cards.indexOf("export function ApprovalInline("), cards.indexOf("const celebrated"));
    const routed = inline.indexOf("postDraftsOf(items.length > 1 ? items : [a])");
    expect(routed).toBeGreaterThan(-1);
    expect(inline.indexOf("<PostDraftsAsk items={drafts} />")).toBeGreaterThan(routed);
    expect(inline.indexOf("<ApprovalGroupAsk items={items} />")).toBeGreaterThan(routed);
    expect(inline.indexOf("<ApprovalAsk approval={a} />")).toBeGreaterThan(routed);
  });

  test("each card: the network's own mark, copy, edit, Descartar with no reason and Postar", () => {
    const card = src("approvals/PostDraftCards.tsx");
    expect(card).toContain("<ApprovalMark approval={a}");
    expect(card).toContain("Clipboard.setStringAsync(text)");
    expect(card).toContain("<ApprovalDraftPreview approval={a} read={words} />");
    expect(card).toContain('{ id: a.id, decision: "refuse" }');
    // biome-ignore lint/suspicious/noTemplateCurlyInString: checking source template literal
    expect(card).toContain("t(`approval.post.${verb}`)");
    expect(card).toContain("useApproveNow(a,");
    // A sideways row that stops on each card.
    expect(card).toContain("horizontal");
    expect(card).toContain("snapToInterval");
  });

  test("one draft fills the row, several leave the next one peeking", () => {
    expect(postCardWidth(0, 2)).toBeNull();
    expect(postCardWidth(360, 1)).toBe(360 - POST_ROW_SIDE * 2);
    const w = postCardWidth(360, 3) ?? 0;
    expect(w).toBe(Math.round(360 * 0.82));
    // The next card shows at the edge: the first one, its gap and the row's side leave room.
    expect(POST_ROW_SIDE + w + POST_CARD_GAP).toBeLessThan(360);
    expect(postSnapInterval(w)).toBe(w + POST_CARD_GAP);
  });

  test("a decided draft says how it ended", () => {
    expect(postEndKey("sent", { kind: "post" })).toBe("approval.post.posted");
    expect(postEndKey("sent", { kind: "message" })).toBe("approval.post.sent");
    expect(postEndKey("discarded", { kind: "post" })).toBe("approval.post.discarded");
    expect(postEndKey("failed", { kind: "post" })).toBe("approval.post.failed");
    expect(postEndKey("expired", { kind: "post" })).toBe("approval.post.expired");
    expect(postEndKey("canceled", { kind: "post" })).toBe("approval.post.canceled");
    expect(postEndKey("approved", { kind: "post" })).toBe("approval.post.approved");
    expect(postEndTone("sent")).toBe("ok");
    expect(postEndTone("failed")).toBe("danger");
    expect(postEndTone("discarded")).toBe("muted");
    expect(postWordsQuiet("discarded")).toBe(true);
    expect(postWordsQuiet("sent")).toBe(false);
  });
});
