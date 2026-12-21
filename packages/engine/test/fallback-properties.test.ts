import { expect, test } from "bun:test";
import { BRAIN_EFFORTS } from "@dougbot/adapters";
import { AUTO_MODEL } from "@dougbot/providers";
import { apiFallbackEffort } from "../src/brains/select";
import { BRAIN_KINDS } from "../src/brains/types";
import { emptyDelivery } from "../src/continuation";

test("7f82e68f17: every API fallback preserves the strongest applicable effort preference", () => {
  const levels = [...BRAIN_EFFORTS, undefined];
  for (const brain of BRAIN_KINDS) {
    for (const model of [AUTO_MODEL, "gpt-6-sol"]) {
      for (const brainEffort of [...BRAIN_EFFORTS, null]) {
        for (const automatic of levels) {
          for (const slot of levels) {
            const got = apiFallbackEffort({ brain, brainEffort, model }, slot, automatic);
            let expected = brain === "model" ? (brainEffort ?? undefined) : undefined;
            if (model === AUTO_MODEL && automatic) expected = automatic;
            if (slot) expected = slot;
            expect(got).toBe(expected);
          }
        }
      }
    }
  }
});

test("d455754e70: truncation without delivery is distinct from an empty turn and any previous delivery", () => {
  for (const truncated of [true, false]) {
    for (let bits = 0; bits < 32; bits++) {
      const missing = emptyDelivery({
        words: bits & 1 ? "Entregue" : "",
        saved: bits & 2 ? "Arquivo" : "",
        updates: bits & 4,
        anythingPosted: !!(bits & 8),
        silent: !!(bits & 16),
        truncated,
      });
      expect(missing).toBe(bits !== 0 ? null : truncated ? "max_tokens" : "empty");
    }
  }
});
