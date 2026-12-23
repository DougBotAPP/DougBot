import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_OPENAI_EMBEDDING_MODEL, EMBEDDING_CATALOG } from "../packages/providers/src";

type Service = {
  image: string;
  profiles?: string[];
  command?: string;
  networks: string[] | Record<string, { aliases?: string[] } | null>;
};
const compose = Bun.YAML.parse(readFileSync(join(import.meta.dir, "../docker-compose.yml"), "utf8")) as {
  services: Record<string, Service>;
};
const fast = compose.services["embeddings-fast"] as Service;
const flag = (name: string) => new RegExp(`--${name} (\\S+)`).exec(fast.command ?? "")?.[1];

describe("the embeddings-fast profile (ADR 0167, addendum 2026-12-22)", () => {
  test("serves the app's default model under its own name: the app refuses another model's vectors", () => {
    expect(flag("alias")).toBe(DEFAULT_OPENAI_EMBEDDING_MODEL);
    expect(EMBEDDING_CATALOG[DEFAULT_OPENAI_EMBEDDING_MODEL]).toBeDefined();
    // Qwen3-Embedding's vector is its last token's, whatever the file's metadata says.
    expect(flag("pooling")).toBe("last");
  });

  test("answers at the address the embeddings profile does, so only COMPOSE_PROFILES changes", () => {
    expect(fast.networks).toEqual({ embeddings: { aliases: ["embeddings"] } });
    expect(compose.services.embeddings?.networks).toEqual(["embeddings"]);
    expect([fast.profiles, compose.services.embeddings?.profiles]).toEqual([["embeddings-fast"], ["embeddings"]]);
  });

  test("the image and the model's file are pinned", () => {
    expect(fast.image).toMatch(/@sha256:[0-9a-f]{64}$/);
    expect(flag("model-url")).toMatch(
      /^https:\/\/huggingface\.co\/Qwen\/[\w.-]+\/resolve\/[0-9a-f]{40}\/[\w.-]+\.gguf$/,
    );
  });

  test("a text as long as the app sends fits in one pass: llama.cpp refuses what doesn't", () => {
    for (const name of ["ctx-size", "batch-size", "ubatch-size"]) {
      expect(Number(flag(name))).toBeGreaterThanOrEqual(8_000);
    }
  });
});
