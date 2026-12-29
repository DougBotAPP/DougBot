import {
  type DefaultError,
  type Query,
  type QueryClient,
  type QueryKey,
  type UseMutationOptions,
  type UseQueryOptions,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import type { ApiClient } from "./client";
import { useApi } from "./context";
import { mutationSession, queryEntry } from "./keys";

export function useApiQuery<T>(
  queryKey: QueryKey,
  read: (api: ApiClient) => T | Promise<T>,
  options?: Omit<UseQueryOptions<T>, "queryKey" | "queryFn">,
) {
  const api = useApi();
  return useQuery({ ...options, queryKey, queryFn: () => read(api) });
}

export function useApiMutation<T, TError = DefaultError, Variables = void, Context = unknown>(
  options: (api: ApiClient, qc: QueryClient) => UseMutationOptions<T, TError, Variables, Context>,
) {
  return useMutation(options(useApi(), useQueryClient()));
}

/** Forward the return value so a successful write waits for any refresh the caller returns. */
function changeHook(silent: boolean) {
  return function useChange<Result, Input = void>(
    change: (api: ApiClient, input: Input) => Promise<Result>,
    success: (qc: QueryClient, result: Result, input: Input) => unknown,
  ) {
    const api = useApi();
    const qc = useQueryClient();
    return useMutation({
      mutationFn: (input: Input) => change(api, input),
      onSuccess: (result, input) => success(qc, result, input),
      ...(silent && { meta: { silent: true } }),
    });
  };
}

export const useApiChange = changeHook(false);
/** The form reports its own error. */
export const useFormChange = changeHook(true);

export function useApiWrite<Result, Input = void>(
  change: (api: ApiClient, input: Input) => Promise<Result>,
  meta?: { silent: boolean },
) {
  const api = useApi();
  return useMutation({ mutationFn: (input: Input) => change(api, input), ...(meta && { meta }) });
}

/** Keep the mutation pending until the affected queries have refreshed. */
function refreshOn(when: "onSuccess" | "onSettled") {
  return function useChange<Result, Input = void>(
    queryKey: QueryKey,
    change: (api: ApiClient, input: Input) => Promise<Result>,
    meta?: { silent: boolean },
  ) {
    return useApiMutation((api: ApiClient, qc: QueryClient) => ({
      mutationFn: (input: Input) => change(api, input),
      [when]: () => qc.invalidateQueries({ queryKey }),
      ...(meta && { meta }),
    }));
  };
}

export const useRefreshOnSuccess = refreshOn("onSuccess");
export const useRefreshOnSettled = refreshOn("onSettled");

/** The form reports its own errors. A successful write refreshes its lists in the background. */
export function useSilentChange<Input, Result>(
  queryKey: QueryKey,
  change: (api: ApiClient, input: Input) => Promise<Result>,
  options?: { gcTime: number },
) {
  return useApiMutation((api: ApiClient, qc: QueryClient) => ({
    ...options,
    mutationFn: (input: Input) => change(api, input),
    meta: { silent: true },
    onSuccess: () => void qc.invalidateQueries({ queryKey }),
  }));
}

// An earlier read would erase the other previews still in flight. The last reply refreshes that query.
const pending = new WeakMap<Query, number>();
function showingPreview(query: Query) {
  return pending.get(query) === query.state.dataUpdateCount;
}
export const refreshAfterEdits = (qc: QueryClient, queryKey: QueryKey) =>
  qc.invalidateQueries({
    queryKey,
    predicate: (q) => !showingPreview(q),
  });

/** Replay overlapping previews in submission order. A newer server write supersedes the whole batch. */
export function previewEdits<Value extends object>(empty?: Value) {
  type Change = (value: Value) => Value;
  type Batch = { base: Value; edits: Set<{ apply: Change }>; waiting: number; stop: () => void };
  const batches = new WeakMap<Query, Batch>();
  return function start(qc: QueryClient, key: QueryKey, edit: Change, remember?: (value: Value) => void) {
    const query =
      queryEntry(qc, key) ??
      (empty ? qc.getQueryCache().build(qc, qc.defaultQueryOptions({ queryKey: key })) : undefined);
    const before = (query?.state.data as Value | undefined) ?? empty;
    if (!query || !before) return;
    const next = edit(before);
    if (next === before) return;
    const prior = batches.get(query);
    const begin = (): Batch => {
      prior?.stop();
      // A reset can reuse both the write count and the very same data object.
      const unsubscribe = qc.getQueryCache().subscribe((event) => {
        if (event.query !== query) return;
        if (
          event.type === "removed" ||
          (event.type === "updated" &&
            event.action.type === "setState" &&
            event.action.state === event.query.resetState)
        )
          stop();
      });
      const stop = () => {
        unsubscribe();
        pending.delete(query);
        batches.delete(query);
      };
      return { base: before, edits: new Set(), waiting: 0, stop };
    };
    const batch = prior && showingPreview(query) ? prior : begin();
    const show = (value: Value) => {
      // Subscribers can publish a newer snapshot synchronously inside setQueryData.
      const version = query.state.dataUpdateCount + 1;
      if (batch.waiting) pending.set(query, version);
      const shown = qc.setQueryData<Value>(key, value);
      if (shown && remember && query.state.dataUpdateCount === version && queryEntry(qc, key) === query)
        remember(shown);
    };
    batches.set(query, batch);
    const change = { apply: edit };
    batch.edits.add(change);
    batch.waiting++;
    show(next);
    let done = false;
    return (ok: boolean) => {
      if (done || batches.get(query) !== batch) return;
      done = true;
      const current = showingPreview(query);
      batch.waiting--;
      if (!batch.waiting) batch.stop();
      if (ok || !current || queryEntry(qc, key) !== query) return;
      batch.edits.delete(change);
      let value = batch.base;
      for (const { apply } of batch.edits) value = apply(value);
      show(value);
    };
  };
}

/**
 * A preference is written serially, but every preview takes effect immediately.
 * Only the last reply can replace it. A failed last write rereads the server
 * because the previous preview may have been refused too.
 */
export function usePreference<Input, Result, Value = Result>(
  key: readonly ["org", string, string, ...string[]],
  write: (api: ApiClient, input: Input) => Promise<Result>,
  preview?: (value: Value | undefined, input: Input) => Value | undefined,
  saved?: (reply: Result, input: Input) => Value,
) {
  const [, org, name, ...mode] = key;
  const api = useApi();
  const qc = useQueryClient();
  const { id, current, check } = mutationSession(qc);
  const mutationKey = [name, org, ...mode, id];
  return useMutation({
    mutationKey,
    scope: { id: `${name}:${org}:${id}` },
    mutationFn: (input: Input) => {
      check();
      return write(api, input);
    },
    onMutate: (input) => {
      check();
      if (!preview) return { current };
      void qc.cancelQueries({ queryKey: key });
      const before = qc.getQueryData<Value>(key);
      const next = preview(before, input);
      if (next !== before) qc.setQueryData(key, next);
      return { before, current };
    },
    onError: (_error, _input, context) => {
      if (!context?.current() || qc.isMutating({ mutationKey }) > 1) return;
      if ("before" in context) qc.setQueryData(key, context.before);
      void qc.invalidateQueries({ queryKey: key });
    },
    onSuccess: (reply, input, context) => {
      if (context?.current() && qc.isMutating({ mutationKey }) <= 1)
        qc.setQueryData(key, saved ? saved(reply, input) : reply);
    },
  });
}
