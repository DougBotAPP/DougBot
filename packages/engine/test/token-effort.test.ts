import { afterEach, describe, expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import { drainOutbox, postPersonMessage } from "../src";
import { defaultModelEffort } from "../src/brains/model";
import { type Fixture, setup } from "./fixtures";

let f: Fixture | undefined;
afterEach(async () => {
  const current = f;
  f = undefined;
  await current?.close();
});

describe("default effort for a fixed economic model (doug-0226)", () => {
  test("small/cheap models default to low; larger ones leave the provider default; an explicit effort wins", async () => {
    expect(defaultModelEffort("commandcode:deepseek/deepseek-v4.1-flash")).toBe("low");
    expect(defaultModelEffort("claude-haiku-5-5")).toBe("low");
    expect(defaultModelEffort("claude-sonnet-5-6")).toBeUndefined();
    expect(defaultModelEffort("claude-opus-5-6")).toBeUndefined();
    expect(defaultModelEffort("some-unknown-model")).toBeUndefined();
    f = await setup();
    const { createCredential } = await import("../src");
    const credential = await createCredential(f.db, f.keyWrapper, f.owner.id, f.org.id, {
      provider: "commandcode",
      label: "cc",
      apiKey: "commandcode-test-key",
    });
    await f.db
      .update(schema.agents)
      .set({ model: "commandcode:deepseek/deepseek-v4.1-flash", credentialId: credential.id, brainEffort: null })
      .where(eq(schema.agents.id, f.agent.id));
    await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, { body: "@dev oi" });
    await drainOutbox(f.db, f.handlers);
    expect(f.provider.calls[0]?.request).toMatchObject({
      model: "commandcode:deepseek/deepseek-v4.1-flash",
      effort: "low",
    });
    // An explicit effort is preserved.
    f.provider.calls.length = 0;
    await f.db.update(schema.agents).set({ brainEffort: "high" }).where(eq(schema.agents.id, f.agent.id));
    await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "@dev oi de novo",
    });
    await drainOutbox(f.db, f.handlers);
    expect(f.provider.calls[0]?.request.effort).toBe("high");
  });
});
