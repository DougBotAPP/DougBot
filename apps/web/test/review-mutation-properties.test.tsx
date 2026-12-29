import { afterEach, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import {
  type ApiClient,
  ApiProvider,
  useAddReviewNote,
  useAddVoiceReviewNote,
  useDecideVideoReview,
  useDeleteReviewNote,
  useDismissReview,
  useLinkedReviews,
  useRetryFinal,
  useReviewScenes,
  useSaveDesign,
  useSendToClient,
  useSetReviewPost,
} from "@dougbot/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";

afterEach(cleanup);

function fixture(videoReviews: Record<string, unknown>) {
  const client = { videoReviews } as unknown as ApiClient;
  const qc = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={qc}>
      <ApiProvider client={client}>{children}</ApiProvider>
    </QueryClientProvider>
  );
  return { qc, wrapper };
}

const delivery = "This server has no editor delivery";
const actions = [
  ["addNote", useAddReviewNote],
  ["addVoiceNote", useAddVoiceReviewNote],
  ["deleteNote", useDeleteReviewNote],
  ["decide", useDecideVideoReview],
  ["dismiss", useDismissReview, "Personal review history unavailable"],
  ["updateScenes", useReviewScenes, "This server has no scene review"],
  ["saveDesign", useSaveDesign, "This server has no design review"],
  ["setPost", useSetReviewPost, delivery],
  ["sendToClient", useSendToClient, delivery],
  ["retryFinal", useRetryFinal, delivery],
] as const;

for (const [method, useAction, missing] of actions) {
  test(`${method} settles this review and descendants before the exact list, even on failure`, async () => {
    for (const mode of missing ? ["ok", "error", "missing"] : ["ok", "error"]) {
      const input =
        method === "sendToClient" || method === "retryFinal"
          ? undefined
          : method === "deleteNote"
            ? "n"
            : { version: 2 };
      const response = { method };
      const calls: unknown[][] = [];
      const run = async (org: string, id: string, value: unknown) => {
        calls.push([org, id, value]);
        if (mode === "error") throw new Error("failed");
        return response;
      };
      const { wrapper, qc } = fixture(mode === "missing" ? {} : { [method]: run });
      const list = ["org", "one", "video-reviews"],
        review = [...list, "cut"];
      const affected = [review, [...review, "source", 1], [...review, "timeline", 2], list];
      const untouched = [
        [...list, "another"],
        ["org", "two", "video-reviews", "cut"],
        ["org", "one", "tasks"],
      ];
      for (const key of [...affected, ...untouched]) qc.setQueryData(key, true);
      const invalidated: unknown[] = [];
      const unsub = qc.getQueryCache().subscribe((e) => {
        if (e.type === "updated" && e.action.type === "invalidate") invalidated.push(e.query.queryKey);
      });
      const hook = renderHook(() => useAction("one", "cut"), { wrapper });
      try {
        await act(async () => {
          const answer = hook.result.current.mutateAsync(input as never);
          if (mode === "ok") expect(Object.is(await answer, response)).toBe(true);
          else await expect(answer).rejects.toThrow(mode === "missing" ? missing : "failed");
        });
        expect(calls).toEqual(mode === "missing" ? [] : [["one", "cut", input]]);
        expect(invalidated).toEqual(affected);
        for (const key of untouched) expect(qc.getQueryState(key)?.isInvalidated).toBe(false);
      } finally {
        hook.unmount();
        unsub();
        qc.clear();
      }
    }
  });
}

test("all linked cards subscribe once per message and follow the current organization's snapshot", () => {
  const { qc, wrapper } = fixture({});
  for (const org of ["one", "two"])
    qc.setQueryData(
      ["org", org, "video-reviews"],
      Array.from({ length: 50 }, (_, i) => ({ id: String(i), title: org })),
    );
  const ids = ["40", "missing", "3", "0"];
  const hook = renderHook((org: string) => useLinkedReviews(org, ids), { wrapper, initialProps: "one" });
  try {
    for (const org of ["one", "two", "one"]) {
      hook.rerender(org);
      expect(hook.result.current.map(({ id, title }) => [id, title])).toEqual(["40", "3", "0"].map((id) => [id, org]));
      for (const query of qc.getQueryCache().getAll())
        expect(query.getObserversCount()).toBe(query.queryKey[1] === org ? 1 : 0);
    }
  } finally {
    hook.unmount();
    qc.clear();
  }
});
