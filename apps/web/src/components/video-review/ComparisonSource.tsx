import { useDesignSource } from "@dougbot/client";
import { editorPage, type FrameMessage } from "@dougbot/client/lib/design-bridge";
import { PAGE_SANDBOX } from "@dougbot/client/lib/isolated-page";
import { Spinner } from "@dougbot/ui";
import { useEffect, useMemo, useRef, useState } from "react";
import { usePageUrl } from "@/components/artifacts/HtmlFrame";
import { useOrg } from "@/components/org-context";
import type { ReviewWords } from "./words";

/** A hand-edited version may still have only its isolated page. Never substitute the preceding version's pictures. */
export function ComparisonSource({
  reviewId,
  version,
  slide,
  onCount,
  w,
}: {
  reviewId: string;
  version: number;
  slide: number;
  onCount: (n: number) => void;
  w: ReviewWords;
}) {
  const { org } = useOrg();
  const source = useDesignSource(org.id, reviewId, version, true);
  const page = useMemo(() => (source.data ? editorPage(source.data) : ""), [source.data]);
  const [size, setSize] = useState<{ w: number; h: number; count: number } | null>(null);
  const { url, failed } = usePageUrl(page, !!size);
  const box = useRef<HTMLDivElement>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  const [scale, setScale] = useState(1);
  useEffect(() => {
    function hear(event: MessageEvent<FrameMessage>) {
      if (!frame.current || event.source !== frame.current.contentWindow) return;
      const m = event.data;
      if (m?.ed !== "ready" && m?.ed !== "slide") return;
      if (![m.w, m.h].every((n) => Number.isFinite(n) && n > 0 && n <= 20000)) return;
      if (m.ed === "ready") {
        if (!Number.isInteger(m.slides) || m.slides < 1 || m.slides > 60) return;
        setSize({ w: m.w, h: m.h, count: m.slides });
        onCount(m.slides);
      } else setSize((prev) => prev && { ...prev, w: m.w, h: m.h });
    }
    window.addEventListener("message", hear);
    return () => window.removeEventListener("message", hear);
  }, [onCount]);
  useEffect(() => {
    if (size?.count && slide <= size.count) frame.current?.contentWindow?.postMessage({ ed: "slide", slide }, "*");
  }, [slide, size?.count]);
  useEffect(() => {
    const node = box.current;
    if (!node || !size) return;
    const update = (width: number, height: number) => setScale(Math.min(width / size.w, height / size.h));
    if (typeof ResizeObserver === "undefined") {
      update(node.clientWidth, node.clientHeight);
      return;
    }
    const observer = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect;
      if (rect) update(rect.width, rect.height);
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [size]);
  if (failed || source.isError) return <span>{w.design.failedLoad}</span>;
  const missing = size && slide > size.count;
  return (
    <div className="vr-compare__source" ref={box}>
      {url && (
        <iframe
          ref={frame}
          sandbox={PAGE_SANDBOX}
          title={w.version(version)}
          src={url}
          tabIndex={-1}
          style={{
            width: size?.w,
            height: size?.h,
            transform: `translate(-50%, -50%) scale(${scale})`,
            visibility: !size || missing ? "hidden" : "visible",
          }}
        />
      )}
      {!size ? <Spinner /> : missing && <span>{w.compare.missing}</span>}
    </div>
  );
}
