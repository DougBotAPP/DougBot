/** Per key, run immediately and once more per gap with all the distinct changes since the last read. */
export function pacer(gapMs: number) {
  type Changes = Set<string | undefined>;
  const gaps = new Map<string, Changes>();
  const flush = (key: string, run: (ids: ReadonlySet<string | undefined>) => void, ids: Changes) => {
    const pending: Changes = new Set();
    gaps.set(key, pending);
    setTimeout(() => {
      gaps.delete(key);
      if (pending.size) flush(key, run, pending);
    }, gapMs);
    run(ids);
  };
  return (key: string, run: (ids: ReadonlySet<string | undefined>) => void, id?: string) => {
    const pending = gaps.get(key);
    if (pending) pending.add(id);
    else flush(key, run, new Set([id]));
  };
}
