import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useApi } from "../api/context";
import type { ScrollTest } from "./types";

export const scrollTestKeys = {
  file: (orgId: string, artifactId: string) => ["org", orgId, "scroll-tests", "file", artifactId] as const,
  results: (orgId: string, testId: string) => ["org", orgId, "scroll-tests", "results", testId] as const,
};

/** While a link is out, its answers are asked for again this often. */
export const SCROLL_TEST_POLL_MS = 20_000;

/** The person's own links of a file. */
export function useScrollTests(orgId: string, artifactId: string | null, on = true) {
  const api = useApi();
  return useQuery({
    queryKey: scrollTestKeys.file(orgId, artifactId ?? ""),
    queryFn: () => api.scrollTests.list(orgId, artifactId ?? ""),
    enabled: on && Boolean(artifactId),
    refetchInterval: (q) => (q.state.data?.some((t) => t.url) ? SCROLL_TEST_POLL_MS : false),
  });
}

/** One link's counts and every answer as written. */
export function useScrollTestResults(orgId: string, testId: string | null) {
  const api = useApi();
  return useQuery({
    queryKey: scrollTestKeys.results(orgId, testId ?? ""),
    queryFn: () => api.scrollTests.results(orgId, testId ?? ""),
    enabled: Boolean(testId),
    refetchInterval: (q) => (q.state.data?.test.url ? SCROLL_TEST_POLL_MS : false),
  });
}

function upsert(list: ScrollTest[] | undefined, test: ScrollTest): ScrollTest[] {
  const rest = (list ?? []).filter((t) => t.id !== test.id);
  return [test, ...rest].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/** Makes a link: only by this press. Nothing is sent to anyone. Errors are the caller's to say. */
export function useCreateScrollTest(orgId: string, artifactId: string) {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: { caption?: string | null; offer: string }) => api.scrollTests.create(orgId, artifactId, input),
    meta: { silent: true },
    onSuccess: (test) =>
      qc.setQueryData<ScrollTest[]>(scrollTestKeys.file(orgId, artifactId), (list) => upsert(list, test)),
  });
}

/** Revokes a link for good: it opens nothing from now on, and its answers stay. */
export function useRevokeScrollTest(orgId: string, artifactId: string) {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (testId: string) => api.scrollTests.revoke(orgId, testId),
    meta: { silent: true },
    onSuccess: (test) => {
      qc.setQueryData<ScrollTest[]>(scrollTestKeys.file(orgId, artifactId), (list) => upsert(list, test));
      void qc.invalidateQueries({ queryKey: scrollTestKeys.results(orgId, test.id) });
    },
  });
}
