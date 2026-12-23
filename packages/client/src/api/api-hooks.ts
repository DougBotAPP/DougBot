import {
  type DefaultError,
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
