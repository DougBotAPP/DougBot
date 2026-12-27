/** Keep all writes, interactions, unknown actions and dependent reads behind barriers. */
export function readWaves(steps: readonly { id: string; tool?: string; read: boolean; dependsOn: string[] }[]) {
  const waves: number[][] = [];
  let wave: number[] = [];
  const parallel = new Set(["web_fetch", "web_search", "web_map", "list_issues", "read_wiki_page", "search_wiki"]);
  for (const [index, step] of steps.entries()) {
    if (!step.read || !step.tool || !parallel.has(step.tool)) {
      wave = [];
      continue;
    }
    if (wave.some((n) => step.dependsOn.includes(steps[n]?.id ?? ""))) wave = [];
    if (!wave.length) waves.push(wave);
    wave.push(index);
  }
  return waves.filter((w) => w.length > 1);
}

/** Interleave sources in a batch of independent reads so a busy service does not occupy
 * every slot ahead of the others. Caller absorbs the results in transcript order. */
export async function scheduleReads<T, R>(
  items: readonly T[],
  limit: number,
  source: (item: T) => string,
  run: (item: T) => Promise<R>,
): Promise<R[]> {
  const counts = new Map<string, number>();
  const queue = items.map((item, index) => {
    const key = source(item);
    const round = counts.get(key) ?? 0;
    counts.set(key, round + 1);
    return { item, index, round };
  });
  if (queue.length > limit) queue.sort((a, b) => a.round - b.round);
  const results = new Array<R>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(Math.max(1, limit), items.length) }, async () => {
      for (;;) {
        const entry = queue[next++];
        if (!entry) return;
        results[entry.index] = await run(entry.item);
      }
    }),
  );
  return results;
}
