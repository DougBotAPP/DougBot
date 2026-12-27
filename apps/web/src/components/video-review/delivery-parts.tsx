import { Button, cx, Icon } from "@dougbot/ui";
import { useRef, useState } from "react";
import { useReviewWords } from "./words";
import "./task-video.css";

/** Where the editor drops the file: one big target, the click opens the picker. */
export function DropFile({
  label,
  hint,
  accept,
  onFiles,
  busy,
  multiple,
}: {
  label: string;
  hint?: string;
  accept: string;
  onFiles: (files: File[]) => void;
  busy?: boolean;
  multiple?: boolean;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [over, setOver] = useState(false);
  return (
    <button
      type="button"
      className={cx("tvd-drop", over && "tvd-drop--over")}
      disabled={busy}
      onClick={() => input.current?.click()}
      onDragOver={(e) => {
        e.preventDefault();
        setOver(true);
      }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => {
        e.preventDefault();
        setOver(false);
        const files = [...e.dataTransfer.files];
        if (files.length) onFiles(multiple ? files : files.slice(0, 1));
      }}
    >
      <Icon name="upload" size={20} />
      <span className="tvd-drop__label">{label}</span>
      {hint && <span className="tvd-drop__hint small muted">{hint}</span>}
      <input
        ref={input}
        type="file"
        accept={accept}
        multiple={multiple}
        hidden
        onChange={(e) => {
          const files = [...(e.target.files ?? [])];
          e.target.value = "";
          if (files.length) onFiles(files);
        }}
      />
    </button>
  );
}

export function Progress({ share, label, onCancel }: { share: number; label: string; onCancel: () => void }) {
  const w = useReviewWords().editor;
  return (
    <div className="tvd-progress">
      <div className="tvd-progress__line ac-actline">
        <span className="small tabular">{label}</span>
        <Button variant="link" onClick={onCancel}>
          {w.cancel}
        </Button>
      </div>
      <div
        className="tvd-progress__bar"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(share * 100)}
      >
        <span style={{ width: `${Math.round(share * 100)}%` }} />
      </div>
    </div>
  );
}
