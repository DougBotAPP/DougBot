/*
 * The few `chrome.*` calls the extension makes, typed by hand (no `@types/chrome` dependency for a handful of calls).
 * Each matches Chrome's own documentation for Manifest V3, Chrome 116 and later.
 */
declare namespace chrome {
  export namespace runtime {
    const id: string;
    function openOptionsPage(): Promise<void>;
    const onInstalled: { addListener(cb: (details: { reason: string }) => void): void };
    interface Port {
      name: string;
      postMessage(message: unknown): void;
      onMessage: { addListener(cb: (message: unknown) => void): void };
      onDisconnect: { addListener(cb: () => void): void };
    }
    function connect(info: { name: string }): Port;
    const onConnect: { addListener(cb: (port: Port) => void): void };
    interface MessageSender {
      tab?: tabs.Tab;
      frameId?: number;
      url?: string;
    }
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
  export namespace _debugger {
    interface Debuggee {
      tabId?: number;
    }
    function attach(target: Debuggee, version: string): Promise<void>;
    function detach(target: Debuggee): Promise<void>;
    function sendCommand<T = unknown>(target: Debuggee, method: string, params?: Record<string, unknown>): Promise<T>;
    const onDetach: { addListener(cb: (source: Debuggee, reason: string) => void): void };
  }
  export { _debugger as debugger };
  export namespace tabGroups {
    function update(groupId: number, p: { title?: string; color?: string; collapsed?: boolean }): Promise<unknown>;
  }
  export namespace i18n {
    function getMessage(name: string, substitutions?: string | string[]): string;
    function getUILanguage(): string;
  }
  export namespace storage {
    interface Area {
      get(keys: string | string[]): Promise<Record<string, unknown>>;
      set(items: Record<string, unknown>): Promise<void>;
    }
    const local: Area;
    const onChanged: {
      addListener(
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
  }
  export namespace sidePanel {
    function setPanelBehavior(b: { openPanelOnActionClick: boolean }): Promise<void>;
  }
  export namespace windows {
    interface Window {
      id?: number;
    }
    function getCurrent(): Promise<Window>;
  }
  export namespace tabs {
    interface Tab {
      id?: number;
      index: number;
      windowId: number;
      url?: string;
      title?: string;
      active: boolean;
      status?: string;
      groupId?: number;
    }
    function query(q: { active?: boolean; windowId?: number; currentWindow?: boolean }): Promise<Tab[]>;
    function get(tabId: number): Promise<Tab>;
    function update(tabId: number, p: { active?: boolean; url?: string }): Promise<Tab>;
    function group(p: {
      tabIds: number[];
      groupId?: number;
      createProperties?: { windowId?: number };
    }): Promise<number>;
    const onRemoved: { addListener(cb: (tabId: number) => void): void };
    function create(p: {
      url: string;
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
    const onActivated: { addListener(cb: (info: { tabId: number; windowId: number }) => void): void };
    const onUpdated: {
      addListener(
        cb: (tabId: number, change: { status?: string; url?: string; title?: string }, tab: Tab) => void,
      ): void;
    };
  }
  export namespace scripting {
    interface InjectionResult<T> {
      result?: T;
    }
    function executeScript<A extends unknown[], T>(p: {
      target: { tabId: number };
      func: (...args: A) => T;
      args?: A;
      world?: "ISOLATED" | "MAIN";
    }): Promise<InjectionResult<T>[]>;
  }
}
