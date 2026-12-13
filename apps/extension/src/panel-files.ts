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
  let sending: XMLHttpRequest | null = null;

  function setSending(request: XMLHttpRequest | null) {
    sending = request;
    button.disabled = !!request;
    input.readOnly = !!request;
    changed();
  }

  function remove(item: PickedFile) {
    if (sending) {
      sending.abort();
      setSending(null);
    }
    if (item.preview) URL.revokeObjectURL(item.preview);
    items.get(item)?.remove();
    items.delete(item);
    note.textContent = "";
  }

  function add(files: FileList | File[]) {
    if (!files.length || sending || button.hidden) return;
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
    if (sending) return null;
    const files: ArtifactRef[] = [];
    for (const item of items.keys()) {
      if (!item.id) {
        const request = new XMLHttpRequest();
        const form = new FormData();
        form.append("file", item.file, item.file.name);
        form.append("channelId", channelId);
        if (threadId) form.append("threadId", threadId);
        setSending(request);
        const progress = (percent: string) => {
          note.textContent = `${t("filesSending")} ${files.length + 1}/${items.size} ${percent}`;
        };
        progress("");
        try {
          const id = await new Promise<string | undefined>((resolve) => {
            request.open("POST", `${base}/files`);
            request.withCredentials = true;
            request.responseType = "json";
            request.upload.onprogress = (event) => {
              if (event.lengthComputable && event.total) progress(`${Math.round((event.loaded * 100) / event.total)}%`);
            };
            request.onloadend = () => resolve(request.status === 201 ? request.response?.id : undefined);
            request.send(form);
          });
          if (sending !== request) return null;
          if (!id || typeof id !== "string") throw new Error();
          item.id = id;
        } catch {
          if (sending === request) note.textContent = t("filesFailed");
          return null;
        } finally {
          if (sending === request) setSending(null);
        }
      }
      files.push({ id: item.id, version: 1, title: item.file.name });
    }
    note.textContent = "";
    return files;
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
      return !!sending;
    },
    clear() {
      for (const item of items.keys()) remove(item);
      note.textContent = "";
      changed();
    },
  };
}
