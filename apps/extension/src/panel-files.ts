import type { ArtifactRef } from "../../../packages/client/src/api/types";
import { artifactRefs } from "../../../packages/client/src/lib/artifacts";
import { fitsUpload, formatBytes, isPreviewImage, previewKindOfName } from "../../../packages/client/src/lib/files";
import { icon } from "./icons";
import { el, t } from "./setup";

const MAX_FILES = 10;

function thumbnail(src?: string) {
  if (!src) return icon("file", 18);
  const image = el("img", { className: "file-thumb", alt: "", loading: "lazy", src });
  image.onerror = () => image.replaceWith(icon("file", 18));
  return image;
}

export function fileCards(meta: Record<string, unknown> | null | undefined, base: string) {
  const files = artifactRefs(meta ?? undefined).filter((file) => !file.deleted);
  if (!files.length) return null;
  const cards = el("div", { className: "files" });
  for (const file of files) {
    const name = typeof file.title === "string" && file.title.trim() ? file.title : t("filesUntitled");
    const path = `${base}/${encodeURIComponent(file.id)}`;
    const version = file.version ? `?version=${file.version}` : "";
    const picture =
      previewKindOfName(name) === "image"
        ? `${path}/picture?size=tile${file.version ? `&version=${file.version}` : ""}`
        : undefined;
    const label = `${t("filesDownload")} ${name}`;
    cards.append(
      el(
        "a",
        {
          className: "file-link",
          href: `${path}/file${version}`,
          download: name,
          target: "_blank",
          rel: "noreferrer",
          title: label,
          ariaLabel: label,
        },
        thumbnail(picture),
        el("span", { className: "file-name" }, name),
        icon("download", 16),
      ),
    );
  }
  return cards;
}

interface PickedFile {
  file: File;
  preview?: string;
  id?: string;
}

export function attachmentTray(input: HTMLTextAreaElement, changed: () => void) {
  const picker = el("input", { type: "file", multiple: true, hidden: true });
  const label = t("filesAttach");
  const button = el(
    "button",
    { type: "button", className: "attach", title: label, ariaLabel: label, onclick: () => picker.click() },
    icon("attach", 18),
  );
  const list = el("div", { className: "picked" });
  const note = el("div", { className: "picked-note", role: "status" });
  const tray = el("div", { className: "file-tray" }, picker, list, note);
  const items = new Map<PickedFile, HTMLElement>();
  const active = new Set<XMLHttpRequest>();
  let uploading = false;
  let uploadGen = 0;

  function setUploading(on: boolean) {
    uploading = on;
    button.disabled = on;
    input.readOnly = on;
    changed();
  }

  function abortActive() {
    if (!uploading && active.size === 0) return;
    uploadGen += 1;
    const list = [...active];
    active.clear();
    setUploading(false);
    for (const request of list) request.abort();
  }

  function remove(item: PickedFile) {
    if (uploading || active.size > 0) abortActive();
    if (item.preview) URL.revokeObjectURL(item.preview);
    items.get(item)?.remove();
    items.delete(item);
    note.textContent = "";
  }

  function add(files: FileList | File[]) {
    if (!files.length || uploading || button.hidden) return;
    if (files.length + items.size > MAX_FILES || !Array.from(files).every(fitsUpload)) {
      note.textContent = t("filesLimit");
      return;
    }
    note.textContent = "";
    for (const file of files) {
      const preview = isPreviewImage({ contentType: file.type, size: file.size })
        ? URL.createObjectURL(file)
        : undefined;
      const item = { file, preview };
      const removeLabel = `${t("filesRemove")} ${file.name}`;
      const close = el(
        "button",
        { type: "button", className: "picked-remove", ariaLabel: removeLabel, title: removeLabel },
        icon("close", 16),
      );
      close.onclick = () => {
        remove(item);
        changed();
        input.focus();
      };
      const row = el(
        "div",
        { className: "picked-file" },
        thumbnail(preview),
        el("span", { className: "file-name" }, file.name),
        el("span", { className: "file-size" }, formatBytes(document.documentElement.lang, file.size)),
        close,
      );
      items.set(item, row);
      list.append(row);
    }
    changed();
    input.focus();
  }

  picker.onchange = () => {
    if (picker.files) add(picker.files);
    picker.value = "";
  };
  input.addEventListener("paste", (event) => {
    if (button.hidden || !event.clipboardData?.files.length) return;
    event.preventDefault();
    add(event.clipboardData.files);
  });

  async function upload(base: string, channelId: string, threadId: string | null): Promise<ArtifactRef[] | null> {
    if (uploading) return null;
    const ordered = [...items.keys()];
    const pending = ordered.filter((item) => !item.id);
    if (pending.length === 0) {
      note.textContent = "";
      return ordered.map((item) => ({ id: item.id as string, version: 1, title: item.file.name }));
    }
    const gen = ++uploadGen;
    const batch = new Set<XMLHttpRequest>();
    let doneCount = ordered.length - pending.length;
    const loadedByItem = new Map<PickedFile, number>();
    const totalByItem = new Map<PickedFile, number>(pending.map((item) => [item, item.file.size]));
    const updateProgress = () => {
      if (uploadGen !== gen) return;
      let loaded = 0;
      let total = 0;
      for (const item of pending) {
        loaded += loadedByItem.get(item) ?? 0;
        total += totalByItem.get(item) ?? 0;
      }
      const percent = total > 0 && loaded > 0 ? `${Math.min(100, Math.round((loaded * 100) / total))}%` : "";
      note.textContent = `${t("filesSending")} ${Math.min(doneCount + 1, ordered.length)}/${ordered.length} ${percent}`;
    };
    setUploading(true);
    updateProgress();
    try {
      const results = await Promise.all(
        pending.map(async (item) => {
          const request = new XMLHttpRequest();
          const form = new FormData();
          form.append("file", item.file, item.file.name);
          form.append("channelId", channelId);
          if (threadId) form.append("threadId", threadId);
          active.add(request);
          batch.add(request);
          const id = await new Promise<string | undefined>((resolve) => {
            request.open("POST", `${base}/files`);
            request.withCredentials = true;
            request.responseType = "json";
            request.upload.onprogress = (event) => {
              if (event.lengthComputable && event.total) {
                totalByItem.set(item, event.total);
                loadedByItem.set(item, event.loaded);
                updateProgress();
              }
            };
            request.onloadend = () => {
              active.delete(request);
              resolve(request.status === 201 ? request.response?.id : undefined);
            };
            request.send(form);
          });
          if (uploadGen !== gen) return false;
          if (!id || typeof id !== "string") return false;
          item.id = id;
          loadedByItem.set(item, totalByItem.get(item) ?? item.file.size);
          doneCount += 1;
          updateProgress();
          return true;
        }),
      );
      if (uploadGen !== gen) return null;
      if (!results.every(Boolean)) {
        note.textContent = t("filesFailed");
        return null;
      }
      note.textContent = "";
      return ordered.map((item) => ({ id: item.id as string, version: 1, title: item.file.name }));
    } finally {
      for (const req of batch) active.delete(req);
      if (uploadGen === gen) setUploading(false);
    }
  }

  return {
    button,
    tray,
    add,
    upload,
    get count() {
      return items.size;
    },
    get busy() {
      return uploading;
    },
    clear() {
      for (const item of items.keys()) remove(item);
      note.textContent = "";
      changed();
    },
  };
}
