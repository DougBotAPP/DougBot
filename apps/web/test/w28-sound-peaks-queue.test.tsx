import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { act, cleanup, render } from "@testing-library/react";
import { useRef } from "react";
import { loudness, useSoundPeaks } from "@/components/artifacts/sound-peaks";

const g = globalThis as unknown as Record<string, unknown>;
const origFetch = globalThis.fetch;
const origIO = g.IntersectionObserver;
const origOAC = g.OfflineAudioContext;

afterEach(() => {
  cleanup();
  globalThis.fetch = origFetch;
  g.IntersectionObserver = origIO;
  g.OfflineAudioContext = origOAC;
});

function referenceLoudness(channels: readonly Float32Array[], points = 400): number[] {
  const length = channels[0]?.length ?? 0;
  const n = Math.min(points, length);
  const levels = Array.from({ length: n }, (_, i) => {
    const from = Math.floor((i * length) / n);
    const to = Math.floor(((i + 1) * length) / n);
    let sum = 0;
    for (const data of channels) for (let j = from; j < to; j += 1) sum += (data[j] ?? 0) ** 2;
    return Math.sqrt(sum / ((to - from) * channels.length));
  });
  const top = levels.reduce((max, level) => Math.max(max, level), 0);
  return top > 0 ? levels.map((level) => level / top) : levels.map(() => 0);
}

function makeFakeObserver() {
  let instances = 0;
  let lastOptions: IntersectionObserverInit | undefined;
  const observed = new Map<Element, IntersectionObserverCallback>();

  class FakeIO {
    private cb: IntersectionObserverCallback;
    constructor(cb: IntersectionObserverCallback, options?: IntersectionObserverInit) {
      instances += 1;
      lastOptions = options;
      this.cb = cb;
    }
    observe(target: Element) {
      observed.set(target, this.cb);
    }
    unobserve(target: Element) {
      observed.delete(target);
    }
    disconnect() {
      observed.clear();
    }
  }

  g.IntersectionObserver = FakeIO;

  return {
    getInstances: () => instances,
    getLastOptions: () => lastOptions,
    getObservedCount: () => observed.size,
    intersectAll: () => {
      const entries = [...observed.entries()];
      for (const [target, cb] of entries) {
        cb([{ isIntersecting: true, target } as IntersectionObserverEntry], {} as IntersectionObserver);
      }
    },
    intersect: (target: Element) => {
      const cb = observed.get(target);
      if (!cb) return;
      cb([{ isIntersecting: true, target } as IntersectionObserverEntry], {} as IntersectionObserver);
    },
  };
}

function installFastDecoder(samples = new Float32Array([0.2, 0.8, 0.4, 1.0])) {
  let activeDecodes = 0;
  let maxConcurrentDecodes = 0;
  g.OfflineAudioContext = class {
    async decodeAudioData(_buf: ArrayBuffer) {
      activeDecodes += 1;
      maxConcurrentDecodes = Math.max(maxConcurrentDecodes, activeDecodes);
      await Promise.resolve();
      activeDecodes -= 1;
      return {
        numberOfChannels: 1,
        getChannelData: () => samples,
      };
    }
  };
  return {
    getMaxConcurrentDecodes: () => maxConcurrentDecodes,
  };
}

function PeakProbe({ src, size = 1024 }: { src: string; size?: number }) {
  const ref = useRef<HTMLDivElement>(null);
  const peaks = useSoundPeaks(src, size, ref);
  return <div ref={ref} data-src={src} data-peaks={peaks ? peaks.length : 0} />;
}

async function flushMicrotasks(rounds = 6) {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve();
}

