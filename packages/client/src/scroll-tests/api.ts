import { enc, type Requester } from "../api/http";
import type { ScrollTest, ScrollTestAnswer } from "./types";

/** The maker's side of scroll tests, `/api/app/organizations/{orgId}/…scroll-tests…`. */
export interface ScrollTestsApi {
  list(orgId: string, artifactId: string): Promise<ScrollTest[]>;
  create(orgId: string, artifactId: string, input: { caption?: string | null; offer: string }): Promise<ScrollTest>;
  results(orgId: string, testId: string): Promise<{ test: ScrollTest; answers: ScrollTestAnswer[] }>;
  revoke(orgId: string, testId: string): Promise<ScrollTest>;
}

export function createScrollTestsApi(request: Requester): ScrollTestsApi {
  const org = (orgId: string) => `/api/app/organizations/${enc(orgId)}`;
  return {
    list: async (orgId, artifactId) =>
      (await request<{ tests: ScrollTest[] }>(`${org(orgId)}/artifacts/${enc(artifactId)}/scroll-tests`)).tests,
    create: async (orgId, artifactId, input) =>
      (
        await request<{ test: ScrollTest }>(`${org(orgId)}/artifacts/${enc(artifactId)}/scroll-tests`, {
          json: input,
        })
      ).test,
    results: (orgId, testId) =>
      request<{ test: ScrollTest; answers: ScrollTestAnswer[] }>(`${org(orgId)}/scroll-tests/${enc(testId)}`),
    revoke: async (orgId, testId) =>
      (await request<{ test: ScrollTest }>(`${org(orgId)}/scroll-tests/${enc(testId)}`, { method: "DELETE" })).test,
  };
}
