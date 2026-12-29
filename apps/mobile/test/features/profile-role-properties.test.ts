import { expect, test } from "bun:test";
import { array, forAll, pick } from "@dougbot/ui/testing/property";
import { plainRole } from "../../src/features/agents/logic";
import { previewOf } from "../../src/features/shared/logic";

test("d5a2079cb5: the first useful sentence survives Markdown, punctuation and self introductions", () => {
  const pieces = [
    "",
    "x",
    "**a**",
    "Tu és Jo",
    "Você é a Ana.",
    "YOU ARE Iris, write",
    "You are",
    "role",
    "go",
    ",",
    "`one`",
    "_two_",
    "@maya",
    "[read](doc)",
    "🚀",
    "Intro",
    ";  ",
    "!\t",
    "?\r\n",
    "\n",
    "\n\n",
    "\r",
    ". ",
    "\u00a0",
    ";",
    "。",
  ];
  forAll(
    array(pick(pieces), { max: 40 }),
    (parts) => {
      const text = parts.join("");
      const sentences = text.split(/\n+/).flatMap((line) => line.split(/[.!?;]\s+/));
      const words = sentences.map((s) => previewOf(s).replace(/[.!?;:]+$/, ""));
      const first = words
        .map((s) =>
          /^(voc[eê] [eé]|you are|tu [eé]s)(?=[\s,]|$)/i.test(s) ? s.split(",").slice(1).join(",").trim() : s,
        )
        .find((s) => s.length >= 3);
      if (!first || first.length <= 90)
        expect(plainRole(text)).toBe(first ? first.charAt(0).toUpperCase() + first.slice(1) : null);
    },
    { runs: 900, maxSize: 40 },
  );
});

test("a long first word in an agent profile keeps the entire emoji or stops before it", () => {
  for (const symbol of ["🚀", "👩🏿‍💻", "🇧🇷", "q\u0308"]) {
    for (let i = 1; i < symbol.length; i++) {
      const left = "Q".repeat(40 - i);
      expect(plainRole(`${left}${symbol}${"z".repeat(100)}. Later.`)).toBe(`${left}…`);
    }
  }
});
