import { afterEach, describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { clearEvents, recentEvents, recordEvent } from "../src/background/diagnostics";
import {
  AGENT_GROUPING_KEY,
  AGENT_MODE_KEY,
  AGENT_MUTE_TABS_KEY,
  DEFAULT_SETTINGS,
  loadSettings,
  readStorageKey,
  resetStorageCache,
  SERVER_KEY,
} from "../src/settings";

type ChangeListener = (changes: Record<string, { newValue?: unknown; oldValue?: unknown }>, area: string) => void;

const originalChrome = (globalThis as { chrome?: unknown }).chrome;

function installMockStorage(
  initial: Record<string, unknown> = {},
  opts: { withOnChanged?: boolean; failGet?: boolean; delayGet?: () => Promise<void> } = {},
) {
  const store: Record<string, unknown> = { ...initial };
  const listeners: ChangeListener[] = [];
  let getCalls = 0;
  let shouldFail = opts.failGet ?? false;

  const storage: Record<string, unknown> = {
    local: {
      get: async (keys?: string | string[] | null) => {
        getCalls += 1;
        if (opts.delayGet) await opts.delayGet();
        if (shouldFail) throw new Error("storage read failed");
        const out: Record<string, unknown> = {};
        const list = typeof keys === "string" ? [keys] : Array.isArray(keys) ? keys : Object.keys(store);
        for (const key of list) {
          if (key in store) out[key] = store[key];
        }
        return out;
      },
      set: async (items: Record<string, unknown>) => {
        const changes: Record<string, { newValue?: unknown; oldValue?: unknown }> = {};
        for (const [k, v] of Object.entries(items)) {
          changes[k] = { oldValue: store[k], newValue: v };
          store[k] = v;
        }
        for (const listener of listeners) listener(changes, "local");
      },
      remove: async (keys: string | string[]) => {
        const changes: Record<string, { newValue?: unknown; oldValue?: unknown }> = {};
        for (const k of Array.isArray(keys) ? keys : [keys]) {
          changes[k] = { oldValue: store[k] };
          delete store[k];
        }
        for (const listener of listeners) listener(changes, "local");
      },
    },
  };

  if (opts.withOnChanged !== false) {
    storage.onChanged = {
      addListener(cb: ChangeListener) {
        listeners.push(cb);
      },
      removeListener(cb: ChangeListener) {
        const idx = listeners.indexOf(cb);
        if (idx >= 0) listeners.splice(idx, 1);
      },
    };
  }

  (globalThis as { chrome?: unknown }).chrome = { storage };
  return {
    store,
    getCalls: () => getCalls,
    setFail: (next: boolean) => {
      shouldFail = next;
    },
    emitChange(changes: Record<string, { newValue?: unknown; oldValue?: unknown }>, area = "local") {
      for (const listener of listeners) listener(changes, area);
    },
  };
}

afterEach(() => {
  resetStorageCache();
  clearEvents();
  if (originalChrome === undefined) {
    delete (globalThis as { chrome?: unknown }).chrome;
  } else {
    (globalThis as { chrome?: unknown }).chrome = originalChrome;
  }
});

describe("extension storage cache", () => {
  it("serves repeated readStorageKey and loadSettings calls from memory with shared warm entries", async () => {
    const mock = installMockStorage({
      [SERVER_KEY]: "https://dougbot.app",
      [AGENT_MODE_KEY]: "approve",
      [AGENT_GROUPING_KEY]: "agent",
      [AGENT_MUTE_TABS_KEY]: "off",
    });

    for (let i = 0; i < 1000; i++) {
      expect(await readStorageKey(SERVER_KEY)).toBe("https://dougbot.app");
    }
    expect(mock.getCalls()).toBe(1);

    for (let i = 0; i < 1000; i++) {
      const settings = await loadSettings();
      expect(settings.agentMode).toBe("approve");
      expect(settings.agentGrouping).toBe("agent");
      expect(settings.agentMuteTabs).toBe("off");
    }
    expect(mock.getCalls()).toBe(2);

    // Individual setting reads share entries warmed by loadSettings() without extra IPCs.
    expect(await readStorageKey(AGENT_MODE_KEY)).toBe("approve");
    expect(await readStorageKey(AGENT_GROUPING_KEY)).toBe("agent");
    expect(await readStorageKey(AGENT_MUTE_TABS_KEY)).toBe("off");
    expect(mock.getCalls()).toBe(2);
  });

  it("deduplicates concurrent in-flight reads for readStorageKey and loadSettings", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const mock = installMockStorage(
      {
        [SERVER_KEY]: "https://dougbot.app",
        [AGENT_MODE_KEY]: "approve",
      },
      { delayGet: () => gate },
    );

    const serverReads = Promise.all(Array.from({ length: 10 }, () => readStorageKey(SERVER_KEY)));
    const settingsA = loadSettings();
    const settingsB = loadSettings();
    const modeRead = readStorageKey(AGENT_MODE_KEY);
    release();

    const servers = await serverReads;
    expect(servers.every((v) => v === "https://dougbot.app")).toBe(true);
    expect((await settingsA).agentMode).toBe("approve");
    expect((await settingsB).agentMode).toBe("approve");
    expect(await modeRead).toBe("approve");
    // 1 IPC for SERVER_KEY + 1 batched IPC for SETTINGS_KEYS
    expect(mock.getCalls()).toBe(2);
  });

  it("updates and invalidates cache on local chrome.storage.onChanged while ignoring other areas", async () => {
    const mock = installMockStorage({
      [SERVER_KEY]: "https://one.example",
      [AGENT_MODE_KEY]: "auto",
    });

    expect(await readStorageKey(SERVER_KEY)).toBe("https://one.example");
    expect((await loadSettings()).agentMode).toBe("auto");
    const callsAfterWarm = mock.getCalls();

    // Session area change must not affect local cache.
    mock.emitChange({ [SERVER_KEY]: { newValue: "https://session.example" } }, "session");
    expect(await readStorageKey(SERVER_KEY)).toBe("https://one.example");

    // Local update updates warm cache in place with zero extra get() IPCs.
    mock.emitChange(
      {
        [SERVER_KEY]: { oldValue: "https://one.example", newValue: "https://two.example" },
        [AGENT_MODE_KEY]: { oldValue: "auto", newValue: "approve" },
      },
      "local",
    );
    expect(await readStorageKey(SERVER_KEY)).toBe("https://two.example");
    expect((await loadSettings()).agentMode).toBe("approve");
    expect(mock.getCalls()).toBe(callsAfterWarm);

    // Local key removal clears the cached value to undefined (defaults on loadSettings).
    mock.emitChange(
      {
        [SERVER_KEY]: { oldValue: "https://two.example" },
        [AGENT_MODE_KEY]: { oldValue: "approve" },
      },
      "local",
    );
    expect(await readStorageKey(SERVER_KEY)).toBeUndefined();
    expect((await loadSettings()).agentMode).toBe(DEFAULT_SETTINGS.agentMode);
    expect(mock.getCalls()).toBe(callsAfterWarm);
  });

  it("does not let a stale in-flight get overwrite a newer onChanged value", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const mock = installMockStorage({ [AGENT_MODE_KEY]: "auto" }, { delayGet: () => gate });

    const first = readStorageKey(AGENT_MODE_KEY);
    mock.emitChange({ [AGENT_MODE_KEY]: { oldValue: "auto", newValue: "approve" } }, "local");
    release();

    expect(await first).toBe("approve");
    expect(await readStorageKey(AGENT_MODE_KEY)).toBe("approve");
    expect(mock.getCalls()).toBe(1);
  });

  it("recovers cleanly after a transient storage failure and resets when storage mock changes", async () => {
    const mock1 = installMockStorage({ [SERVER_KEY]: "https://first.example" }, { failGet: true });
    expect(await readStorageKey(SERVER_KEY)).toBeUndefined();
    expect(mock1.getCalls()).toBe(1);

    // Failed read was not cached, so the next read succeeds once storage recovers.
    mock1.setFail(false);
    expect(await readStorageKey(SERVER_KEY)).toBe("https://first.example");
    expect(mock1.getCalls()).toBe(2);

    // Replacing chrome.storage.local automatically isolates state without calling resetStorageCache().
    const mock2 = installMockStorage({ [SERVER_KEY]: "https://second.example" });
    expect(await readStorageKey(SERVER_KEY)).toBe("https://second.example");
    expect(mock2.getCalls()).toBe(1);
  });

  it("bypasses caching safely when chrome.storage.onChanged is unavailable", async () => {
    const mock = installMockStorage({ [SERVER_KEY]: "https://one.example" }, { withOnChanged: false });
    expect(await readStorageKey(SERVER_KEY)).toBe("https://one.example");
    mock.store[SERVER_KEY] = "https://two.example";
    expect(await readStorageKey(SERVER_KEY)).toBe("https://two.example");
    expect(mock.getCalls()).toBe(2);
  });
});

