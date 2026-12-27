import { readyLazy } from "@/lib/ready-lazy";

/** Lazy conversation page loaders kept separate from `KeptChannels` so route loaders do not pull it into `app-initial`. */
export const loadChannelPage = () => import("@/pages/ChannelPage");
export const LazyChannelPage = readyLazy(() => loadChannelPage().then((m) => ({ default: m.ChannelPage })));
const loadDmPage = () => import("@/pages/DmPage");
export const LazyDmPage = readyLazy(() => loadDmPage().then((m) => ({ default: m.DmPage })));

/** The page's code of the conversation an address opens: on its way, or null when it is here or none opens. */
export function conversationReady(pathname: string): Promise<void> | null {
  const kind = /^\/org\/[^/]+\/(c|dm)\//.exec(pathname)?.[1];
  return kind === "c" ? LazyChannelPage.ready() : kind === "dm" ? LazyDmPage.ready() : null;
}
