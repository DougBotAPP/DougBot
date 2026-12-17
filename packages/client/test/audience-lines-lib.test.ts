import { describe, expect, test } from "bun:test";
import type { TFunction } from "i18next";
import { opensDetails, unavailableNotice } from "../src/lib/audience";
import { agentWorkingIn, type StreamsState } from "../src/realtime/streams";

describe("agentWorkingIn", () => {
  test("the channel of a run thinking or writing, none when idle", () => {
    const state = {
      runs: {
        r1: { agentId: "a-ada", channelId: "c-old", status: "done", text: "" },
        r2: { agentId: "a-ada", channelId: "c-launch", status: "running", text: "" },
      },
    } as unknown as StreamsState;
    expect(agentWorkingIn(state, "a-ada")).toBe("c-launch");
    expect(agentWorkingIn(state, "a-theo")).toBeNull();
  });
});

test("an agent's picture leads to its details unless it left the team or the viewer sees only its public card", () => {
  expect(opensDetails({})).toBe(true);
  expect(opensDetails({ seesDetails: true })).toBe(true);
  expect(opensDetails({ seesDetails: false })).toBe(false);
  expect(opensDetails({ former: "archived" })).toBe(false);
  expect(opensDetails(undefined)).toBe(false);
});

test("an agent that can't be called here: the person's roles call none, never a list they aren't on (doug-0201)", () => {
  const t = ((key: string) => key) as unknown as TFunction;
  expect(unavailableNotice(t)).toBe("channel.perms.agentsDenied");
});
