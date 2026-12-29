/*
 * The `chrome.*` APIs the extension uses, typed by hand (no `@types/chrome` dependency).
 * Each matches Chrome's Manifest V3 documentation for Chrome 116 and later.
 */
declare namespace chrome {
  export namespace runtime {
    const id: string;
    const lastError: { message?: string } | undefined;
    function getURL(path: string): string;
    function getManifest(): { version: string; name?: string };
    function openOptionsPage(): Promise<void>;
    const onInstalled: { addListener(cb: (details: { reason: string }) => void): void };
    const onStartup: { addListener(cb: () => void): void };
    interface MessageSender {
      id?: string;
      tab?: tabs.Tab;
      frameId?: number;
      url?: string;
    }
    interface Port {
      name: string;
      sender?: MessageSender;
      postMessage(message: unknown): void;
      disconnect(): void;
      onMessage: { addListener(cb: (message: unknown) => void): void };
      onDisconnect: { addListener(cb: () => void): void };
    }
    function connect(info: { name: string }): Port;
    const onConnect: { addListener(cb: (port: Port) => void): void };
    function sendMessage<T = unknown>(message: unknown): Promise<T>;
    const onMessage: {
      addListener(
        cb: (message: unknown, sender: MessageSender, sendResponse: (response?: unknown) => void) => unknown,
      ): void;
      removeListener(
        cb: (message: unknown, sender: MessageSender, sendResponse: (response?: unknown) => void) => unknown,
      ): void;
    };
  }
  export namespace action {
    function setBadgeText(details: { text: string; tabId?: number }): Promise<void>;
    function setBadgeBackgroundColor(details: { color: string; tabId?: number }): Promise<void>;
    function setBadgeTextColor(details: { color: string; tabId?: number }): Promise<void>;
    function setTitle(details: { title: string; tabId?: number }): Promise<void>;
    const onClicked: { addListener(cb: (tab: tabs.Tab) => void): void };
  }
  export namespace alarms {
    interface Alarm {
      name: string;
    }
    function create(name: string, info: { periodInMinutes?: number; delayInMinutes?: number }): Promise<void>;
    function get(name: string): Promise<Alarm | undefined>;
    const onAlarm: { addListener(cb: (alarm: Alarm) => void): void };
  }
  export namespace notifications {
    interface NotificationOptions {
      type: "basic";
      iconUrl: string;
      title: string;
      message: string;
      priority?: number;
      requireInteraction?: boolean;
    }
    function create(id: string, options: NotificationOptions): Promise<string>;
    function clear(id: string): Promise<boolean>;
    const onClicked: { addListener(cb: (notificationId: string) => void): void };
    const onClosed: { addListener(cb: (notificationId: string, byUser: boolean) => void): void };
  }
  export namespace _debugger {
    interface Debuggee {
      tabId?: number;
      extensionId?: string;
    }
    interface TargetInfo {
      tabId?: number;
      attached: boolean;
      type: string;
      url: string;
    }
    function attach(target: Debuggee, version: string): Promise<void>;
    function detach(target: Debuggee): Promise<void>;
    function getTargets(): Promise<TargetInfo[]>;
    function sendCommand<T = unknown>(target: Debuggee, method: string, params?: Record<string, unknown>): Promise<T>;
    const onDetach: { addListener(cb: (source: Debuggee, reason: string) => void): void };
    const onEvent: { addListener(cb: (source: Debuggee, method: string, params?: unknown) => void): void };
  }
  export { _debugger as debugger };
  export namespace tabGroups {
    const TAB_GROUP_ID_NONE: number;
    interface TabGroup {
      id: number;
      windowId: number;
      title?: string;
      color: string;
      collapsed: boolean;
    }
    function get(groupId: number): Promise<TabGroup>;
    function query(q: { windowId?: number; title?: string }): Promise<TabGroup[]>;
    function update(groupId: number, p: { title?: string; color?: string; collapsed?: boolean }): Promise<TabGroup>;
    function move(groupId: number, p: { index: number; windowId?: number }): Promise<TabGroup>;
    const onRemoved: { addListener(cb: (group: TabGroup) => void): void };
  }
  export namespace i18n {
    function getMessage(name: string, substitutions?: string | string[]): string;
    function getUILanguage(): string;
  }
  export namespace storage {
    interface Area {
      get(keys?: string | string[] | null): Promise<Record<string, unknown>>;
      set(items: Record<string, unknown>): Promise<void>;
      remove(keys: string | string[]): Promise<void>;
    }
    const local: Area;
    const session: Area;
    const onChanged: {
      addListener(
        cb: (changes: Record<string, { newValue?: unknown; oldValue?: unknown }>, area: string) => void,
      ): void;
      removeListener(
        cb: (changes: Record<string, { newValue?: unknown; oldValue?: unknown }>, area: string) => void,
      ): void;
    };
  }
  export namespace permissions {
    interface Request {
      origins?: string[];
      permissions?: string[];
    }
    function request(p: Request): Promise<boolean>;
    function contains(p: Request): Promise<boolean>;
    const onAdded: { addListener(cb: (permissions: Request) => void): void };
    const onRemoved: { addListener(cb: (permissions: Request) => void): void };
  }
  export namespace sidePanel {
    function setPanelBehavior(b: { openPanelOnActionClick: boolean }): Promise<void>;
    function open(options: { windowId?: number; tabId?: number }): Promise<void>;
    function setOptions(options: { tabId?: number; path?: string; enabled?: boolean }): Promise<void>;
  }
  export namespace windows {
    const WINDOW_ID_NONE: number;
    interface Window {
      id?: number;
      focused?: boolean;
      type?: string;
      tabs?: tabs.Tab[];
    }
    function get(windowId: number, options?: { populate?: boolean }): Promise<Window>;
    function getCurrent(options?: { populate?: boolean }): Promise<Window>;
    function getAll(options?: { populate?: boolean; windowTypes?: string[] }): Promise<Window[]>;
    function create(p?: {
      url?: string;
      focused?: boolean;
      type?: string;
      width?: number;
      height?: number;
    }): Promise<Window>;
    function update(windowId: number, p: { focused?: boolean }): Promise<Window>;
    const onRemoved: { addListener(cb: (windowId: number) => void): void };
    const onFocusChanged: { addListener(cb: (windowId: number) => void): void };
  }
  export namespace tabs {
    interface MutedInfo {
      muted: boolean;
      reason?: string;
    }
    interface Tab {
      id?: number;
      index: number;
      windowId: number;
      url?: string;
      pendingUrl?: string;
      favIconUrl?: string;
      title?: string;
      active: boolean;
      pinned?: boolean;
      status?: string;
      groupId?: number;
      mutedInfo?: MutedInfo;
      autoDiscardable?: boolean;
    }
    function query(q: {
      active?: boolean;
      windowId?: number;
      currentWindow?: boolean;
      lastFocusedWindow?: boolean;
      groupId?: number;
      url?: string | string[];
    }): Promise<Tab[]>;
    function get(tabId: number): Promise<Tab>;
    function getCurrent(): Promise<Tab | undefined>;
    function update(
      tabId: number,
      p: { active?: boolean; url?: string; muted?: boolean; autoDiscardable?: boolean },
    ): Promise<Tab>;
    function remove(tabIds: number | number[]): Promise<void>;
    function move(tabIds: number | number[], p: { windowId?: number; index: number }): Promise<Tab | Tab[]>;
    function group(p: {
      tabIds: number[];
      groupId?: number;
      createProperties?: { windowId?: number };
    }): Promise<number>;
    function ungroup(tabIds: number | number[]): Promise<void>;
    function create(p: {
      url?: string;
      index?: number;
      openerTabId?: number;
      active?: boolean;
      windowId?: number;
    }): Promise<Tab>;
    function captureVisibleTab(
      windowId?: number,
      options?: { format?: "jpeg" | "png"; quality?: number },
    ): Promise<string>;
    function sendMessage<T = unknown>(tabId: number, message: unknown): Promise<T>;
    const onCreated: { addListener(cb: (tab: Tab) => void): void };
    const onRemoved: {
      addListener(cb: (tabId: number) => void): void;
      removeListener(cb: (tabId: number) => void): void;
    };
    const onActivated: { addListener(cb: (info: { tabId: number; windowId: number }) => void): void };
    const onAttached: { addListener(cb: (tabId: number, info: { newWindowId: number }) => void): void };
    const onUpdated: {
      addListener(
        cb: (
          tabId: number,
          change: {
            status?: string;
            url?: string;
            title?: string;
            favIconUrl?: string;
            pinned?: boolean;
            groupId?: number;
          },
          tab: Tab,
        ) => void,
      ): void;
      removeListener(cb: (...args: never[]) => void): void;
    };
  }
  export namespace scripting {
    interface InjectionResult<T> {
      result?: T;
    }
    function executeScript<A extends unknown[], T>(
      p:
        | {
            target: { tabId: number };
            func: (...args: A) => T;
            args?: A;
            world?: "ISOLATED" | "MAIN";
          }
        | {
            target: { tabId: number };
            files: string[];
            world?: "ISOLATED" | "MAIN";
          },
    ): Promise<InjectionResult<T>[]>;
    interface RegisteredContentScript {
      id: string;
      matches?: string[];
      js?: string[];
      runAt?: "document_start" | "document_end" | "document_idle";
      persistAcrossSessions?: boolean;
    }
    function registerContentScripts(scripts: RegisteredContentScript[]): Promise<void>;
    function getRegisteredContentScripts(filter?: { ids?: string[] }): Promise<RegisteredContentScript[]>;
    function unregisterContentScripts(filter?: { ids?: string[] }): Promise<void>;
  }
}