describe("sound-peaks queue, shared observer, cache and loudness parity", () => {
  test("loudness preserves exact numerical parity across mono, stereo, silence, short and mismatched inputs", () => {
    const mono = new Float32Array(12_345);
    for (let i = 0; i < mono.length; i += 1) mono[i] = Math.sin(i * 0.13) * ((i % 97) / 97);

    const stereoL = new Float32Array(8_191);
    const stereoR = new Float32Array(8_191);
    for (let i = 0; i < stereoL.length; i += 1) {
      stereoL[i] = Math.cos(i * 0.07) * 0.8;
      stereoR[i] = Math.sin(i * 0.19) * 0.6;
    }

    const shortCh = new Float32Array([0.1, -0.5, 0.25]);
    const shorterSecond = new Float32Array([0.9]);
    const silence = new Float32Array(512);

    const cases: Array<[readonly Float32Array[], number]> = [
      [[mono], 400],
      [[mono], 64],
      [[stereoL, stereoR], 400],
      [[stereoL, stereoR], 17],
      [[shortCh], 400],
      [[shortCh, shorterSecond], 3],
      [[silence, silence], 32],
      [[], 400],
      [[mono], 0],
    ];

    for (const [channels, points] of cases) {
      expect(loudness(channels, points)).toEqual(referenceLoudness(channels, points));
    }
  });

  test("uses a single shared IntersectionObserver across 24 cards and caps concurrent fetches/decodes to 2 in FIFO order", async () => {
    const io = makeFakeObserver();
    const decoder = installFastDecoder();

    let activeFetches = 0;
    let maxConcurrentFetches = 0;
    const startOrder: string[] = [];
    const pending: Array<() => void> = [];

    globalThis.fetch = ((input: string) => {
      startOrder.push(input);
      activeFetches += 1;
      maxConcurrentFetches = Math.max(maxConcurrentFetches, activeFetches);
      return new Promise((resolve) => {
        pending.push(() => {
          activeFetches -= 1;
          resolve({
            ok: true,
            arrayBuffer: () => Promise.resolve(new ArrayBuffer(8)),
          });
        });
      });
    }) as unknown as typeof fetch;

    const urls = Array.from({ length: 24 }, (_, i) => `/q-fifo-${i}.mp3`);
    const { container } = render(
      <div>
        {urls.map((u) => (
          <PeakProbe key={u} src={u} />
        ))}
      </div>,
    );

    expect(io.getInstances()).toBe(1);
    expect(io.getLastOptions()).toEqual({ rootMargin: "200px" });
    expect(io.getObservedCount()).toBe(24);

    await act(async () => {
      io.intersectAll();
      await flushMicrotasks();
    });

    // Only 2 jobs may run concurrently even when all 24 cards enter viewport together.
    expect(activeFetches).toBe(2);
    expect(maxConcurrentFetches).toBe(2);
    expect(startOrder).toEqual(urls.slice(0, 2));

    // Drain FIFO queue one batch at a time and confirm concurrency never exceeds 2.
    while (pending.length > 0) {
      await act(async () => {
        const next = pending.shift();
        next?.();
        await flushMicrotasks();
      });
      expect(maxConcurrentFetches).toBeLessThanOrEqual(2);
    }

    expect(startOrder).toEqual(urls);
    expect(decoder.getMaxConcurrentDecodes()).toBeLessThanOrEqual(2);
    const loaded = [...container.querySelectorAll("[data-peaks]")].map((el) => el.getAttribute("data-peaks"));
    expect(loaded).toEqual(Array.from({ length: 24 }, () => "4"));
  });

  test("aborts in-flight fetch on unmount only when last waiter leaves, and drops queued jobs without fetching", async () => {
    const io = makeFakeObserver();
    installFastDecoder();

    const signals = new Map<string, AbortSignal>();
    const resolvers = new Map<string, () => void>();
    const fetchedUrls: string[] = [];

    globalThis.fetch = ((input: string, init?: RequestInit) => {
      fetchedUrls.push(input);
      const signal = init?.signal;
      if (signal) signals.set(input, signal);
      return new Promise((resolve, reject) => {
        let settled = false;
        const onAbort = () => {
          if (settled) return;
          settled = true;
          reject(new DOMException("Aborted", "AbortError"));
        };
        if (signal?.aborted) {
          onAbort();
          return;
        }
        signal?.addEventListener("abort", onAbort, { once: true });
        resolvers.set(input, () => {
          if (settled) return;
          settled = true;
          resolve({
            ok: true,
            arrayBuffer: () => Promise.resolve(new ArrayBuffer(8)),
          });
        });
      });
    }) as unknown as typeof fetch;

    function Harness({ items }: { items: Array<{ id: string; src: string }> }) {
      return (
        <div>
          {items.map((item) => (
            <PeakProbe key={item.id} src={item.src} />
          ))}
        </div>
      );
    }

    const srcA = "/q-abort-shared-a.mp3";
    const srcB = "/q-abort-solo-b.mp3";
    const srcC = "/q-abort-queued-c.mp3";

    const { rerender, container } = render(
      <Harness
        items={[
          { id: "a1", src: srcA },
          { id: "a2", src: srcA },
          { id: "b1", src: srcB },
          { id: "c1", src: srcC },
        ]}
      />,
    );

    await act(async () => {
      io.intersectAll();
      await flushMicrotasks();
    });

    // srcA and srcB occupy both slots; srcC is still queued.
    expect(fetchedUrls).toEqual([srcA, srcB]);
    expect(signals.get(srcA)?.aborted).toBe(false);
    expect(signals.get(srcB)?.aborted).toBe(false);

    // Unmount one of the two waiters for srcA AND the queued srcC.
    await act(async () => {
      rerender(
        <Harness
          items={[
            { id: "a2", src: srcA },
            { id: "b1", src: srcB },
          ]}
        />,
      );
      await flushMicrotasks();
    });

    // srcA must NOT abort because a2 is still mounted; srcC was removed from queue before ever fetching.
    expect(signals.get(srcA)?.aborted).toBe(false);
    expect(fetchedUrls).toEqual([srcA, srcB]);

    // Unmount solo waiter b1: srcB must abort immediately.
    await act(async () => {
      rerender(<Harness items={[{ id: "a2", src: srcA }]} />);
      await flushMicrotasks();
    });
    expect(signals.get(srcB)?.aborted).toBe(true);
    expect(fetchedUrls).toEqual([srcA, srcB]);

    // Resolve srcA: surviving waiter a2 still receives decoded peaks.
    await act(async () => {
      resolvers.get(srcA)?.();
      await flushMicrotasks();
    });
    expect(container.querySelector(`[data-src="${srcA}"]`)?.getAttribute("data-peaks")).toBe("4");

    // Verify solo unmount of an in-flight job aborts immediately when active waiters drop to 0.
    const srcD = "/q-abort-solo-d.mp3";
    await act(async () => {
      rerender(<Harness items={[{ id: "d1", src: srcD }]} />);
    });
    await act(async () => {
      io.intersectAll();
      await flushMicrotasks();
    });
    expect(signals.get(srcD)?.aborted).toBe(false);

    await act(async () => {
      rerender(<Harness items={[]} />);
      await flushMicrotasks();
    });
    expect(signals.get(srcD)?.aborted).toBe(true);
  });

  test("does not permanently cache failed fetches or decode errors, and retries cleanly on remount", async () => {
    const io = makeFakeObserver();
    let decodeShouldFail = false;
    g.OfflineAudioContext = class {
      async decodeAudioData() {
        if (decodeShouldFail) throw new Error("corrupt audio");
        return {
          numberOfChannels: 1,
          getChannelData: () => new Float32Array([0.5, 1.0, 0.25]),
        };
      }
    };

    let fetchAttempts = 0;
    globalThis.fetch = (() => {
      fetchAttempts += 1;
      if (fetchAttempts === 1) return Promise.resolve({ ok: false });
      if (fetchAttempts === 2) return Promise.reject(new Error("network down"));
      return Promise.resolve({
        ok: true,
        arrayBuffer: () => Promise.resolve(new ArrayBuffer(8)),
      });
    }) as unknown as typeof fetch;

    const url = "/q-retry-transient.mp3";

    // 1. HTTP 500 -> null, not cached.
    let view = render(<PeakProbe src={url} />);
    await act(async () => {
      io.intersectAll();
      await flushMicrotasks();
    });
    expect(view.container.querySelector("[data-peaks]")?.getAttribute("data-peaks")).toBe("0");
    view.unmount();

    // 2. Network rejection -> null, not cached.
    view = render(<PeakProbe src={url} />);
    await act(async () => {
      io.intersectAll();
      await flushMicrotasks();
    });
    expect(view.container.querySelector("[data-peaks]")?.getAttribute("data-peaks")).toBe("0");
    view.unmount();

    // 3. Decode error -> null, not cached.
    decodeShouldFail = true;
    view = render(<PeakProbe src={url} />);
    await act(async () => {
      io.intersectAll();
      await flushMicrotasks();
    });
    expect(view.container.querySelector("[data-peaks]")?.getAttribute("data-peaks")).toBe("0");
    view.unmount();

    // 4. Subsequent mount succeeds and caches result.
    decodeShouldFail = false;
    view = render(<PeakProbe src={url} />);
    await act(async () => {
      io.intersectAll();
      await flushMicrotasks();
    });
    expect(fetchAttempts).toBe(4);
    expect(view.container.querySelector("[data-peaks]")?.getAttribute("data-peaks")).toBe("3");
    view.unmount();

    // 5. Remount after success hits cache without another fetch.
    view = render(<PeakProbe src={url} />);
    await act(async () => {
      io.intersectAll();
      await flushMicrotasks();
    });
    expect(fetchAttempts).toBe(4);
    expect(view.container.querySelector("[data-peaks]")?.getAttribute("data-peaks")).toBe("3");
  });

  test("caps LRU cache to 128 entries and evicts the least-recently-used URL", async () => {
    const io = makeFakeObserver();
    installFastDecoder();

    let fetchCount = 0;
    globalThis.fetch = (() => {
      fetchCount += 1;
      return Promise.resolve({
        ok: true,
        arrayBuffer: () => Promise.resolve(new ArrayBuffer(8)),
      });
    }) as unknown as typeof fetch;

    const loadOne = async (src: string) => {
      const view = render(<PeakProbe src={src} />);
      await act(async () => {
        io.intersectAll();
        await flushMicrotasks();
      });
      view.unmount();
    };

    // Fill cache with 128 unique entries.
    for (let i = 0; i < 128; i += 1) {
      await loadOne(`/q-lru-${i}.mp3`);
    }
    expect(fetchCount).toBe(128);

    // Touch entry 0 so it becomes most-recently-used (no fetch).
    await loadOne("/q-lru-0.mp3");
    expect(fetchCount).toBe(128);

    // Loading entry 128 evicts entry 1 (now oldest), keeping entry 0.
    await loadOne("/q-lru-128.mp3");
    expect(fetchCount).toBe(129);

    await loadOne("/q-lru-0.mp3");
    expect(fetchCount).toBe(129);

    await loadOne("/q-lru-1.mp3");
    expect(fetchCount).toBe(130);
  });

  test("falls back gracefully when IntersectionObserver is unavailable or replaced", async () => {
    installFastDecoder();
    globalThis.fetch = (() =>
      Promise.resolve({
        ok: true,
        arrayBuffer: () => Promise.resolve(new ArrayBuffer(8)),
      })) as unknown as typeof fetch;

    // Undefined IntersectionObserver: loads immediately without throwing.
    g.IntersectionObserver = undefined;
    const view1 = render(<PeakProbe src="/q-no-io.mp3" />);
    await act(async () => {
      await flushMicrotasks();
    });
    expect(view1.container.querySelector("[data-peaks]")?.getAttribute("data-peaks")).toBe("4");
    view1.unmount();

    // Replacing IntersectionObserver with a fresh implementation creates a single observer of the new class.
    const io2 = makeFakeObserver();
    const view2 = render(<PeakProbe src="/q-replaced-io.mp3" />);
    expect(io2.getInstances()).toBe(1);
    await act(async () => {
      io2.intersectAll();
      await flushMicrotasks();
    });
    expect(view2.container.querySelector("[data-peaks]")?.getAttribute("data-peaks")).toBe("4");
  });
});
