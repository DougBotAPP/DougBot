import { expect, test } from "bun:test";
import { parallelEfficiency } from "../eval/parallel-efficiency";
import { BRAIN_KINDS } from "../src";

for (const kind of BRAIN_KINDS) {
  test(`${kind} gets a ready colleague reply once, including its source, before marking it handled`, async () => {
    expect(await parallelEfficiency(kind)).toMatchObject({
      copies: 1,
      pending: true,
      external: true,
      reported: true,
      handled: true,
      correct: true,
      calls: 1,
    });
  }, 30000);
  test(`${kind} leaves ready replies from another tab there, unclaimed`, async () => {
    expect(await parallelEfficiency(kind, true)).toMatchObject({
      copies: 0,
      pending: false,
      reported: false,
      handled: false,
      correct: true,
      calls: 1,
    });
  }, 30000);
}

for (const kind of ["model", "codex"] as const) {
  test(`${kind} hears an older answer behind eight open questions and a sibling's latest correction only in its own tab`, async () => {
    for (const reset of [false, true]) {
      expect(await parallelEfficiency(kind, reset, true)).toMatchObject({
        correct: true,
        copies: reset ? 0 : 1,
        pending: !reset,
        external: !reset,
        reported: !reset,
        handled: !reset,
        correction: !reset,
        calls: 1,
      });
    }
  }, 30000);
}
