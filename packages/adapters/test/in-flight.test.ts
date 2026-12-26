import { describe, expect, test } from "bun:test";
import { inFlightMemory, readInFlight, startInFlight } from "../src/in-flight";

const LIST_BYTES = 16 * 1024;

interface RefEntry {
  what: string;
  runId?: string;
  since: number;
}

function refRead(entries: Map<number, RefEntry>) {
  let n = 0;
  const out: Array<{ what: string; runId?: string; since: number }> = [];
  for (const op of entries.values()) {
    const line = `${op.since}\t${op.what}\t${op.runId ?? ""}\n`;
    if (n + line.length > LIST_BYTES) break;
    n += line.length;
    let ascii = "";
    for (let i = 0; i < line.length; i++) {
      const c = line.charCodeAt(i);
      ascii += c < 128 ? line[i] : "?";
    }
    const [since = "", what = "", runId = ""] = ascii.slice(0, -1).split("\t");
    out.push({ what, since: Number(since), ...(runId ? { runId } : {}) });
  }
  return out;
}

describe("in-flight shared memory buffer", () => {
  test("LIFO, FIFO, mid-delete, double-done, whitespace and non-ASCII parity", () => {
    const d1 = startInFlight("job\t agent.run\nnow", "r1");
    const d2 = startInFlight("tool ação_ç", "r2");
    const d3 = startInFlight("tool plain", null);
    expect(readInFlight(inFlightMemory).running.map((o) => [o.what, o.runId])).toEqual([
      ["job agent.run now", "r1"],
      ["tool a??o_?", "r2"],
      ["tool plain", undefined],
    ]);
    // Mid-delete
    d2();
    expect(readInFlight(inFlightMemory).running.map((o) => o.what)).toEqual(["job agent.run now", "tool plain"]);
    // Double-done is a safe no-op
    d2();
    expect(readInFlight(inFlightMemory).running.map((o) => o.what)).toEqual(["job agent.run now", "tool plain"]);
    // LIFO tail pop
    d3();
    expect(readInFlight(inFlightMemory).running.map((o) => o.what)).toEqual(["job agent.run now"]);
    d1();
    expect(readInFlight(inFlightMemory).running).toEqual([]);
  });

  test("overflow boundary: deleting blocking first-overflow entry promotes subsequent entries; deleting in-buffer repacks", () => {
    const big = "x".repeat(6000);
    const dA = startInFlight(`A ${big}`, "ra");
    const dB = startInFlight(`B ${big}`, "rb");
    // A + B ~ 12KB < 16KB
    expect(readInFlight(inFlightMemory).running.map((o) => o.runId)).toEqual(["ra", "rb"]);
    // C (6KB) overflows 16KB and blocks D (tiny)
    const dC = startInFlight(`C ${big}`, "rc");
    const dD = startInFlight("D small", "rd");
    expect(readInFlight(inFlightMemory).running.map((o) => o.runId)).toEqual(["ra", "rb"]);
    // Deleting the blocking first-overflow entry C lets D fit immediately!
    dC();
    expect(readInFlight(inFlightMemory).running.map((o) => o.runId)).toEqual(["ra", "rb", "rd"]);
    // Add another big overflow E and tiny F, then delete in-buffer A -> E and F both enter!
    const dE = startInFlight(`E ${big}`, "re");
    const dF = startInFlight("F tiny", "rf");
    expect(readInFlight(inFlightMemory).running.map((o) => o.runId)).toEqual(["ra", "rb", "rd"]);
    dA();
    expect(readInFlight(inFlightMemory).running.map((o) => o.runId)).toEqual(["rb", "rd", "re", "rf"]);
    dB();
    dD();
    dE();
    dF();
    expect(readInFlight(inFlightMemory).running).toEqual([]);
  });

  test("fuzz parity: 500 random start/end ops including >16KB overflow match reference publish() 100%", () => {
    const realNow = Date.now;
    let clock = 1_700_000_000_000;
    Date.now = () => ++clock;
    let seed = 0x51a7_9901;
    const rand = () => {
      seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
      return seed / 0x100000000;
    };
    const active: Array<{ id: number; done: () => void }> = [];
    const ref = new Map<number, RefEntry>();
    let seq = 0;
    try {
      for (let step = 0; step < 500; step++) {
        const shouldStart = active.length === 0 || (active.length < 40 && rand() < 0.58);
        if (shouldStart) {
          const id = seq++;
          const sizePick = rand();
          const pad = sizePick < 0.15 ? "z".repeat(3500) : sizePick < 0.2 ? "q".repeat(17_000) : "m".repeat(40);
          const what = `op_${id} ${sizePick < 0.3 ? "çã" : "ok"} ${pad}`;
          const runId = rand() < 0.7 ? `run-${id}` : undefined;
          const since = clock + 1;
          const done = startInFlight(what, runId);
          ref.set(id, { what: what.replace(/\s+/g, " "), ...(runId ? { runId } : {}), since });
          active.push({ id, done });
        } else {
          // Mix LIFO tail pops, FIFO head pops, and mid deletes
          const r = rand();
          const idx = r < 0.4 ? active.length - 1 : r < 0.6 ? 0 : Math.floor(rand() * active.length);
          const item = active.splice(idx, 1)[0];
          if (!item) continue;
          item.done();
          ref.delete(item.id);
        }
        expect(readInFlight(inFlightMemory).running).toEqual(refRead(ref));
      }
    } finally {
      for (const item of active) item.done();
      Date.now = realNow;
    }
    expect(readInFlight(inFlightMemory).running).toEqual([]);
  });
});
