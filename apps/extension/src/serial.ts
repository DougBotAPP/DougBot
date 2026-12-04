/**
 * Serial async queue: each task chains onto the previous one so storage writes, debugger transitions,
 * and tab-group updates execute strictly in order, and a failure never breaks subsequent tasks.
 */
export function serialQueue() {
  let queue: Promise<unknown> = Promise.resolve();
  return <T>(run: () => Promise<T>): Promise<T> => {
    const next = queue.then(run, run);
    queue = next.catch(() => undefined);
    return next;
  };
}
