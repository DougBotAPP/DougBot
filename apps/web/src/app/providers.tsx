import type { ApiClient, SocketFactory } from "@dougbot/client";
import { SelectSearchContext } from "@dougbot/ui/boot";
import { type QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { i18n as I18n } from "i18next";
import { lazy, type ReactNode, Suspense, useCallback } from "react";
import { I18nextProvider } from "react-i18next";
import { ApiProvider } from "@/api/context";
import type { AuthClient } from "@/auth/client";
import { AuthProvider } from "@/auth/context";
import { inDesktopApp } from "@/lib/desktop-env";
import { useUpdateCard } from "@/lib/release-notes";
import { ThemeProvider } from "@/lib/theme";
import { ToastProvider, type ToastStore } from "@/lib/toast";
import { SocketFactoryContext } from "@/realtime/socket-factory";

const LazyUpdateCard = lazy(() => import("@/components/UpdateCard").then((m) => ({ default: m.UpdateCard })));

function UpdateCardHost() {
  const update = useUpdateCard();
  if (!update) return null;
  return (
    <Suspense fallback={null}>
      <LazyUpdateCard />
    </Suspense>
  );
}

const LazyDesktopUpdateHost = lazy(() => import("./DesktopUpdateHost").then((m) => ({ default: m.DesktopUpdateHost })));

/** The desktop app's own new version (`lib/app-update.ts`): nothing loads outside the desktop shell. */
function AppUpdateCardHost() {
  if (!inDesktopApp()) return null;
  return (
    <Suspense fallback={null}>
      <LazyDesktopUpdateHost />
    </Suspense>
  );
}

export interface AppServices {
  api: ApiClient;
  auth: AuthClient;
  queryClient: QueryClient;
  i18n: I18n;
  toasts: ToastStore;
  /** WebSocket factory; defaults to the browser's (tests pass a fake). */
  createSocket?: SocketFactory;
}

/** The words of the search every long select gets (`SelectSearchContext`), in the language on screen as it draws. */
function LongSelects({ i18n, children }: { i18n: I18n; children: ReactNode }) {
  const words = useCallback(
    () => ({
      search: i18n.t("filters.search"),
      searchPlaceholder: i18n.t("filters.searchPlaceholder"),
      noResults: i18n.t("filters.noResults"),
    }),
    [i18n],
  );
  return <SelectSearchContext.Provider value={words}>{children}</SelectSearchContext.Provider>;
}

/** Everything a page needs around it: theme, i18n, data, auth, toasts. Shared by the app and the tests. */
export function AppProviders({ services, children }: { services: AppServices; children: ReactNode }) {
  return (
    <I18nextProvider i18n={services.i18n}>
      <ThemeProvider>
        <QueryClientProvider client={services.queryClient}>
          <ApiProvider client={services.api}>
            <AuthProvider client={services.auth}>
              <ToastProvider
                store={services.toasts}
                closeLabel={services.i18n.t("common.close")}
                lead={
                  <>
                    <AppUpdateCardHost />
                    <UpdateCardHost />
                  </>
                }
              >
                <LongSelects i18n={services.i18n}>
                  {services.createSocket ? (
                    <SocketFactoryContext.Provider value={services.createSocket}>
                      {children}
                    </SocketFactoryContext.Provider>
                  ) : (
                    children
                  )}
                </LongSelects>
              </ToastProvider>
            </AuthProvider>
          </ApiProvider>
        </QueryClientProvider>
      </ThemeProvider>
    </I18nextProvider>
  );
}
