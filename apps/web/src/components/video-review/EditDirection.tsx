import type { VideoReviewSummary } from "@dougbot/client";
import { Button, Segmented } from "@dougbot/ui";
import { useEffect, useRef, useState } from "react";
import type { ReviewWords } from "./words";

/** An editable instruction in the same timed note as the reference files, never a render on a slider move. */
export function EditDirection({
  w,
  add,
  reference,
}: {
  w: ReviewWords;
  add: (text: string) => void;
  reference?: VideoReviewSummary;
}) {
  const s = w.studio;
  const [pace, setPace] = useState("keep");
  const [effects, setEffects] = useState("keep");
  const [open, setOpen] = useState(false);
  const panel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (open) panel.current?.scrollIntoView?.({ block: "nearest" });
  }, [open]);
  const choices = (keys: ("slow" | "keep" | "fast" | "less" | "more")[]) =>
    keys.map((key) => ({ value: key, label: s[key] }));
  const pacing = choices(["slow", "keep", "fast"]);
  const fx = choices(["less", "keep", "more"]);
  return (
    <div ref={panel} className="vr-direction" data-open={open ? "" : undefined}>
      <Button size="sm" icon="sparkle" variant="ghost" aria-expanded={open} onClick={() => setOpen(!open)}>
        {s.direction}
      </Button>
      {open && (
        <>
          {reference?.film && (
            <Button
              icon="layers"
              size="sm"
              onClick={() => {
                if (!reference.film) return;
                add(s.match(reference.film.part, reference.version, reference.id));
                setOpen(false);
              }}
            >
              {s.follow(reference.film.part)}
            </Button>
          )}
          <strong>{s.pace}</strong>
          <Segmented block label={s.pace} size="sm" value={pace} onValueChange={setPace} options={pacing} />
          <strong>{s.effects}</strong>
          <Segmented block label={s.effects} size="sm" value={effects} onValueChange={setEffects} options={fx} />
          <span className="vr-muted">{s.preview}</span>
          <Button
            size="sm"
            disabled={pace === "keep" && effects === "keep"}
            onClick={() => {
              add(
                s.style(
                  pacing.find((o) => o.value === pace)?.label ?? s.keep,
                  fx.find((o) => o.value === effects)?.label ?? s.keep,
                ),
              );
              setOpen(false);
            }}
          >
            {s.apply}
          </Button>
        </>
      )}
    </div>
  );
}
