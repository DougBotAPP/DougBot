import { useEffect, useRef, useState } from "react";
import { manualMask, type PrintMask } from "./print-privacy";

export interface PrintRequest<Source> {
  scope: string;
  source: Source;
  id: number;
  finish: (result: Source | null) => void;
}

export function usePrintQueue<Source>(scope: string) {
  const [pending, setPending] = useState<PrintRequest<Source>[]>([]);
  const serial = useRef(0);
  const outstanding = useRef(new Set<PrintRequest<Source>>());
  useEffect(() => {
    const requests = outstanding.current;
    return () => {
      for (const request of requests) if (request.scope === scope) request.finish(null);
    };
  }, [scope]);
  function review(source: Source) {
    return new Promise<Source | null>((resolve) => {
      const request: PrintRequest<Source> = {
        scope,
        source,
        id: ++serial.current,
        finish(result) {
          if (!outstanding.current.delete(request)) return;
          setPending((queue) => queue.filter((item) => item !== request));
          resolve(result);
        },
      };
      outstanding.current.add(request);
      setPending((queue) => [...queue, request]);
    });
  }
  return { review, current: pending.find((request) => request.scope === scope) };
}

export interface PrintScan {
  masks: PrintMask[];
  aspect: number;
  unavailable?: boolean;
}

export function filterActivePrintMasks(masks: readonly PrintMask[], excluded: readonly number[]): PrintMask[] {
  if (excluded.length === 0) return masks.slice();
  const excludedSet = new Set(excluded);
  return masks.filter((_, index) => !excludedSet.has(index));
}

export function usePrintReview<Source, Output>(
  source: Source,
  scan: (source: Source, signal: AbortSignal) => Promise<PrintScan>,
  render: (source: Source, areas: PrintMask[]) => Promise<Output>,
) {
  const [analysis, setAnalysis] = useState<PrintScan>();
  const [excluded, setExcluded] = useState<number[]>([]);
  const [result, setResult] = useState<{ analysis: PrintScan; excluded: number[]; image?: Output; failed?: boolean }>();
  const [original, setOriginal] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    void scan(source, controller.signal)
      .then((data) => {
        if (!controller.signal.aborted) setAnalysis(data);
      })
      .catch(() => {
        if (!controller.signal.aborted) setAnalysis({ masks: [], aspect: 0, unavailable: true });
      });
    return () => controller.abort();
  }, [source, scan]);
  useEffect(() => {
    if (!analysis) return;
    const areas = filterActivePrintMasks(analysis.masks, excluded);
    if (!areas.length) return;
    let active = true;
    void render(source, areas)
      .then((image) => {
        if (active) setResult({ analysis, excluded, image });
      })
      .catch(() => {
        if (active) setResult({ analysis, excluded, failed: true });
      });
    return () => {
      active = false;
    };
  }, [source, analysis, excluded, render]);
  const masks = analysis?.masks ?? [];
  const changed = masks.length > excluded.length;
  const current = result && result.analysis === analysis && result.excluded === excluded ? result : undefined;
  const ready = !!analysis && (!changed || !!current?.image) && !original;
  function reset() {
    setResult(undefined);
    setOriginal(false);
  }
  function toggle(index: number) {
    reset();
    setExcluded((previous) =>
      previous.includes(index) ? previous.filter((value) => value !== index) : [...previous, index],
    );
  }
  /** Every area blurred, or none: what the one control over the list does next (`allOn` says which). */
  function toggleAll() {
    reset();
    setExcluded(excluded.length === 0 ? masks.map((_, index) => index) : []);
  }
  function mark(horizontal: number, vertical: number) {
    if (!analysis?.aspect || masks.length >= 64) return;
    const area = manualMask(horizontal, vertical, analysis.aspect);
    if (!area) return;
    reset();
    setAnalysis({ ...analysis, masks: [...masks, area] });
  }
  return {
    masks,
    aspect: analysis?.aspect,
    unavailable: analysis?.unavailable,
    excluded,
    changed,
    ready,
    original,
    setOriginal,
    toggle,
    /** Every area found goes blurred: the control over the list turns them all off, else all on. */
    allOn: masks.length > 0 && excluded.length === 0,
    toggleAll,
    mark,
    image: current?.image,
    failed: current?.failed,
  };
}
