import type { useNavigationContainerRef } from "expo-router";
import { CommonActions, StackActions, TabActions } from "expo-router/react-navigation";
import { router } from "@/ui/navigation";
import { OVER } from "./rooms";
import {
  appStateOf,
  chatRouteOf,
  type NavRoute,
  type NavState,
  pagesOver,
  stackAtPlace,
  stackWithChat,
  stackWithTop,
  TABS_ROUTE,
  whereOf,
} from "./where";

export type Container = ReturnType<typeof useNavigationContainerRef>;

export const rootOf = (container: Container) =>
  (container.isReady() ? container.getRootState() : undefined) as NavState | undefined;

/** The state whole, its own keys and names included: the router refuses a partial one. */
const reset = (container: Container, key: string, next: NavState) =>
  container.dispatch({ ...CommonActions.reset(next as never), target: key });

/** How long a push may take to reach the stack before it is no longer followed. */
const PUSH_MS = 1500;

/**
 * A push from the column: what it opens takes the page. A conversation is put there at once, the one already open left
 * as it is; anything else is pushed as ever and what stood under it is let go of once it is there.
 */
export function openOnPage(container: Container, href: unknown, isCard: (name: string) => boolean): boolean {
  const app = appStateOf(rootOf(container));
  if (!app?.key) return false;
  const chat = typeof href === "string" ? chatRouteOf(href) : null;
  if (chat) {
    const next = stackWithChat(app, chat);
    if (next) reset(container, app.key, next);
    return true;
  }
  const before = app.routes.length;
  const stop = container.addListener("state", () => {
    const now = appStateOf(rootOf(container));
    if (!now?.key || now.routes.length <= before) return;
    end();
    const next = stackWithTop(now, isCard(now.routes[now.routes.length - 1]?.name ?? ""));
    if (next) reset(container, now.key, next);
  });
  const timer = setTimeout(stop, PUSH_MS);
  const end = () => {
    clearTimeout(timer);
    stop();
  };
  return false;
}

/** What was open over each place when an iPad left it, by workspace and place. */
const leftOpen = new Map<string, readonly NavRoute[]>();

/**
 * Goes to a place from the rail or the book's bar. An iPad finds each place as it was left, the page open on it
 * included, as a desk keeps its papers; on an iPhone Duo the right page stays as it is, whatever the left one shows.
 * The place already on show closes what is over it.
 */
export function goToPlace(container: Container, route: string, address: string, keepPage: boolean, owner: string) {
  const root = rootOf(container);
  const app = appStateOf(root);
  const tabs = app?.routes.find((r) => r.name === TABS_ROUTE)?.state;
  if (!app?.key || !tabs?.key) {
    router.navigate(address as never);
    return;
  }
  const from = whereOf(root).place;
  const here = from === route;
  const pages = leftOpen.get(`${owner}|${route}`) ?? [];
  if (!here && !keepPage) {
    leftOpen.set(
      `${owner}|${from}`,
      pagesOver(app, (name) => !OVER.has(name)),
    );
    const next = pages.length > 0 ? stackAtPlace(app, route, pages) : null;
    if (next) {
      reset(container, app.key, next);
      return;
    }
  }
  // The place first, so what closes over it uncovers it already there.
  if (!here) container.dispatch({ ...TabActions.jumpTo(route), target: tabs.key });
  if (app.routes.length > 1 && (here || !keepPage)) container.dispatch({ ...StackActions.popToTop(), target: app.key });
}