describe("extension diagnostic circular ring buffer", () => {
  it("preserves oldest-to-newest order, caps at 60 events, and omits empty detail objects", () => {
    expect(recentEvents()).toEqual([]);

    recordEvent("empty.none");
    recordEvent("empty.obj", {});
    recordEvent("with.detail", { tabId: 42 });
    const initial = recentEvents();
    expect(initial).toHaveLength(3);
    expect(initial[0]?.event).toBe("empty.none");
    expect("detail" in (initial[0] as object)).toBe(false);
    expect(initial[1]?.event).toBe("empty.obj");
    expect("detail" in (initial[1] as object)).toBe(false);
    expect(initial[2]?.event).toBe("with.detail");
    expect(initial[2]?.detail).toEqual({ tabId: 42 });

    clearEvents();
    for (let i = 0; i < 150; i++) {
      recordEvent(`evt.${i}`, i % 2 === 0 ? { index: i } : undefined);
    }
    const wrapped = recentEvents();
    expect(wrapped).toHaveLength(60);
    expect(wrapped[0]?.event).toBe("evt.90");
    expect(wrapped[0]?.detail).toEqual({ index: 90 });
    expect(wrapped[59]?.event).toBe("evt.149");
    expect("detail" in (wrapped[59] as object)).toBe(false);
    for (const item of wrapped) {
      expect(Number.isFinite(Date.parse(item.at))).toBe(true);
      expect(new Date(item.at).toISOString()).toBe(item.at);
    }
  });

  it("formats ISO timestamps lazily in recentEvents() rather than in recordEvent()", () => {
    const origToISOString = Date.prototype.toISOString;
    let isoCalls = 0;
    Date.prototype.toISOString = function patchedToISOString() {
      isoCalls += 1;
      return origToISOString.call(this);
    };
    try {
      for (let i = 0; i < 100; i++) recordEvent("hot.event", { i });
      expect(isoCalls).toBe(0);

      const snapshot = recentEvents();
      expect(snapshot).toHaveLength(60);
      expect(isoCalls).toBe(60);
    } finally {
      Date.prototype.toISOString = origToISOString;
    }
  });
});

