import { expect, test } from "bun:test";
import { inMainTimeline, keepReplies, type LiveRun, replyingUnder } from "@dougbot/client";
import { exhaust, product } from "@dougbot/ui/testing/property";
import { threadRoots } from "../../src/features/chat/logic";
import { keepRowData } from "../../src/features/chat/scroll-end";
import { message } from "./fixtures";

test("645d4105de, ad3e7c73e5: live replies under any loaded root yield to a late thread link and refresh extraData", () => {
  const flags = [false, true];
  exhaust(
    product(["person", "agent"] as const, flags, flags, flags, flags),
    ([type, held, background, provisional, reply]) => {
      const root = message({ id: "root", author: { type, id: "author" }, mentionedAgentIds: ["a,b"] });
      const roots = threadRoots([root, message({ id: "child", threadId: root.id })]);
      expect([...roots]).toEqual([root.id]);
      const live: LiveRun[] = [
        {
          agentId: "a,b",
          threadId: root.id,
          runId: "r",
          channelId: "c",
          status: "running",
          provisional,
          replyInThread: reply,
        },
      ];
      const main = live.filter((r) => inMainTimeline(r, roots));
      expect(replyingUnder(main, roots, new Map()).size).toBe(0);
      const links = new Map<string, number>();
      const project = () => replyingUnder(live, roots, links, () => !held && !background);
      const replying = project();
      const visible = reply && !provisional && !held && !background;
      expect(replying.get(root.id)).toEqual(visible ? root.mentionedAgentIds : undefined);
      const initial = { linkThreads: new Map(links), replying: keepReplies(new Map(), replying) };
      const unchanged = keepRowData(initial, { ...initial, replying: keepReplies(initial.replying, project()) });
      expect(unchanged).toBe(initial);
      links.set(root.id, 1);
      const loaded = keepRowData(initial, {
        linkThreads: new Map(links),
        replying: keepReplies(initial.replying, project()),
      });
      expect(loaded).not.toBe(initial);
      expect(loaded.replying.size).toBe(0);
    },
  );
});
