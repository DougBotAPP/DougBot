import { expect, test } from "bun:test";
import {
  parseAgyModels,
  parseCursorModels,
  parseDevinModels,
  parseGrokModels,
  parseOpencodeModels,
} from "../../runner/executors";

test("48dff36846: priority comes before the 60 model cap, with stable order and no duplicate IDs", () => {
  for (const foreign of [0, 1, 59, 60, 61, 512])
    for (const local of [0, 1, 59, 60, 61, 120]) {
      const ids = Array.from({ length: foreign }, (_, i) => `outside/m-${i}`);
      const own = Array.from({ length: local }, (_, i) => `${i % 2 ? "opencode" : "opencode-go"}/m-${i}`);
      const text = [...ids, "not a model", ...own, ...ids, ...own].map((x) => `\x1b[31m${x}\x1b[0m\r`).join("\n");
      expect(parseOpencodeModels(text)).toEqual([...own, ...ids].slice(0, 60).map((id) => ({ id })));
    }
});

test("every runner model list keeps each first valid description through its cutoff", () => {
  for (const n of [0, 1, 59, 60, 61, 128]) {
    const ids = Array.from({ length: n }, (_, i) => `model-${i}`);
    const repeated = ids.flatMap((id) => [id, id]);
    const expected = ids.slice(0, 60).map((id) => ({ id, label: "First" }));
    const label = (i: number) => (i % 2 ? "Second" : "First");
    expect(parseCursorModels(repeated.map((id, i) => `${id} - ${label(i)}`).join("\n"))).toEqual(expected);
    expect(parseGrokModels(repeated.map((id) => `* ${id}`).join("\n"))).toEqual(expected.map(({ id }) => ({ id })));
    expect(parseAgyModels(repeated.map((id, i) => `${id}\t${label(i)}`).join("\n"))).toEqual(expected);
    expect(parseDevinModels(JSON.stringify({ data: repeated.map((id, i) => ({ id, label: label(i) })) }))).toEqual(
      expected,
    );
  }
});
