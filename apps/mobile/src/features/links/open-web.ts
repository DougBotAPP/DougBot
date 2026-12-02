import { serverUrl } from "@/lib/server";
import { webPathOpensHere } from "@/lib/store";
import { router } from "@/ui/navigation";
import { openOwnPage } from "../ai/parts";
import { appLinkFromUrl } from "./app-links";

/**
 * Opens a server path (`/org/…`) by resolving native app routes first (`appLinkFromUrl`), so any in-app screen pushes
 * natively and never leaves the app. Only opens the in-app browser for non-iOS external billing (`/settings/billing`,
 * blocked on iOS by `webPathOpensHere` / `store-rules.ts`) or non-app web paths (such as operator-only pages or docs).
 */
export function openWebPath(path: string) {
  // The plan's page never opens from the iPhone app (`store-rules.ts`).
  if (!webPathOpensHere(path)) return;
  const url = `${serverUrl()}${path}`;
  const link = appLinkFromUrl(url);
  if (link && "href" in link) router.push(link.href as never);
  else openOwnPage(url);
}
