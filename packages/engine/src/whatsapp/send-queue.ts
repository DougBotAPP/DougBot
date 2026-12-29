/**
 * Sends of one key (a number, a conversation) leave one at a time, in order, with a pause between automated sends:
 * a burst at machine speed is what gets a number blocked by WhatsApp. Human-initiated sends in the app pass
 * `humanSendGap` (0 ms) while still sharing the same per-chat FIFO lane so message order is always preserved. Keys
 * do not wait for each other, and a send that fails fails alone. In memory, for one process.
 */

/** Keys with something on its way at once; one more waits for a key to finish, its own order kept. */
const MAX_KEYS = 500;

function defaultGapMs(): number {
  return process.env.NODE_ENV === "test" ? 0 : 1000 + Math.random() * 800;
}

/** Zero trailing pause for human-initiated sends from the app (already human-paced and rate-limited at 30/min). */
export function humanSendGap(): number {
  return 0;
}

export interface WhatsAppSendQueue {
  /** Resolves or rejects as `task` does, once its turn comes. `gapMs`: the pause after it. */
  enqueue<T>(key: string, task: () => Promise<T>, gapMs?: () => number): Promise<T>;
  /** Keys with something on its way, its pause included. */
  readonly size: number;
}

export function createWhatsAppSendQueue(gapMs: () => number = defaultGapMs): WhatsAppSendQueue {
  /** Each key's last turn: settles, never rejects, after that send and its pause. */
  const lanes = new Map<string, Promise<void>>();
  // Two stacks form a FIFO of distinct waiting keys. A repeat send joins its
  // existing promise chain, even while that key is still waiting for a slot.
  let incoming: (() => void)[] = [];
  let ready: (() => void)[] = [];
  function admit(key: string, turn: () => Promise<void>): void {
    const previous =
      lanes.get(key) ??
      (lanes.size < MAX_KEYS ? Promise.resolve() : new Promise<void>((start) => incoming.push(start)));
    const lane = previous.then(turn).then(() => {
      if (lanes.get(key) !== lane) return;
      lanes.delete(key);
      if (!ready.length && incoming.length) {
        ready = incoming.reverse();
        incoming = [];
      }
      ready.pop()?.();
    });
    lanes.set(key, lane);
  }

  return {
    enqueue<T>(key: string, task: () => Promise<T>, gap: () => number = gapMs): Promise<T> {
      return new Promise<T>((resolve, reject) => {
        admit(key, async () => {
          try {
            resolve(await task());
          } catch (error) {
            reject(error);
          }
          let pause = 0;
          try {
            pause = gap();
          } catch {
            // No pause told: the next send must still leave.
          }
          if (pause > 0) await new Promise<void>((done) => setTimeout(done, pause));
        });
      });
    },
    get size() {
      return Math.min(lanes.size, MAX_KEYS);
    },
  };
}

const shared = createWhatsAppSendQueue();

/** A send through this process's own queue. */
export function enqueueWhatsAppSend<T>(key: string, task: () => Promise<T>, gapMs?: () => number): Promise<T> {
  return shared.enqueue(key, task, gapMs);
}
