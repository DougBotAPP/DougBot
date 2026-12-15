import { expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { act } from "react";
import { createRoot } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { AppProvider } from "../src/app";
import { DesktopStore } from "../src/control/store";
import { createFakeHost, type FakeHost } from "../src/host/fake";
import { createDesktopI18n } from "../src/i18n";
import { Notch } from "../src/windows/Notch";
import { until } from "./until";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Place = NonNullable<Awaited<ReturnType<FakeHost["notchInfo"]>>>;
type Listen = Parameters<FakeHost["onIslandMessage"]>[0];

/** The island at `place` with agents at work, and what hands it a notification. */
async function island(place: Place, check: (tucked: () => boolean, say: Listen) => Promise<void>) {
  const host = createFakeHost("notch", "selfhost");
  host.notchInfo = async () => place;
  let say: Listen = () => {};
  host.onIslandMessage = (cb) => {
    say = cb;
    return () => {};
  };
  const store = new DesktopStore(host, {});
  const stop = store.start();
  const el = document.body.appendChild(document.createElement("div"));
  const root = createRoot(el);
  const anchor = () => el.querySelector<HTMLElement>(".dynamic-island-surface-anchor");
  try {
    await act(async () =>
      root.render(
        <I18nextProvider i18n={createDesktopI18n("en", host.platform)}>
          <AppProvider host={host} store={store}>
            <Notch />
          </AppProvider>
        </I18nextProvider>,
      ),
    );
    await until(() => anchor());
    await check(
      () => anchor()?.dataset.tucked === "true",
      (m) => say(m),
    );
  } finally {
    await act(async () => root.unmount());
    el.remove();
    stop();
    for (const runner of host.runners.values()) runner.stop();
  }
}

const reply: Parameters<Listen>[0] = {
  server: "https://dougbot.example",
  orgId: "o1",
  orgName: "Acme",
  id: "n1",
  mode: "message",
  agent: { id: "a1", name: "Ada" },
  text: "The plan is ready.",
  at: "2026-12-15T12:00:00Z",
  link: "/org/o1/c/c1",
  unread: 1,
};

for (const edge of ["left", "right"] as const) {
  test(`on the ${edge} side the tab stays away while agents only work, and comes with a reply`, async () => {
    await island({ width: 34, height: 64, mode: "island", edge }, async (tucked, say) => {
      expect(tucked()).toBe(true);
      await act(async () => say(reply));
      expect(tucked()).toBe(false);
    });
  });
}

test("in the menu bar the island never goes away", async () => {
  await island({ width: 192, height: 25, mode: "island", inBar: true }, async (tucked) => {
    expect(tucked()).toBe(false);
  });
});
