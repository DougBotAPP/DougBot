import { expect, test } from "bun:test";
import { resources } from "@dougbot/i18n";
import { MutationObserver, QueryClient } from "@tanstack/react-query";
import i18next from "i18next";
import { postMessageMutation, sendHelpers } from "../src/api/queries";
import type { Agent, Message } from "../src/api/types";
import type { ApiClient } from "../src/index";
import { busySend, busyTargets } from "../src/lib/busy-send";

const agents = new Map<string, Pick<Agent, "busyMessageMode" | "canTalk">>([
  ["a", { busyMessageMode: null }],
  ["b", { busyMessageMode: "steer" }],
  ["c", { busyMessageMode: "queue" }],
  ["d", { canTalk: false }],
]);
const run = { agentId: "a", status: "running" } as const;

test("defaults come from each agent, then the workspace, then steer. Inactive work offers no menu", () => {
  expect(busyTargets([run], agents, undefined, () => true)[0]?.mode).toBe("steer");
  expect(busyTargets([run, { ...run, agentId: "b" }], agents, "queue", () => true).map((r) => r.mode)).toEqual([
    "queue",
    "steer",
  ]);
  expect(busyTargets([{ ...run, agentId: "c" }], agents, "steer", () => true)[0]?.mode).toBe("queue");
  expect(
    busyTargets(
      [
        { ...run, provisional: true },
        { ...run, stopping: true },
        { ...run, status: "queued" },
        { ...run, status: "waiting_approval" },
        { ...run, agentId: "d" },
      ],
      agents,
      "queue",
      () => true,
    ),
  ).toEqual([]);
});

test("shared channels describe the addressed work, including a quote overridden by an @mention", async () => {
  const local = i18next.createInstance();
  await local.init({ lng: "pt-BR", resources });
  const targets = busyTargets([run, { ...run, agentId: "b" }], agents, "queue", (r) => r.agentId === "b");
  expect(busySend(local.t, targets, [])).toMatchObject({ mode: "mixed", now: null });
  expect(busySend(local.t, targets, [], "a")).toMatchObject({ label: "Enviar depois", now: null });
  expect(busySend(local.t, targets, ["b"], "a")).toMatchObject({ label: "Adicionar agora", now: "Parar e enviar" });
  expect(busySend(local.t, targets, ["c"])).toBeUndefined();
  expect(busySend(local.t, [], [])).toBeUndefined();
  await local.changeLanguage("en");
  expect(busySend(local.t, targets, ["b"])).toMatchObject({ label: "Add now", now: "Stop and send" });
});

test("posting and retry preserve a file, quote, thread and delivery, without repeating an interrupt", async () => {
  const posted: Parameters<ApiClient["chat"]["post"]>[2][] = [];
  const api = {
    chat: {
      post: async (_org: string, _channel: string, input: (typeof posted)[number]) => {
        posted.push(input);
        throw new Error("refused");
      },
    },
  } as unknown as ApiClient;
  const qc = new QueryClient();
  const copies: Message[] = [];
  const observer = new MutationObserver(
    qc,
    postMessageMutation(api, qc, "org", "channel", {
      me: { id: "me" },
      onOptimistic: (local) => copies.push(local),
    }),
  );
  let pending: Promise<unknown> | undefined;
  const { send, retry } = sendHelpers({
    mutate: (input) => {
      pending = observer.mutate(input).catch(() => undefined);
    },
  } as Parameters<typeof sendHelpers>[0]);
  const meta = { replyTo: { messageId: "q", excerpt: "quoted" }, artifacts: [{ id: "f", version: 1, title: "file" }] };
  for (const steer of ["steer", "queue", "now"] as const) {
    send("draft", "thread", meta, { steer });
    await pending;
    const local = copies.at(-1);
    if (!local) throw new Error("No optimistic copy");
    expect(posted.at(-1)).toMatchObject({ steer, body: "draft", threadId: "thread", replyTo: "q", attachments: ["f"] });
    retry(local);
    await pending;
    expect(posted.at(-1)).toMatchObject({
      clientId: local.clientId,
      threadId: "thread",
      replyTo: "q",
      attachments: ["f"],
    });
    expect(posted.at(-1)?.steer).toBe(steer === "now" ? undefined : steer);
  }
  qc.clear();
});