describe("extension _locales pruning and parity", () => {
  const deadKeys = [
    "allowRead",
    "unreadable",
    "dismiss",
    "panelTabGone",
    "sessionEarlier",
    "sessionMessage",
    "sessionMessages",
    "sessionNotAllowed",
    "panelApiModels",
  ];

  it("keeps en and pt_BR locales in strict key/placeholder parity without pruned dead keys", () => {
    const base = join(import.meta.dir, "..", "static", "_locales");
    const en = JSON.parse(readFileSync(join(base, "en", "messages.json"), "utf8")) as Record<
      string,
      { message: string; placeholders?: Record<string, unknown> }
    >;
    const pt = JSON.parse(readFileSync(join(base, "pt_BR", "messages.json"), "utf8")) as Record<
      string,
      { message: string; placeholders?: Record<string, unknown> }
    >;

    expect(Object.keys(en).sort()).toEqual(Object.keys(pt).sort());
    for (const dead of deadKeys) {
      expect(dead in en).toBe(false);
      expect(dead in pt).toBe(false);
    }
    for (const key of Object.keys(en)) {
      const enPlaceholders = Object.keys(en[key]?.placeholders ?? {}).sort();
      const ptPlaceholders = Object.keys(pt[key]?.placeholders ?? {}).sort();
      expect(ptPlaceholders).toEqual(enPlaceholders);
    }
  });
});
