import type { DirectMessage } from "@dougbot/client";
import { keys } from "@dougbot/client/boot";
import { fastMessagesQuery } from "@dougbot/client/core-queries";
import type { RouterContext } from "@/app/router-context";

/** On a direct link, start the first page as soon as boot identifies the DM, while its UI is downloading.
 * Only use a known DM in this workspace. The route handles new DMs and revalidates restored conversations. */
export function prefetchLinkedDm({ queryClient, api }: RouterContext, orgId: string, pathname: string) {
  const match = /^\/org\/([^/]+)\/dm\/(agent|person)\/([^/]+)\/?$/.exec(pathname);
  if (!match || match[1] !== orgId) return;
  const list = queryClient.getQueryData<DirectMessage[]>(keys.dms(orgId));
  const dm = list?.find((d) => d.with.type === match[2] && d.with.id === match[3]);
  if (!dm || queryClient.getQueryState(keys.messages(orgId, dm.channelId))) return;
  return queryClient.prefetchQuery(fastMessagesQuery(api, orgId, dm.channelId));
}
