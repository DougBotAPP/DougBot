import { expect, test } from "bun:test";
import { keys, type Message } from "@dougbot/client";
import { QueryClient } from "@tanstack/react-query";
import { prefetchLinkedDm } from "@/lib/early-dm";
import { ADA_ID, createFakeApi, ORG_ID, seedDm, seedState } from "./fake-api";

for (const kind of ["agent", "person"] as const) {
  test(`boot prefetch for a known ${kind} DM joins the first page and keeps messages that arrive during the read`, async () => {
    const state = seedState();
    const id = kind === "agent" ? ADA_ID : "u-walter";
    const channelId = seedDm(state, { type: kind, id });
    const api = createFakeApi(state);
    const queryClient = new QueryClient();
    const ctx = { queryClient, api };
    const path = `/org/${ORG_ID}/dm/${kind}/${id}`;
    const key = keys.messages(ORG_ID, channelId);
    let requests = 0;
    const messages = api.chat.messages;
    api.chat.messages = (...args) => {
      requests++;
      expect(args[2]?.limit).toBe(100);
      expect(args[2]?.onCards).toBeFunction();
      return messages(...args);
    };
    expect(prefetchLinkedDm(ctx, ORG_ID, path)).toBeUndefined();
    queryClient.setQueryData(keys.dms(ORG_ID), state.dms);
    expect(prefetchLinkedDm(ctx, ORG_ID, path.replace(ORG_ID, "another"))).toBeUndefined();
    expect(prefetchLinkedDm(ctx, ORG_ID, `${path}/unknown`)).toBeUndefined();
    expect(prefetchLinkedDm(ctx, ORG_ID, path.replace(kind, "missing"))).toBeUndefined();
    expect(requests).toBe(0);
    const first = prefetchLinkedDm(ctx, ORG_ID, path);
    expect(prefetchLinkedDm(ctx, ORG_ID, path)).toBeUndefined();
    const row = state.messages.find((m) => m.channelId === channelId);
    if (!row) throw new Error("Missing DM");
    queryClient.setQueryData<Message[]>(key, [
      { ...row, id: "live" },
      { ...row, id: "pending", local: "pending", clientId: "outgoing" },
    ]);
    await first;
    expect(
      queryClient
        .getQueryData<Message[]>(key)
        ?.map((m) => m.id)
        .sort(),
    ).toEqual([row.id, "live", "pending"].sort());
    expect(prefetchLinkedDm(ctx, ORG_ID, path)).toBeUndefined();
    expect(requests).toBe(1);
    queryClient.clear();
  });
}
