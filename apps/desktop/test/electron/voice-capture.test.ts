import { expect, test } from "bun:test";
import { runInNewContext } from "node:vm";
import { CAPTURE_WORKLET } from "@dougbot/client/browser/voice/leg-house";

test("the pointer delivers each 20 ms of mic audio without changing samples or ordinary calls", () => {
  for (const rate of [16000, 24000]) {
    const capture = (prioritizeMic?: boolean) => {
      const blocks: Buffer[] = [];
      type Worklet = { process(inputs: Float32Array[][]): boolean };
      let processor: Worklet | undefined;
      runInNewContext(CAPTURE_WORKLET, {
        sampleRate: 48000,
        AudioWorkletProcessor: class {
          port = { postMessage: (bytes: ArrayBuffer) => blocks.push(Buffer.from(bytes)) };
        },
        registerProcessor: (name: string, Capture: new (options: unknown) => Worklet) => {
          expect(name).toBe("dougbot-pcm");
          processor = new Capture({ processorOptions: { rate, prioritizeMic } });
        },
      });
      // Browser render quanta straddle the 20 ms frame boundary.
      for (let i = 0; i < 15; i++) {
        processor?.process([[new Float32Array(128).fill((i - 7) / 8)]]);
        if (i === 7) expect(blocks).toHaveLength(prioritizeMic ? 1 : 0);
      }
      expect(blocks).toHaveLength(prioritizeMic ? 2 : 1);
      expect(blocks[0]?.length).toBe(rate * (prioritizeMic ? 0.04 : 0.08));
      return Buffer.concat(blocks);
    };
    expect(capture(true)).toEqual(capture());
  }
});
