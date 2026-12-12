import { afterEach, describe, expect, it } from "bun:test";
import { createAgents } from "../src/agents";
import { attach, installDebuggerHubListeners } from "../src/background/debugger-hub";
import { installNoticeListeners } from "../src/background/notices";

type PermissionAddedListener = (permissions: { permissions?: string[]; origins?: string[] }) => void;

const originalChrome = (globalThis as { chrome?: unknown }).chrome;

afterEach(() => {
  if (originalChrome === undefined) {
    delete (globalThis as { chrome?: unknown }).chrome;
  } else {
    (globalThis as { chrome?: unknown }).chrome = originalChrome;
  }
});

function installMockChrome() {
  const onAddedListeners: PermissionAddedListener[] = [];
  const makeEvent = () => ({
    listeners: [] as Array<(...args: unknown[]) => void>,
    addListener(cb: (...args: unknown[]) => void) {
      this.listeners.push(cb);
    },
  });

  const mockChrome: Record<string, unknown> = {
    i18n: {
      getMessage: (key: string) => key,
    },
    runtime: {
      lastError: undefined,
      onStartup: makeEvent(),
      connect: () => ({
        postMessage: () => undefined,
        disconnect: () => undefined,
        onMessage: makeEvent(),
        onDisconnect: makeEvent(),
      }),
    },
    storage: {
      local: {
        get: async () => ({}),
        set: async () => undefined,
        remove: async () => undefined,
      },
      onChanged: makeEvent(),
    },
    tabs: {
      get: async () => undefined,
      onRemoved: makeEvent(),
    },
    permissions: {
      contains: async () => false,
      request: async () => false,
      onAdded: {
        addListener(cb: PermissionAddedListener) {
          onAddedListeners.push(cb);
        },
      },
    },
  };
  (globalThis as { chrome?: unknown }).chrome = mockChrome;
  return {
    mockChrome,
    firePermissionsAdded(permissions: string[]) {
      for (const listener of onAddedListeners) listener({ permissions });
    },
  };
}

describe("optional permissions boot safety", () => {
  it("installs background hub & notice listeners cleanly when optional APIs are undefined, and binds them once granted", async () => {
    const { mockChrome, firePermissionsAdded } = installMockChrome();

    expect(() => installDebuggerHubListeners()).not.toThrow();
    expect(() => installNoticeListeners()).not.toThrow();
    await expect(attach(123)).rejects.toThrow("Debugger permission has not been granted.");

    let debuggerDetachRegistrations = 0;
    let notificationClickRegistrations = 0;
    mockChrome.debugger = {
      onDetach: {
        addListener: () => {
          debuggerDetachRegistrations += 1;
        },
      },
    };
    mockChrome.notifications = {
      create: async () => "id",
      clear: async () => true,
      onClicked: {
        addListener: () => {
          notificationClickRegistrations += 1;
        },
      },
      onClosed: { addListener: () => undefined },
    };

    firePermissionsAdded(["debugger"]);
    firePermissionsAdded(["debugger"]);
    expect(debuggerDetachRegistrations).toBe(1);

    firePermissionsAdded(["notifications"]);
    firePermissionsAdded(["notifications"]);
    expect(notificationClickRegistrations).toBe(1);
  });

  it("initializes createAgents cleanly when chrome.debugger is undefined, and binds onDetach once granted", () => {
    const { mockChrome, firePermissionsAdded } = installMockChrome();

    expect(() =>
      createAgents({
        bar: () => null,
        tabId: () => 1,
        changed: () => undefined,
        session: () => ({ key: "k", title: "Teste" }),
      }),
    ).not.toThrow();

    let debuggerDetachRegistrations = 0;
    mockChrome.debugger = {
      onDetach: {
        addListener: () => {
          debuggerDetachRegistrations += 1;
        },
      },
    };

    firePermissionsAdded(["debugger"]);
    firePermissionsAdded(["debugger"]);
    expect(debuggerDetachRegistrations).toBe(1);
  });
});
