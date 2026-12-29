import type { HttpApi } from "../client";
import { enc, type RequestOptions } from "../http";
import type { FeatureApiDeps } from "../http-client";

export type { FeatureApiDeps };
export type FeatureApiContract = { [K in keyof HttpApi]?: Partial<NonNullable<HttpApi[K]>> };

export const org = (orgId: string) => `/api/app/organizations/${enc(orgId)}`;
export const othersQuery = (options?: { others?: boolean }) => (options?.others ? "?others=1" : "");
export const csv = (list: readonly string[] | undefined) => (list?.length ? list.join(",") : undefined);

export const makeField =
  (request: FeatureApiDeps["request"]) =>
  async <K extends string, T>(key: K, path: string, options?: RequestOptions): Promise<T> =>
    (await request<Record<K, T>>(path, options))[key];
