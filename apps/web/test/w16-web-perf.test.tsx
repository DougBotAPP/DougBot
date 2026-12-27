import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import type { AiAccounts, OrgPlanUsage, PlanAccountUsage, ServerUpdate } from "@dougbot/client";
import { act, cleanup, render } from "@testing-library/react";
import type { TFunction } from "i18next";
import { useRef } from "react";
import { AccountSheet } from "@/components/AccountSheet";
import { MoveChannelDialog, NewCategoryDialog, RenameCategoryDialog } from "@/components/ChannelCategoryDialogs";
import { buildRailUsageRows } from "@/components/lab/rail-usage-model";
import { DrivePicker } from "@/components/live/slides/DrivePicker";
import { NewChannelDialog } from "@/components/NewChannelDialog";
import { NavDrawerContext } from "@/components/nav-id";
import { ServerUpdateDialog } from "@/components/ServerUpdate";
import { SidebarSetupDialog } from "@/components/SidebarSetup";
import { placeTimes } from "@/components/whatsapp/bubble-times";
import { HomeRoster } from "@/components/widgets/HomeRoster";
import { useFitStep } from "@/hooks/useFitStep";
import { useWraps } from "@/hooks/useWraps";
import { squeeze } from "@/lib/feedback";
import { clearPreviewTakes, MAX_PREVIEW_TAKES, previewTakeCount, storePreviewTake } from "@/live-voice/preview";

afterEach(() => {
  cleanup();
  clearPreviewTakes();
});

describe("feedback squeeze linear-time normalization", () => {
  test("collapses horizontal spaces and consecutive newlines cleanly", () => {
    expect(squeeze("  hello   world  ")).toBe("hello world");
    expect(squeeze("line 1  \n\n  \n  line 2 \t  line 3")).toBe("line 1\nline 2 line 3");
    expect(squeeze("  \n  only  \n ")).toBe("only");
    expect(squeeze("a\r\nb\r\r\nc")).toBe("a\nb\nc");
    expect(squeeze("")).toBe("");
  });

  test("handles 50,000 carriage returns in linear time without backtracking", () => {
    const adversarial = `${"\r".repeat(50_000)}tail`;
    const started = performance.now();
    const result = squeeze(adversarial);
    const elapsedMs = performance.now() - started;
    expect(result).toBe("tail");
    expect(elapsedMs).toBeLessThan(200);
  });
});

