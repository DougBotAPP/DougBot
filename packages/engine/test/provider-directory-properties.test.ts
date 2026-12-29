import { afterEach, expect, test } from "bun:test";
import { countQueries, schema } from "@dougbot/db";
import { customModelId } from "@dougbot/providers";
import { array, bool, forAll, int, pick, record } from "@dougbot/ui/testing/property";
import {
  agentBrainLines,
  autoProvider,
  createCredential,
  createOrganization,
  enableCaches,
  listCredentials,
  makeDefaultCredential,
  revokeCredential,
  rotateCredential,
} from "../src";
import * as credentials from "../src/credentials";
import { orgModelProvider } from "../src/router";
import { setupEach } from "./fixtures";

const setup = setupEach(afterEach);
const uid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

test("d2d61577af: every key's implicit and explicit assignments match a scan in preference order", () => {
  const provider = pick(["anthropic", "openai", "custom"]);
  forAll(
    record({
      keys: array(record({ provider, revoked: bool })),
      chosen: int(0, 20),
      legacy: int(0, 20),
      automatic: provider,
    }),
    ({ keys, chosen, legacy, automatic }) => {
      const rows = keys.map(({ provider, revoked }, i) => ({
        id: uid(i),
        provider,
        revokedAt: revoked ? new Date(0) : null,
      }));
      const perProvider = { anthropic: uid(chosen), openai: uid(chosen) };
      const auto = { provider: automatic, id: uid(42) };
      const select = credentials.credentialForModel(rows, { legacy: uid(legacy), perProvider }, auto);
      for (const [model, target] of [
        ["auto", automatic],
        ["claude-sonnet-5-5", "anthropic"],
        ["gpt-6.3-astra", "openai"],
      ] as const) {
        const priority = [uid(chosen), uid(legacy), ...rows.map((r) => r.id).reverse()];
        const want =
          target === "custom"
            ? auto.id
            : priority.find((id) => rows.some((r) => r.id === id && r.provider === target && !r.revokedAt));
        expect(select({ model, brain: "model", credentialId: null })).toBe(want);
        expect(select({ model, brain: "claude_code", credentialId: null })).toBeFalsy();
        expect(select({ model, brain: "model", credentialId: uid(71) })).toBe(uid(71));
        expect(select({ model: customModelId(uid(72), model), brain: "model", credentialId: uid(71) })).toBe(uid(72));
      }
    },
  );
});

test("34e176a3f0: maker matches single-agent resolution across list sizes, default changes and revocation", async () => {
  const { db, keyWrapper, owner, org, credential } = await setup();
  const [base] = await db.select().from(schema.agents);
  if (!base) throw new Error("Missing agent");
  const other = await createCredential(db, keyWrapper, owner.id, org.id, {
    provider: "openai",
    apiKey: "sk-test-another-5678",
    label: "Other",
  });
  const agents = Array.from({ length: 96 }, (_, i) => ({
    ...base,
    id: uid(i),
    model: i % 5 ? "auto" : base.model,
    credentialId: [credential.id, other.id, null, uid(200)][i % 4] ?? null,
  }));
  const verify = async () => {
    const expected = new Map<string | null, string>();
    for (const credentialId of new Set(agents.map((a) => a.credentialId)))
      expected.set(credentialId, await autoProvider(db, { orgId: org.id, credentialId }));
    for (const size of [4, 16, 96]) {
      const batch = agents.slice(0, size);
      const { queries, result } = await countQueries(() => agentBrainLines(db, owner.id, org.id, batch));
      expect(queries).toBeLessThanOrEqual(4);
      for (const a of batch) {
        const line = result.get(a.id);
        expect(line?.kind).toBe("model");
        expect(line?.maker).toBe(a.model === "auto" ? expected.get(a.credentialId) : undefined);
      }
    }
  };
  await verify();
  enableCaches();
  try {
    await verify();
    await makeDefaultCredential(db, owner.id, org.id, credential.id);
    await verify();
    await revokeCredential(db, owner.id, org.id, other.id);
    await verify();
  } finally {
    enableCaches(false);
  }
});

test("the maker stays local even if a workspace default references another workspace", async () => {
  const { db, keyWrapper, owner, org } = await setup();
  const { organization } = await createOrganization(db, owner.id, { name: "Other", context: "Another team" });
  const other = await createCredential(db, keyWrapper, owner.id, organization.id, {
    provider: "openai",
    apiKey: "sk-test-another-5678",
    label: "Other",
  });
  const settings = schema.organizationSettings;
  await db
    .insert(settings)
    .values({ orgId: org.id, defaultCredentialId: other.id })
    .onConflictDoUpdate({ target: settings.orgId, set: { defaultCredentialId: other.id } });
  expect(await orgModelProvider(db, org.id)).toBe("anthropic");
  for (const credentialId of [null, other.id])
    expect(await autoProvider(db, { orgId: org.id, credentialId })).toBe("anthropic");
});

test("3a56328dc3: duplicate groups partition live keys and follow each successive default", async () => {
  const { db, keyWrapper, owner, org, credential } = await setup();
  const group = [credential.id];
  for (const label of ["B", "C", "D"]) {
    const key = await createCredential(db, keyWrapper, owner.id, org.id, {
      provider: "anthropic",
      apiKey: `sk-ant-test-${label}-1234`,
      label,
    });
    if (label === "D") break;
    await rotateCredential(db, keyWrapper, owner.id, org.id, key.id, { apiKey: "sk-ant-test-key-1234" });
    group.push(key.id);
  }
  for (const id of group) {
    await makeDefaultCredential(db, owner.id, org.id, id);
    const rows = await listCredentials(db, owner.id, org.id, [keyWrapper]);
    expect(rows.length).toBe(4);
    for (const row of rows) {
      expect(row.copies).toBe(row.id === id ? 2 : undefined);
      expect(row.copyOf).toBe(row.id !== id && group.includes(row.id) ? id : undefined);
    }
  }
});
