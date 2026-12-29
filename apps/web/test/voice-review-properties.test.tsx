import { afterEach, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { useVoiceReview } from "@dougbot/client/lib/use-voice-review";
import { act, cleanup, renderHook } from "@testing-library/react";

afterEach(cleanup);

test("only the current take can populate a review, even when the previous reader fails late", async () => {
  for (const phone of [true, false])
    for (const fails of [true, false]) {
      const requests: ReturnType<typeof Promise.withResolvers<string>>[] = [];
      const read = () => {
        const p = Promise.withResolvers<string>();
        requests.push(p);
        return p.promise;
      };
      const hook = renderHook((source: object | boolean) => useVoiceReview(source, read, ["Ayla"]), {
        initialProps: (phone ? true : {}) as object | boolean,
      });
      if (phone) hook.rerender(false);
      hook.rerender(phone ? true : {});
      expect(requests).toHaveLength(2);
      await act(async () => requests[1]?.resolve("Manda para Ayla hoje"));
      await act(async () => (fails ? requests[0]?.reject(new Error("late")) : requests[0]?.resolve("ignored")));
      expect(hook.result.current.state).toBe("ready");
      expect(hook.result.current.ok?.text).toBe("Manda para Ayla hoje");
      expect(hook.result.current.draft?.facts.some((f) => f.text === "Ayla")).toBe(true);
      hook.unmount();
    }
});

test("a retry after a failed or empty read restores the audio default and respects the conversation's text option", async () => {
  for (const initial of ["throw", "reject", "blank"]) {
    let count = 0;
    const read = () => {
      if (count++) return Promise.resolve("Olá");
      if (initial === "throw") throw new Error("failed");
      return initial === "reject" ? Promise.reject(new Error("failed")) : Promise.resolve(" ");
    };
    const hook = renderHook(({ open, allow }) => useVoiceReview(open, read, undefined, allow), {
      initialProps: { open: true, allow: true },
    });
    await act(async () => {});
    expect(hook.result.current.ok).toBeNull();
    expect(hook.result.current.nothing).toBe(initial === "blank");
    expect(hook.result.current.state).toBe(initial === "blank" ? "ready" : "failed");
    await act(async () => hook.result.current.retry());
    expect(hook.result.current.ok?.text).toBe("Olá");
    await act(async () => hook.result.current.setSend("text"));
    expect(hook.result.current.send).toBe("text");
    hook.rerender({ open: true, allow: false });
    expect(hook.result.current.send).toBe("audio");
    expect(count).toBe(2);
    hook.rerender({ open: false, allow: true });
    expect(hook.result.current.ok).toBeNull();
    await act(async () => hook.rerender({ open: true, allow: true }));
    expect(hook.result.current.send).toBe("audio");
    expect(count).toBe(3);
    hook.unmount();
  }
});