describe("voice preview LRU blob URL eviction", () => {
  test("revokes replaced URLs and caps retained takes at MAX_PREVIEW_TAKES", () => {
    const revoked: string[] = [];
    const spy = spyOn(URL, "revokeObjectURL").mockImplementation((url: string) => {
      revoked.push(url);
    });
    try {
      storePreviewTake("a:alloy:en", { url: "blob:v1", spoke: "alloy" });
      storePreviewTake("a:alloy:en", { url: "blob:v2", spoke: "alloy" });
      expect(revoked).toEqual(["blob:v1"]);
      expect(previewTakeCount()).toBe(1);

      for (let i = 0; i < MAX_PREVIEW_TAKES + 5; i++) {
        storePreviewTake(`k:${i}`, { url: `blob:${i}`, spoke: "alloy" });
      }
      expect(previewTakeCount()).toBe(MAX_PREVIEW_TAKES);
      // The overwritten first key plus the oldest 5 evicted entries were revoked.
      expect(revoked).toContain("blob:v2");
      expect(revoked).toContain("blob:0");
      expect(revoked).toContain("blob:4");
      expect(revoked).not.toContain(`blob:${MAX_PREVIEW_TAKES + 4}`);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("WhatsApp bubble time incremental WeakMap cache", () => {
  const LINE = 20;
  const rect = (top: number, height: number, width = 0) =>
    ({ top, bottom: top + height, height, width, left: 0, right: width, x: 0, y: top, toJSON: () => ({}) }) as DOMRect;

  function makeBubble(words: string, time: number, free: number, onRead: () => void) {
    const el = document.createElement("div");
    el.className = "wa-bubble";
    el.dataset.time = "under";
    const text = document.createElement("span");
    text.className = "wa-bubble__text";
    text.append(words);
    const room = document.createElement("span");
    room.className = "wa-bubble__room";
    text.append(room);
    const meta = document.createElement("span");
    meta.className = "wa-bubble__meta";
    meta.textContent = "12:00";
    el.append(text, meta);
    meta.getBoundingClientRect = () => {
      onRead();
      return rect(0, 16, time);
    };
    room.getBoundingClientRect = () => {
      const width = Number.parseFloat(room.style.width);
      return rect(width <= free ? 14 : LINE + 14, 1, width);
    };
    return { el, text };
  }

  test("skips already-measured bubbles on append and re-measures when container width changes", () => {
    const laid = new Map<Node, DOMRect[]>();
    const rangeSpy = spyOn(document, "createRange").mockImplementation(() => {
      let of: Node | null = null;
      return {
        selectNodeContents: (node: Node) => {
          of = node;
        },
        setEndBefore: () => {},
        getClientRects: () => (of ? (laid.get(of) ?? []) : []),
      } as unknown as Range;
    });

    try {
      let width = 400;
      const list = document.createElement("div");
      Object.defineProperty(list, "clientWidth", { configurable: true, get: () => width });
      document.body.append(list);

      let firstReads = 0;
      let secondReads = 0;
      const b1 = makeBubble("First message", 30, 80, () => {
        firstReads++;
      });
      laid.set(b1.text, [rect(0, LINE)]);
      list.append(b1.el);

      placeTimes(list);
      expect(firstReads).toBe(1);
      expect(b1.el.dataset.time).toBe("line");

      // Appending a second bubble at the same list width measures only the new bubble.
      const b2 = makeBubble("Second message", 30, 10, () => {
        secondReads++;
      });
      laid.set(b2.text, [rect(0, LINE)]);
      list.append(b2.el);

      placeTimes(list);
      expect(firstReads).toBe(1);
      expect(secondReads).toBe(1);
      expect(b2.el.dataset.time).toBe("under");

      // Resizing the list invalidates cached measurements for all bubbles.
      width = 320;
      placeTimes(list);
      expect(firstReads).toBe(2);
      expect(secondReads).toBe(2);
    } finally {
      rangeSpy.mockRestore();
      document.body.innerHTML = "";
    }
  });
});

describe("useWraps skips layout reads on unrelated parent re-renders", () => {
  const realRO = globalThis.ResizeObserver;
  let roCallbacks: ((entries: ResizeObserverEntry[]) => void)[] = [];

  beforeEach(() => {
    roCallbacks = [];
    globalThis.ResizeObserver = class {
      constructor(cb: ResizeObserverCallback) {
        roCallbacks.push((entries) => cb(entries, this as unknown as ResizeObserver));
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
  });

  afterEach(() => {
    globalThis.ResizeObserver = realRO;
  });

  test("does not re-read clientHeight when unrelated props change, but updates on text or resize change", () => {
    let reads = 0;
    let height = 22;

    function Sample({ text, tick }: { text: string; tick: number }) {
      const ref = useRef<HTMLParagraphElement | null>(null);
      const wraps = useWraps(ref);
      return (
        <p
          ref={(el) => {
            ref.current = el;
            if (el) {
              Object.defineProperty(el, "clientHeight", {
                configurable: true,
                get: () => {
                  reads++;
                  return height;
                },
              });
            }
          }}
          style={{ lineHeight: "22px" }}
          data-wraps={wraps}
          data-tick={tick}
        >
          {text}
        </p>
      );
    }

    const { container, rerender } = render(<Sample text="Same heading" tick={0} />);
    const p = container.querySelector("p") as HTMLElement;
    expect(p.dataset.wraps).toBe("false");
    const readsAfterMount = reads;

    // Unrelated re-renders with identical text should not trigger synchronous layout reads.
    rerender(<Sample text="Same heading" tick={1} />);
    rerender(<Sample text="Same heading" tick={2} />);
    expect(reads).toBe(readsAfterMount);

    // Changing text re-measures before paint.
    height = 44;
    rerender(<Sample text="A much longer heading that wraps" tick={3} />);
    expect(reads).toBeGreaterThan(readsAfterMount);
    expect(p.dataset.wraps).toBe("true");

    // Duplicate ResizeObserver entry with same dimensions is ignored; changed dimensions re-measure.
    const readsBeforeRO = reads;
    act(() => {
      for (const cb of roCallbacks) cb([{ contentRect: { width: 200, height: 44 } } as ResizeObserverEntry]);
    });
    const readsAfterFirstRO = reads;
    expect(readsAfterFirstRO).toBeGreaterThan(readsBeforeRO);
    act(() => {
      for (const cb of roCallbacks) cb([{ contentRect: { width: 200, height: 44 } } as ResizeObserverEntry]);
    });
    expect(reads).toBe(readsAfterFirstRO);
  });
});

describe("useFitStep avoids bouncing back to step 0 when shrinking", () => {
  const realRO = globalThis.ResizeObserver;
  let roCallbacks: ((entries: ResizeObserverEntry[]) => void)[] = [];

  beforeEach(() => {
    roCallbacks = [];
    globalThis.ResizeObserver = class {
      constructor(cb: ResizeObserverCallback) {
        roCallbacks.push((entries) => cb(entries, this as unknown as ResizeObserver));
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
  });

  afterEach(() => {
    globalThis.ResizeObserver = realRO;
  });

  test("steps downward on shrink without revisiting step 0 and resets to 0 on grow", () => {
    let boxWidth = 100;
    const widthsByStep = [160, 120, 80];
    const seenSteps: number[] = [];

    function FitProbe({ labelKey }: { labelKey: string }) {
      const ref = useRef<HTMLDivElement | null>(null);
      const step = useFitStep(ref, widthsByStep.length, labelKey);
      seenSteps.push(step);
      return (
        <div
          ref={(el) => {
            ref.current = el;
            if (el) {
              Object.defineProperty(el, "clientWidth", { configurable: true, get: () => boxWidth });
              Object.defineProperty(el, "scrollWidth", {
                configurable: true,
                get: () => widthsByStep[step] ?? 80,
              });
            }
          }}
          data-step={step}
        />
      );
    }

    const { container } = render(<FitProbe labelKey="initial" />);
    const el = container.firstElementChild as HTMLElement;
    // Starts at 0 (160 > 100) -> 1 (120 > 100) -> 2 (80 <= 100).
    expect(el.dataset.step).toBe("2");

    // Shrinking further while already at the last step does not bounce back to step 0 or re-render.
    const countBeforeShrink = seenSteps.length;
    boxWidth = 70;
    act(() => {
      for (const cb of roCallbacks) cb([{ contentRect: { width: 70 } } as ResizeObserverEntry]);
    });
    expect(seenSteps.length).toBe(countBeforeShrink);
    expect(el.dataset.step).toBe("2");

    // Growing widens the container so step resets to 0 and settles at step 1 (120 <= 140).
    boxWidth = 140;
    act(() => {
      for (const cb of roCallbacks) cb([{ contentRect: { width: 140 } } as ResizeObserverEntry]);
    });
    expect(el.dataset.step).toBe("1");
  });
});

describe("closed dialog and compact-only mounting guards", () => {
  test("closed dialogs render null without requiring org/query providers or firing fetches", () => {
    const noop = () => {};
    const sampleUpdate: ServerUpdate = {
      current: "1111111",
      latest: "2222222",
      available: true,
      behind: 1,
      changes: [],
      updater: true,
      state: "idle",
      since: null,
    };
    // None of these are wrapped in QueryClientProvider or OrgContext — if their hooks ran when closed, rendering would throw.
    expect(render(<DrivePicker orgId="org-1" open={false} onClose={noop} onPick={noop} />).container.innerHTML).toBe(
      "",
    );
    expect(render(<SidebarSetupDialog open={false} onClose={noop} />).container.innerHTML).toBe("");
    expect(render(<NewChannelDialog open={false} onOpenChange={noop} />).container.innerHTML).toBe("");
    expect(render(<NewCategoryDialog open={false} onOpenChange={noop} />).container.innerHTML).toBe("");
    expect(render(<RenameCategoryDialog category={null} onOpenChange={noop} />).container.innerHTML).toBe("");
    expect(render(<MoveChannelDialog channel={null} onOpenChange={noop} canCreate={false} />).container.innerHTML).toBe(
      "",
    );
    expect(render(<ServerUpdateDialog open={false} onClose={noop} update={sampleUpdate} />).container.innerHTML).toBe(
      "",
    );
    expect(render(<AccountSheet open={false} onOpenChange={noop} onSwitch={noop} />).container.innerHTML).toBe("");
  });

  test("HomeRoster renders null on non-compact desktop viewports without running queries", () => {
    const { container } = render(
      <NavDrawerContext.Provider
        value={{
          compact: false,
          mobileWeb: false,
          open: false,
          show: () => {},
          close: () => {},
          toggle: () => {},
          navProps: {
            id: "app-nav",
            "data-open": false,
            tabIndex: -1,
            onClick: () => {},
            onTouchStart: () => {},
            onTouchEnd: () => {},
          },
        }}
      >
        <HomeRoster />
      </NavDrawerContext.Provider>,
    );
    expect(container.innerHTML).toBe("");
  });
});

describe("rail-usage-model linear scaling with duplicate providers", () => {
  const t = ((key: string, o?: Record<string, string>) =>
    o?.computer ? `${key}:${o.computer}` : key) as unknown as TFunction;

  test("disambiguates duplicate providers and labels in linear time", () => {
    const accounts: PlanAccountUsage[] = Array.from({ length: 200 }, (_, i) => ({
      key: `acct-${i}`,
      accountId: `acct-${i}`,
      machineId: `m-${i % 10}`,
      machineName: `Machine ${i % 10}`,
      kind: "claude_code",
      provider: "claude_code",
      plan: "team",
      label: i % 2 === 0 ? "Shared Label" : `Unique ${i}`,
      email: `user${i}@example.com`,
      ownerName: `User ${i}`,
      mine: true,
      serves: "everyone",
      signedOut: false,
      usage: {
        source: "turn",
        at: "2026-12-01T11:55:00.000Z",
        windows: [{ kind: "five_hour", usedPercent: i % 100, resetsAt: "2026-12-01T14:30:00.000Z", agents: [] }],
      },
      monthTokens: 1000,
      equivalentUsd: 1,
      agents: [],
    }));
    const planUsage: OrgPlanUsage = { month: "2026-12", money: false, accounts, api: [] };
    const mine: AiAccounts = { computers: [], accounts: [] };

    const started = performance.now();
    const rows = buildRailUsageRows({ t, planUsage, mine, agents: [], meUserId: "u1", credentials: [] });
    const elapsedMs = performance.now() - started;

    expect(rows.length).toBe(200);
    // Duplicate labels on the same computer are disambiguated with the owner's email; unique labels keep their base name.
    expect(rows[0]?.name).toBe("Shared Label · user0@example.com");
    expect(rows[1]?.name).toBe("Unique 1");
    expect(elapsedMs).toBeLessThan(200);
  });
});
