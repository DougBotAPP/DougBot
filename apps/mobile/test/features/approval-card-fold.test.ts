import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SRC = join(import.meta.dir, "../../src");
const src = (path: string) => readFileSync(join(SRC, path), "utf8");

describe("ADR 0273 decided request card folding and request-only bubble on phone", () => {
  test("decided cards with a heading fold to title and AskResult in their outcome tone", () => {
    const asks = src("features/chat/asks.tsx");
    expect(asks).toContain("const folded = Boolean(heading && answer);");
    expect(asks).toContain(
      "{heading.where && !folded ? <WhereLine where={heading.where} mark={heading.mark} /> : null}",
    );
    expect(asks).toContain("{lead && !folded && (heading || !well) ? (");
    expect(asks).toContain("{answer && folded ? (");
    expect(asks).toContain("<AskResult answer={answer} />");

    const result = asks.slice(
      asks.indexOf("export function AskResult("),
      asks.indexOf("const styles = StyleSheet.create("),
    );
    expect(result).toContain("const tone = answer.done ? c.ok : answer.refused ? c.danger : c.muted;");
    // biome-ignore lint/suspicious/noTemplateCurlyInString: checking source template literal
    expect(result).toContain("answer.time ? `${answer.words} · ${answer.time}` : answer.words");
  });

  test("ApprovalAsk, ApprovalGroupAsk, and SecretCard clear non-essential content and keep a single time on decided cards", () => {
    const asks = src("features/chat/asks.tsx");
    // The top line keeps asked time only until the card ends with its own decision time (`answer.time` or `ended="dated"`).
    expect(asks).toContain(
      'const asked = bubbleHead && !(ended && (answer?.time || over === "dated")) ? bubbleHead.time : null;',
    );

    const cards = src("features/chat/cards.tsx");
    const single = cards.slice(cards.indexOf("function ApprovalAsk("), cards.indexOf("// ── Question"));
    expect(single).toContain("const decided = Boolean(answer);");
    expect(single).toContain('lead={decided ? "" : (approvalWords(a) ?? "")}');
    expect(single).toContain("preview={preview}");

    const secret = src("features/chat/SecretCard.tsx");
    expect(secret).toContain('refused: r.status === "declined"');
    expect(secret).toContain('lead={pending ? r.purpose : ""}');
    expect(secret).toContain("heading={{");
  });

  test("MessageRow detects request-only messages and wraps card elements in BubbleHeadContext", () => {
    const row = src("features/chat/MessageRow.tsx");
    expect(row).toContain("const askOnly =");
    expect(row).toContain("const askAlone = bubbled && askOnly;");
    expect(row).toContain(
      "const bubbleHead = askOnly && !compact ? { who: askAlone ? who(true) : null, time: when.time(m.createdAt) } : null;",
    );
    expect(row).toContain("<BubbleHeadContext.Provider value={bubbleHead}>");
    expect(row).toContain("{foot}\n          </RowPartContext.Provider>");
  });
});
