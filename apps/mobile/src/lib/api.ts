import { type ApiClient, createHttpApi } from "@dougbot/client";
import { appHeaders, peekCachedCookie, readCookie } from "./auth";
import { serverOf } from "./server-choice";

/**
 * The API client for a place (a server, or one of its accounts: ADR 0183): every request with the session cookie from SecureStore and
 * `X-DougBot-Client: mobile` (`app-client.ts`) (ADR 0035 §3). Screens reach it through `useApi()`.
 */
export const createApi = (place: string): ApiClient =>
  createHttpApi({
    baseUrl: serverOf(place),
    headers: () => {
      const cached = peekCachedCookie(place);
      return cached !== null ? appHeaders(cached) : readCookie(place).then(appHeaders);
    },
  });
