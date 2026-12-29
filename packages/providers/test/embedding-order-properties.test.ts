import { expect, test } from "bun:test";
import { createOpenAIEmbeddings, createVoyageEmbeddings, ProviderError } from "../src";

for (const kind of ["openai", "voyage"] as const) {
  test(`f92b39a66c: ${kind} associates every vector with its input across batches and rejects non-permutations`, async () => {
    let mutate = (rows: { index: number; embedding: number[] }[]) => rows;
    const fetch = (async (_: unknown, init: RequestInit) => {
      const { input } = JSON.parse(String(init.body)) as { input: string[] };
      return Response.json({
        data: mutate(input.map((word, index) => ({ index, embedding: [Number(word)] })).reverse()),
      });
    }) as unknown as typeof globalThis.fetch;
    const provider =
      kind === "voyage"
        ? createVoyageEmbeddings({ fetch })
        : createOpenAIEmbeddings({ url: "https://embeddings.example/v1", fetch });
    const read = (n: number) =>
      provider.embed(
        Array.from({ length: n }, (_, i) => String(i + 1)),
        { inputType: "document", apiKey: "" },
      );
    for (const n of [1, 2, 7, 15, 16, 17, 31, 32, 33, 200]) {
      const result = await read(n);
      expect(result.vectors.map((v) => v[0])).toEqual(Array.from({ length: n }, (_, i) => i + 1));
    }
    for (const n of [1, 3, 7, 16])
      for (let i = 0; i < n; i++) {
        for (const invalid of [-1, 0.5, n, ...(n > 1 ? [(i + 1) % n] : [])]) {
          mutate = (rows) => rows.map((r) => (r.index === i ? { ...r, index: invalid } : r));
          await expect(read(n)).rejects.toBeInstanceOf(ProviderError);
        }
      }
    for (const embedding of [[], [null], ["1"], null]) {
      mutate = (rows) => rows.map((r) => ({ ...r, embedding: embedding as unknown as number[] }));
      await expect(read(3)).rejects.toBeInstanceOf(ProviderError);
    }
  });
}
