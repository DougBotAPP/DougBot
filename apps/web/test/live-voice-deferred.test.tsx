import { expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";
import { array, bool, forAll, tuple } from "@dougbot/ui/testing/property";
import { act, render } from "@testing-library/react";
import { DeferredLiveVoiceProvider } from "../src/live-voice/DeferredLiveVoiceProvider";
import { type LiveVoiceApi, useLiveVoiceActions } from "../src/live-voice/live-voice-context";

setupDom();

function api(over: Partial<LiveVoiceApi>): LiveVoiceApi {
  return {
    available: false,
    known: false,
    room: null,
    roomChannel: null,
    agentCall: null,
    startRoom: () => {},
    callAgent: () => {},
    callAgentOr: () => {},
    listen: () => {},
    preview: {
      subscribe: () => () => {},
      getState: () => ({ key: null, phase: "idle", error: null }),
      fellBack: () => null,
      isOn: () => false,
      toggle: () => {},
      stop: () => {},
    },
    ...over,
  };
}

test("ab695ac1cf: queued calls wait through unknown updates and use only the first known availability", () => {
  forAll(
    tuple(array(bool), bool),
    ([unknown, available]) => {
      let live: LiveVoiceApi | null = null;
      let sync: (api: LiveVoiceApi) => void = () => {
        throw new Error("not mounted");
      };
      function Probe() {
        live = useLiveVoiceActions();
        return null;
      }
      function Bridge({ onSync }: { onSync: typeof sync }) {
        sync = onSync;
        return null;
      }
      const page = render(
        <DeferredLiveVoiceProvider Bridge={Bridge}>
          <Probe />
        </DeferredLiveVoiceProvider>,
      );
      try {
        const results: string[] = [];
        const calls: string[] = [];
        const push = (available: boolean, known = false) =>
          act(() => sync(api({ available, known, callAgent: (agent) => results.push(agent) })));
        const ask = (id: string) => {
          if (!live) throw new Error("missing provider");
          calls.push(id);
          live.callAgentOr(id, "dm", () => results.push("no key"));
        };
        act(() => ask("first"));
        for (const [i, status] of unknown.entries()) {
          push(status);
          act(() => ask(String(i)));
        }
        expect(results).toEqual([]);
        push(available, true);
        expect(results).toEqual(available ? calls : calls.map(() => "no key"));
        push(!available, true);
        expect(results).toHaveLength(calls.length);
      } finally {
        page.unmount();
      }
    },
    { runs: 50 },
  );
});
