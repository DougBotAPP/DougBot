import { expect, test } from "bun:test";
import { type ApiClient, type LiveRef, type Message, postMessageMutation, sendHelpers } from "@dougbot/client";
import { localMeta } from "@dougbot/client/lib/reply";
import { forAll, pick, tuple } from "@dougbot/ui/testing/property";
import { MutationObserver, QueryClient } from "@tanstack/react-query";
import { takeLiveQuote, talkKey, talkQuotes } from "../../src/features/live-files/talk/store";

const samples: LiveRef[] = [
  { artifactId: "f1", kind: "slides", title: "Lab", selection: { label: "Slide 3", slide: "s3" } },
  { artifactId: "f2", kind: "canvas", title: "Lab", selection: { label: "Comment", point: { x: -2, y: 35 } } },
  { artifactId: "f3", kind: "document", title: "Words", selection: { label: "Quote", text: "Ação", block: "b" } },
  {
    artifactId: "f4",
    kind: "spreadsheet",
    title: "Costs",
    selection: { label: "Costs!A1", sheet: "costs", range: "A1" },
  },
];
const key = talkKey("org", "me", "chat", "root");

test("quotes stay with one user, organization, channel and root even for delimiter-like ids", () => {
  const id = pick(["", "1", "a:b", "b:c", "a", "b", "a,b", "😀", "__proto__"]);
  forAll(tuple(id, id, id, id, pick(samples)), ([org, me, channel, root, ref]) => {
    const here = talkKey(org, me, channel, root);
    const shown = { ...ref };
    talkQuotes.set(here, shown);
    for (const other of [
      talkKey(`${org}!`, me, channel, root),
      talkKey(org, `${me}!`, channel, root),
      talkKey(org, me, `${channel}!`, root),
      talkKey(org, me, channel, `${root}!`),
      talkKey(org, null, channel, root),
      talkKey(org, me, channel, null),
    ]) {
      expect(talkQuotes.get(other)).toBeNull();
      expect(takeLiveQuote(other, shown)).toBeUndefined();
    }
    const replacement = { ...shown };
    talkQuotes.set(here, replacement);
    expect(takeLiveQuote(here, shown)).toBeUndefined();
    expect(talkQuotes.get(here)).toBe(replacement);
    expect(talkQuotes.take(here, replacement)).toBe(true);
    expect(takeLiveQuote(here, replacement)).toBeUndefined();
  });
});

test("ADR 0199: the selected part reaches the outgoing request once, survives retry and keeps reply, attachments and media", async () => {
  const qc = new QueryClient({ defaultOptions: { mutations: { gcTime: 0 }, queries: { gcTime: Infinity } } });
  const sent: Parameters<ApiClient["chat"]["post"]>[2][] = [];
  const msg: Message = {
    id: "target",
    author: { type: "person", id: "person" },
    channelId: "chat",
    threadId: "root",
    body: "answer",
    createdAt: new Date(0).toISOString(),
    mentionedAgentIds: [],
    agentRunId: null,
  };
  const post: ApiClient["chat"]["post"] = async (_org, _channel, input) => {
    sent.push(input);
    return { ...msg, id: `returned-${sent.length}`, clientId: input.clientId ?? "client" };
  };
  const mutation = new MutationObserver(
    qc,
    postMessageMutation({ chat: { post } } as ApiClient, qc, "org", "chat", { me: { id: "me" } }),
  );
  let done: Promise<Message> | undefined;
  let optimistic: Message = msg;
  const helpers = sendHelpers({
    mutate: (input: Parameters<typeof mutation.mutate>[0]) => {
      optimistic = { ...msg, ...input } as Message;
      done = mutation.mutate(input);
    },
  } as Parameters<typeof sendHelpers>[0]);
  try {
    for (const ref of samples)
      for (const mode of ["plain", "reply", "files", "gif", "sticker", "now"]) {
        const reply = mode === "reply" || mode === "files";
        const files = mode === "files" ? [{ id: "attachment", version: 1 }] : [];
        const media =
          mode === "gif"
            ? { kind: "gif", id: "clip" }
            : mode === "sticker"
              ? { kind: "sticker", agentId: "agent", mood: "wow" }
              : undefined;
        const base = reply ? localMeta(msg, "Ada", files) : undefined;
        talkQuotes.set(key, ref);
        const meta = takeLiveQuote(key, ref, base);
        expect(meta?.liveRef).toBe(ref);
        expect(takeLiveQuote(key, ref, base)).toBe(base);
        helpers.send(media ? "" : "hello", "root", {
          ...meta,
          ...(media ? { media } : {}),
          ...(mode === "now" ? { steer: "now" } : {}),
        });
        await done;
        const input = sent.at(-1);
        expect(input?.liveRef).toEqual({ artifactId: ref.artifactId, selection: ref.selection });
        expect(input?.threadId).toBe("root");
        expect(input?.replyTo).toBe(reply ? "target" : undefined);
        expect(input?.attachments).toEqual(files.length ? ["attachment"] : undefined);
        expect(input?.media).toEqual(media);
        expect(input?.steer).toBe(mode === "now" ? "now" : undefined);
        const next = { ...ref, title: "New" };
        talkQuotes.set(key, next);
        helpers.retry(optimistic);
        await done;
        expect(sent.at(-1)?.liveRef).toEqual(input?.liveRef);
        expect(sent.at(-1)?.clientId).toBe(input?.clientId);
        expect(talkQuotes.get(key)).toBe(next);
      }
    expect(sent).toHaveLength(48);
  } finally {
    talkQuotes.set(key, null);
    qc.clear();
  }
});
