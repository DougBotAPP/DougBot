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
  private minSeq = 1;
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
        if (seq === this.minSeq) {
          this.minSeq = this.entries.keys().next().value ?? this.nextSeq + 1;
        }
      },
    };
    if (this.budget.add(entry)) {
      if (this.entries.size === 0) this.minSeq = seq;
      this.entries.set(seq, entry);
      this.totalAudioBytes += length;
      for (const wake of this.waiters) wake();
    }
    return seq;
  }
  eventsAfter(afterSeq: number): BufferedEvent[] {
    if (this.entries.size === 0 || !(afterSeq < this.nextSeq)) return [];
    const start = Math.max(Math.floor(afterSeq) + 1, this.minSeq);
    const out: BufferedEvent[] = [];
    if (this.nextSeq - start + 1 <= this.entries.size) {
      for (let s = start; s <= this.nextSeq; s++) {
        const entry = this.entries.get(s);
        if (entry) out.push(entry.event);
      }
      return out;
    }
    for (const entry of this.entries.values()) {
      if (entry.event.seq >= start) out.push(entry.event);
    }
    return out;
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
