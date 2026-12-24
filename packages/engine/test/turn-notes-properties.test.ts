import { expect, test } from "bun:test";
import { laidOut, type ModelMessage, textOf } from "@dougbot/providers";
import { type ContextBlock, turnNotes } from "../src/context";
import { prefixCheck, prefixHashes } from "../src/prompt-prefix";

function prepare(system: ContextBlock[], messages: ModelMessage[], at: number) {
  const request = { messages, ...turnNotes(system, at, messages), model: "gemini-3.5-flash-lite", maxTokens: 4096 };
  return { sent: laidOut(request).messages, hashes: prefixHashes(request), note: request.notes?.text };
}

test("7d1bbfa8d6 b22fa57759: continuing the same request never rewrites the notes after its trigger", () => {
  for (const prior of [0, 1, 2, 3, 5]) {
    const history = Array.from(
      { length: prior },
      (_, i): ModelMessage => ({ role: i % 2 ? "user" : "assistant", content: "ok" }),
    );
    for (const length of [20, 299, 301, 1900, 2001]) {
      for (const mark of ["", "[Ana]: Antes\n\n(current message) "]) {
        for (const requestLast of [true, false]) {
          for (const padding of [0, 4001]) {
            const blocks = [{ turn: true, requestLast, text: `# Notes\n${"n".repeat(padding)}` }];
            const messages: ModelMessage[] = [
              ...history,
              { role: "user", content: `${mark}[Ana]: ${"a".repeat(length)}` },
            ];
            const initial = prepare(blocks, messages, prior);
            for (const n of [1, 2, 3]) {
              const id = `tool${n}`;
              messages.push(
                { role: "assistant", content: [{ type: "tool_use", id, name: "web_fetch", input: {} }] },
                { role: "user", content: [{ type: "tool_result", toolUseId: id, content: "excerpt" }] },
              );
              const current = prepare(blocks, messages, prior);
              expect(current.note).toBe(initial.note);
              expect(prefixCheck(current.hashes, initial.hashes).changed).toEqual([]);
              expect(current.sent.slice(0, prior + 1)).toEqual(initial.sent);
              expect(current.sent.slice(prior + 1)).toEqual(messages.slice(prior + 1));
            }
          }
        }
      }
    }
  }
});

test("f35b149a62: edits at the trigger still refresh the reminder, later human input stays in place", () => {
  for (const marked of [false, true]) {
    for (const requestLast of [false, true]) {
      for (const size of [0, 4001]) {
        const blocks = [{ turn: true, requestLast, text: `# Notes\n${"n".repeat(size)}` }];
        const text = `${marked ? "[Ana]: Anterior\n\n(current message) " : ""}[Ana]: Prazo?`;
        const previous = prepare(blocks, [{ role: "user", content: text }], 0);
        const first: ModelMessage = {
          role: "user",
          content: [
            { type: "text", text },
            { type: "text", text: "[Ana]: E o custo?" },
          ],
        };
        const messages: ModelMessage[] = [
          first,
          { role: "assistant", content: "Conferindo." },
          { role: "user", content: "[Ana]: Use só dezembro." },
        ];
        const result = prepare(blocks, messages, 0);
        expect(prefixCheck(result.hashes, previous.hashes).changed).toEqual(["first"]);
        expect(textOf(result.sent[0]?.content ?? "")).toContain("E o custo?");
        if (marked || size) expect(result.note).toContain("E o custo?");
        expect(result.note).not.toContain("Use só dezembro.");
        expect(result.sent.at(-1)).toEqual(messages.at(-1));
        messages.push({ role: "assistant", content: "x".repeat(4200) });
        expect(prepare(blocks, messages, 0).note).toBe(result.note);
      }
    }
  }
});
