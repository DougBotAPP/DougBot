import { afterEach, expect, test } from "bun:test";
import { StorageError } from "@dougbot/adapters";
import { createFileArtifact, messageCards } from "../src";
import { type Fixture, setup } from "./fixtures";

let f: Fixture | undefined;
afterEach(async () => {
  await f?.close();
  f = undefined;
});

const down = () => Promise.reject(new StorageError("network", "Could not reach the storage endpoint: timed out"));

/** The cards of a page with two small text files, while the storage answers the first one's read as `broken` does. */
async function cardsWith(broken: () => Promise<never>, waitMs?: number) {
  f = await setup();
  const { artifactDeps, org, owner } = f;
  const file = (name: string) =>
    createFileArtifact(artifactDeps, { type: "person", userId: owner.id }, org.id, {
      title: name,
      name,
      contentType: "text/plain",
      bytes: new TextEncoder().encode(name),
    });
  const lost = await file("perdido.txt");
  const kept = await file("guardado.txt");
  const { blobs } = artifactDeps;
  const deps = {
    ...artifactDeps,
    blobs: {
      ...blobs,
      forConfig: async (orgId: string, id: string | null) => {
        const store = await blobs.forConfig(orgId, id);
        return { ...store, get: (key: string) => (key.includes(lost.id) ? broken() : store.get(key)) };
      },
    },
  };
  const meta = { artifacts: [lost, kept].map((a) => ({ id: a.id, version: 1 })) };
  const cards = await messageCards(deps, owner.id, org.id, [{ meta }], { waitMs });
  return { cards, kept };
}

test("a conversation opens with its storage down: only the card it keeps is left out", async () => {
  const { cards, kept } = await cardsWith(down);
  expect(cards.artifacts.map((a) => a.id)).toEqual([kept.id]);
});

test("a storage that never answers holds the conversation no longer than its wait", async () => {
  const started = Date.now();
  const { cards, kept } = await cardsWith(() => new Promise<never>(() => {}), 1_000);
  expect(cards.artifacts.map((a) => a.id)).toEqual([kept.id]);
  expect(Date.now() - started).toBeLessThan(15_000);
});

test("a fault of our own still fails out loud", async () => {
  await expect(cardsWith(() => Promise.reject(new TypeError("a bug")))).rejects.toThrow("a bug");
});
