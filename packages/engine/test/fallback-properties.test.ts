import { expect, test } from "bun:test";
import { BRAIN_EFFORTS } from "@dougbot/adapters";
import { eq, schema } from "@dougbot/db";
import { AUTO_MODEL } from "@dougbot/providers";
import { simulateAgentBrain } from "../src/ai-cockpit";
import { apiFallbackEffort } from "../src/brains/select";
import { BRAIN_KINDS } from "../src/brains/types";
import { emptyDelivery } from "../src/continuation";
import { setup } from "./fixtures";

test("7f82e68f17: every API fallback preserves the strongest applicable effort preference", () => {
  const levels = [...BRAIN_EFFORTS, undefined];
  for (const brain of BRAIN_KINDS) {
    for (const model of [AUTO_MODEL, "gpt-6-sol"]) {
      for (const brainEffort of [...BRAIN_EFFORTS, null]) {
        for (const automatic of levels) {
          for (const slot of levels) {
            const got = apiFallbackEffort({ brain, brainEffort, model }, slot, automatic);
            let expected = brain === "model" ? (brainEffort ?? undefined) : undefined;
            if (model === AUTO_MODEL && automatic) expected ??= automatic;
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

test("f166facac9: custom candidates keep database priority and the first effort on both API and computer primaries", async () => {
  const f = await setup();
  try {
    const { db, agent, org, owner, credential } = f;
    const input = { orgId: org.id, agentId: agent.id, userId: owner.id };
    const first = "claude-sonnet-5-5",
      second = "claude-haiku-5-5";
    for (const order of [
      [first, second],
      [second, first],
    ]) {
      await db.delete(schema.agentAiFallbacks).where(eq(schema.agentAiFallbacks.agentId, agent.id));
      await db.insert(schema.agentAiFallbacks).values(
        [...order, ...order]
          .map((model, index) => ({
            orgId: org.id,
            agentId: agent.id,
            credentialId: credential.id,
            model,
            position: index + 1,
            kind: "api",
            provider: "anthropic",
            effort: index < 2 ? "low" : "high",
          }))
          .reverse(),
      );
      for (const brain of ["model", "codex", "claude_code"] as const) {
        await db
          .update(schema.agents)
          .set({ brain, fallbackMode: "custom", model: first, credentialId: credential.id })
          .where(eq(schema.agents.id, agent.id));
        for (const context of ["chat", "routine", "handoff"] as const) {
          const result = await simulateAgentBrain({ db }, { ...input, context });
          const steps = result.chainSteps;
          const extra = brain === "model" ? [second] : order;
          expect(steps[0]?.kind).toBe(brain === "model" ? "api" : "own_signin");
          expect(steps.slice(1).map((s) => s.model)).toEqual(extra);
          expect(steps.slice(1).every((s) => s.effort === "low")).toBe(true);
          expect(steps.filter((s) => s.status === "selected")).toHaveLength(1);
          expect(steps.map((s) => s.slotIndex)).toEqual(steps.map((_, i) => i + 1));
        }
      }
    }
    expect(f.provider.calls).toHaveLength(0);
  } finally {
    await f.close();
  }
});
