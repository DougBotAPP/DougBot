import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/** A file of the app's chat, as text: the row and its tools live in components the tests can't render. */
const source = (path: string) => readFileSync(join(import.meta.dir, "../../src/features/chat", path), "utf8");

describe("the work behind a reply folds behind Ver detalhes (ADR doug-0046), as on the web", () => {
  test("the row decides with the shared rule and keeps the screens' trails inside the fold", () => {
    const row = source("MessageRow.tsx");
    expect(row).toContain('from "@dougbot/client/lib/reply-details"');
    expect(row).toContain("replyWork(org, {");
    // Shown only for a person who turned it on; otherwise inside the fold, opened on a tap.
    expect(row).toContain("{workShown ? trailCards : null}");
    const fold = row.slice(row.indexOf("<WorkDetails"), row.indexOf("</WorkDetails>"));
    expect(fold).toContain("{trailCards}");
    expect(fold).toContain("<TurnTools");
    expect(fold).toContain("<SavedTools");
    expect(fold.match(/inDetails/g)?.length).toBe(2);
  });

  test("what it delivered and Ver detalhes share one line (ADR doug-0040): the proof leads the fold, never twice", () => {
    const row = source("MessageRow.tsx");
    expect(row).toContain("lead={<ProofLine message={m} style={styles.proofInLine} />}");
    // Folded or not, one ProofLine per row: the lead, or its own line.
    expect(row.match(/<ProofLine /g)?.length).toBe(2);
    expect(row).toContain("{isAgent && !workFolded ? <ProofLine message={m} /> : null}");
    const details = source("WorkDetails.tsx");
    expect(details).toContain("{lead}");
    // The toggle in the proof's own type and tone.
    expect(details).toContain('<Text variant="caption" tone="faint">');
  });

  test("the fold starts closed, says Ver detalhes, and comes back as it was left", () => {
    const details = source("WorkDetails.tsx");
    expect(details).toContain('"chat.work.details"');
    expect(details).toContain('"chat.work.hideDetails"');
    expect(details).toContain("keptOpen(keep)");
    expect(details).toContain("accessibilityState={{ expanded: open }}");
  });

  test("simple screens: a step names no tool and opens on nothing it ran, got or gave", () => {
    const tools = source("ToolCalls.tsx");
    const simple = tools.slice(
      tools.indexOf("if (simple)\n    return {"),
      tools.indexOf("  return {\n    key: l.key,"),
    );
    expect(simple).toContain("hint: null");
    expect(simple).toContain("label: toolPhrase(t, l, locale, true)");
    expect(simple).not.toContain("detail");
  });

  test("the working line asks for lay words on simple screens", () => {
    expect(source("LiveRows.tsx")).toContain("barStep(t, away, i18n.language, now, !org || simpleScreens(org))");
  });
});
