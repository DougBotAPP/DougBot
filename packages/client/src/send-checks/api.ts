import { enc, type Requester } from "../api/http";
import type { LinkCheck } from "../lib/link-check";

/** What `POST …/promise-check` answers (`packages/engine/src/promise-check.ts`). */
export interface PromiseVerdict {
  conflict:
    | { kind: "busy_day"; day: string; tasks: number; cards: number; meetings: number }
    | { kind: "meeting"; day: string; title: string; until: string }
    | null;
  alternative: { day: string; time?: string } | null;
}

/** Checks a draft gets before it leaves, for its writer alone. */
export interface SendChecksApi {
  links(orgId: string, channelId: string, urls: string[]): Promise<LinkCheck[]>;
  promise(orgId: string, input: { day: string; time?: string | null; timezone: string }): Promise<PromiseVerdict>;
}

export function createSendChecksApi(request: Requester): SendChecksApi {
  const org = (orgId: string) => `/api/app/organizations/${enc(orgId)}`;
  return {
    links: async (orgId, channelId, urls) =>
      (
        await request<{ links: LinkCheck[] }>(`${org(orgId)}/channels/${enc(channelId)}/links/check`, {
          json: { urls },
        })
      ).links,
    promise: (orgId, input) => request<PromiseVerdict>(`${org(orgId)}/promise-check`, { json: input }),
  };
}
