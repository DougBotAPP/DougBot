/**
 * Where the person is in the signed-in app, read from the navigation's state: the place under everything, what is over
 * it and the conversation open. Pure and unit-tested; the side column and the rail follow it.
 */
export interface NavRoute {
  name: string;
  key?: string;
  params?: object;
  state?: NavState;
}
export interface NavState {
  index?: number;
  key?: string;
  routes: readonly NavRoute[];
}

export const APP_ROUTE = "(app)";
export const TABS_ROUTE = "(tabs)";
export const CHATS_ROUTE = "(chats)";
export const CHAT_ROUTE = "chat/[channelId]";

export interface Where {
  /** The place under everything (`PLACES`' route), Conversas while nothing says another. */
  place: string;
  /** How many pages stand over it, and the one on top. */
  over: number;
  top: string;
  /** The conversation on top, and the thread open in it. */
  channelId: string | null;
  threadId: string | null;
}

const focused = (state: NavState | undefined) => state?.routes[state.index ?? state.routes.length - 1];
const word = (params: object | undefined, name: string): string | null => {
  const value = (params as Record<string, unknown> | undefined)?.[name];
  return typeof value === "string" && value ? value : null;
};

/** The signed-in app's own stack, under whatever the router wraps it in. */
export function appStateOf(root: NavState | undefined): NavState | undefined {
  for (let state = root; state; state = focused(state)?.state) {
    const app = state.routes.find((r) => r.name === APP_ROUTE);
    if (app) return app.state;
  }
  return undefined;
}

export function whereOf(root: NavState | undefined): Where {
  const app = appStateOf(root);
  const tabs = app?.routes.find((r) => r.name === TABS_ROUTE);
  const place = focused(tabs?.state)?.name ?? word(tabs?.params, "screen") ?? CHATS_ROUTE;
  const top = focused(app);
  const chat = top?.name === CHAT_ROUTE ? top.params : undefined;
  return {
    place,
    over: app ? (app.index ?? app.routes.length - 1) : 0,
    top: top?.name ?? TABS_ROUTE,
    channelId: word(chat, "channelId"),
    threadId: word(chat, "thread"),
  };
}

/** `/chat/<id>?thread=…` as the stack's route, null for any other address. */
export function chatRouteOf(href: string): { name: string; params: Record<string, string> } | null {
  const match = /^\/chat\/([^/?#]+)(?:\?([^#]*))?$/.exec(href);
  if (!match?.[1]) return null;
  const params: Record<string, string> = { channelId: decodeURIComponent(match[1]) };
  for (const part of (match[2] ?? "").split("&")) {
    const [name, value] = part.split("=");
    if (name && value !== undefined) params[name] = decodeURIComponent(value);
  }
  return { name: CHAT_ROUTE, params };
}

/**
 * The stack once a page was pushed from the column beside it: that page alone over the place, so opening ten of them
 * leaves one way back. Null when there is nothing under it to let go of, or what opened is a sheet (`card` false).
 */
export function stackWithTop(app: NavState, card: boolean): NavState | null {
  const [under] = app.routes;
  const top = focused(app);
  if (!card || !under || !top || app.routes.length < 3 || top !== app.routes[app.routes.length - 1]) return null;
  return { ...app, index: 1, routes: [under, top] };
}

/** The pages standing over a place, up to the first sheet: what an iPad finds again on coming back to it. */
export function pagesOver(app: NavState, isCard: (name: string) => boolean): readonly NavRoute[] {
  const over = app.routes.slice(1);
  const end = over.findIndex((r) => !isCard(r.name));
  return end < 0 ? over : over.slice(0, end);
}

/**
 * The stack on another place with those pages over it, in one step: the places' own state is moved here too, since a
 * jump sent just before isn't in the state yet and would be undone. Null when that place isn't among them.
 */
export function stackAtPlace(app: NavState, route: string, pages: readonly NavRoute[]): NavState | null {
  const under = app.routes.find((r) => r.name === TABS_ROUTE);
  const index = under?.state?.routes.findIndex((r) => r.name === route) ?? -1;
  if (!under?.state || index < 0) return null;
  return { ...app, index: pages.length, routes: [{ ...under, state: { ...under.state, index } }, ...pages] };
}

/**
 * The stack once a conversation is picked in the column beside it: the place, then that conversation, in the room of
 * what was open. The one already open stays as it is (its draft, where it was read), with what stood over it gone.
 * Null when there is nothing to change.
 */
export function stackWithChat(app: NavState, chat: { name: string; params: Record<string, string> }): NavState | null {
  const [under, open] = app.routes;
  if (!under) return null;
  const same =
    open?.name === chat.name &&
    word(open.params, "channelId") === (chat.params.channelId ?? null) &&
    word(open.params, "thread") === (chat.params.thread ?? null) &&
    !chat.params.m;
  if (same && app.routes.length === 2) return null;
  return { ...app, index: 1, routes: [under, same && open ? open : chat] };
}
