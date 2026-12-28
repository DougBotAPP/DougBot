interface QueueEntry {
  run: () => Promise<unknown>;
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
}

/**
 * Serial async queue: each task runs strictly after the previous one settles so storage writes,
 * debugger transitions, and tab-group updates execute in order, a failure never breaks subsequent
 * tasks, and settled results are released immediately instead of retained on a promise chain.
 */
export function serialQueue() {
  const pending: (QueueEntry | undefined)[] = [];
  let head = 0;
  let running = false;

  const drain = async () => {
    while (head < pending.length) {
      const entry = pending[head];
      pending[head] = undefined;
      head += 1;
      if (head === pending.length) {
        pending.length = 0;
        head = 0;
      } else if (head >= 64 && head * 2 >= pending.length) {
        pending.splice(0, head);
        head = 0;
      }
      if (!entry) continue;
      try {
        entry.resolve(await entry.run());
      } catch (err) {
        entry.reject(err);
      }
    }
    running = false;
  };

  return <T>(run: () => Promise<T>): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      pending.push({
        run,
        resolve: resolve as (value: unknown) => void,
        reject,
      });
      if (!running) {
        running = true;
        queueMicrotask(() => {
          void drain();
        });
      }
    });
}
