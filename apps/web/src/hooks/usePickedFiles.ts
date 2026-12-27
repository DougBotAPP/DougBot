import { newClientId } from "@dougbot/client";
import { useEffect, useRef, useState } from "react";

/** A file chosen, dropped, pasted or recorded, waiting to go. */
export interface Picked {
  key: string;
  file: File;
  /** An object URL for a picture's thumbnail; null for anything else. */
  preview: string | null;
}

export const pickFiles = (files: File[]): Picked[] =>
  files.map((file) => ({
    key: newClientId(),
    file,
    preview: file.type.startsWith("image/") ? URL.createObjectURL(file) : null,
  }));

export const dropPreviews = (files: readonly Picked[]) => {
  for (const f of files) if (f.preview) URL.revokeObjectURL(f.preview);
};

/**
 * A file dragged over the page, wherever it is, shows the drop's outline and lands where the page puts it (a report, a request) when let go. What a
 * field already took (the box's own drop) isn't added twice.
 */
export function useDropAnywhere(onFiles: (files: File[]) => void, off: boolean) {
  const [over, setOver] = useState(false);
  const latest = useRef(onFiles);
  useEffect(() => {
    latest.current = onFiles;
  });
  useEffect(() => {
    if (off) return;
    const carriesFiles = (e: DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes("Files");
    const onOver = (e: DragEvent) => {
      if (!carriesFiles(e)) return;
      e.preventDefault();
      setOver(true);
    };
    // Leaving the window: nothing under the pointer any more.
    const onLeave = (e: DragEvent) => {
      if (e.relatedTarget === null) setOver(false);
    };
    const onDrop = (e: DragEvent) => {
      setOver(false);
      if (!carriesFiles(e) || e.defaultPrevented) return;
      e.preventDefault();
      latest.current([...(e.dataTransfer?.files ?? [])]);
    };
    window.addEventListener("dragover", onOver);
    window.addEventListener("dragleave", onLeave);
    window.addEventListener("drop", onDrop);
    return () => {
      window.removeEventListener("dragover", onOver);
      window.removeEventListener("dragleave", onLeave);
      window.removeEventListener("drop", onDrop);
    };
  }, [off]);
  return over && !off;
}
