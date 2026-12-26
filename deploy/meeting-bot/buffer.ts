/** Pull delivery shares one byte budget across the active call and finished calls awaiting acknowledgements. */
export const MAX_SESSION_BUFFER_BYTES = 64 * 1024 * 1024;

export interface BufferedEvent {
  seq: number;
  at: string;
  kind: string;
  [key: string]: unknown;
}
export interface BufferedAudio {
  bytes: Uint8Array;
  contentType: string;
}
interface Entry {
  event: BufferedEvent;
  audio?: BufferedAudio;
  size: number;
  evict: () => void;
}

export class BufferBudget {
  private entries = new Set<Entry>();
  bytes = 0;
  constructor(readonly limit = MAX_SESSION_BUFFER_BYTES) {}
  add(entry: Entry) {
    if (entry.size > this.limit) return false;
    while (this.bytes + entry.size > this.limit) {
      const first = this.entries.values().next().value;
      if (!first) return false;
      first.evict();
    }
    this.entries.add(entry);
    this.bytes += entry.size;
    return true;
  }
  release(entry: Entry) {
    if (this.entries.delete(entry)) this.bytes -= entry.size;
  }
}

export class SessionBuffer {
  private entries = new Map<number, Entry>();
  private totalAudioBytes = 0;
  private nextSeq = 0;
  private waiters = new Set<() => void>();
  constructor(
    private readonly maxAudioBytes = MAX_SESSION_BUFFER_BYTES,
    private readonly budget = new BufferBudget(),
  ) {}
  get lastSeq() {
    return this.nextSeq;
  }
  get audioBytesBuffered() {
    return this.totalAudioBytes;
  }

  push(event: Omit<BufferedEvent, "seq" | "at"> & { kind: string }, audio?: BufferedAudio) {
    const seq = ++this.nextSeq;
    const complete = { ...event, seq, at: new Date().toISOString() };
    const length = audio?.bytes.byteLength ?? 0;
    const size = Buffer.byteLength(JSON.stringify(complete)) + length + Buffer.byteLength(audio?.contentType ?? "");
    if (length > this.maxAudioBytes || size > this.budget.limit) return seq;
    for (const entry of this.entries.values()) {
      if (this.totalAudioBytes + length <= this.maxAudioBytes) break;
      if (entry.audio) entry.evict();
    }
    const entry: Entry = {
      event: complete,
      audio,
      size,
      evict: () => {
        if (!this.entries.delete(seq)) return;
        this.totalAudioBytes -= length;
        this.budget.release(entry);
      },
    };
    if (this.budget.add(entry)) {
      this.entries.set(seq, entry);
      this.totalAudioBytes += length;
      for (const wake of this.waiters) wake();
    }
    return seq;
  }
  eventsAfter(afterSeq: number): BufferedEvent[] {
    return Array.from(this.entries.values(), (e) => e.event).filter((e) => e.seq > afterSeq);
  }
  async waitForEvents(afterSeq: number, waitMs: number): Promise<BufferedEvent[]> {
    const existing = this.eventsAfter(afterSeq);
    if (existing.length || waitMs <= 0) return existing;
    await new Promise<void>((resolve) => {
      const wake = () => {
        clearTimeout(timer);
        this.waiters.delete(wake);
        resolve();
      };
      const timer = setTimeout(wake, waitMs);
      this.waiters.add(wake);
    });
    return this.eventsAfter(afterSeq);
  }
  getAudio(seq: number): BufferedAudio | null {
    return this.entries.get(seq)?.audio ?? null;
  }
  ack(seq: number) {
    for (const [id, entry] of this.entries) {
      if (id > seq) break;
      entry.evict();
    }
  }
  clear() {
    this.ack(this.lastSeq);
    for (const wake of this.waiters) wake();
  }
}
