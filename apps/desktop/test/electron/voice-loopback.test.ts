import { expect, test } from "bun:test";
import { echoSafe } from "@dougbot/client/browser/voice/leg-house";

test("a negotiated voice track needs a working transport before it replaces direct audio", async () => {
  const prior = Object.getOwnPropertyDescriptor(globalThis, "RTCPeerConnection");
  const source = { getAudioTracks: () => [] } as unknown as MediaStream;
  const remote = {} as MediaStream;
  let closed = 0;
  try {
    for (const state of ["connected", "failed", "connecting"]) {
      class Peer {
        connectionState = state;
        ontrack?: (e: { streams: MediaStream[] }) => void;
        createOffer() {}
        createAnswer() {}
        setLocalDescription() {}
        setRemoteDescription() {
          this.ontrack?.({ streams: [remote] });
        }
        close() {
          closed++;
        }
      }
      Object.defineProperty(globalThis, "RTCPeerConnection", { configurable: true, value: Peer });
      const result = await echoSafe(source);
      expect(result.stream).toBe(state === "connected" ? remote : source);
      expect(closed).toBe(state === "connected" ? 0 : 2);
      result.close();
      expect(closed).toBe(2);
      closed = 0;
    }
  } finally {
    if (prior) Object.defineProperty(globalThis, "RTCPeerConnection", prior);
    else Reflect.deleteProperty(globalThis, "RTCPeerConnection");
  }
});
