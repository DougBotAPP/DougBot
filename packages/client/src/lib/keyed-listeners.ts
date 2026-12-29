type Listener = () => void;

/** A callback runs once per signal but each subscription owns its own stop. */
export function createSignal() {
  const readers = new Map<Listener, number>();
  return {
    get size() {
      return readers.size;
    },
    notify() {
      for (const read of readers.keys()) read();
    },
    notifySnapshot() {
      if (readers.size === 1) return readers.keys().next().value?.();
      for (const read of [...readers.keys()]) read();
    },
    subscribe(read: Listener) {
      readers.set(read, (readers.get(read) ?? 0) + 1);
      let active = true;
      return () => {
        if (!active) return;
        active = false;
        const remaining = (readers.get(read) ?? 1) - 1;
        if (remaining) readers.set(read, remaining);
        else readers.delete(read);
      };
    },
  };
}

/** One upstream subscription per key, retained until the last local reader leaves. */
export function keyedListeners<K>() {
  type Group = { signal: ReturnType<typeof createSignal>; stop?: Listener | undefined };
  type Connect = (key: K, read: Listener) => Listener;
  const groups = new Map<K, Group>();
  let connect: Connect | undefined;
  function bind(key: K, group: Group) {
    const source = connect;
    const previous = group.stop;
    let active = true;
    let release: Listener | undefined;
    // Both connect and stop may synchronously notify, detach or replace this source.
    group.stop = () => {
      active = false;
      release?.();
    };
    previous?.();
    if (!source || !active) return;
    release = source(key, () => {
      if (active) group.signal.notifySnapshot();
    });
    if (!active) release();
  }
  return {
    notify(key: K) {
      groups.get(key)?.signal.notifySnapshot();
    },
    keys: () => groups.keys(),
    get size() {
      return groups.size;
    },
    notifyAll() {
      for (const group of [...groups.values()]) group.signal.notifySnapshot();
    },
    attach(next: Connect | undefined) {
      connect = next;
      for (const [key, group] of [...groups]) {
        if (connect !== next) break;
        if (groups.get(key) === group) bind(key, group);
      }
    },
    subscribe(key: K, read: Listener) {
      const current = groups.get(key);
      const group: Group = current ?? { signal: createSignal() };
      const remove = group.signal.subscribe(read);
      if (!current) {
        groups.set(key, group);
        bind(key, group);
      }
      return () => {
        remove();
        if (!group.signal.size && groups.get(key) === group) {
          groups.delete(key);
          group.stop?.();
        }
      };
    },
  };
}
