import type { Artifact, ArtifactContent, ArtifactKind } from "@dougbot/client";
import { ApiError, isLiveFileKind, keys } from "@dougbot/client";
import { deliveryFileName, uniqueNames } from "@dougbot/client/lib/delivery-kit";
import { artifactPlace } from "@dougbot/client/lib/drive";
import { errorText } from "@dougbot/client/lib/errors";
import { Button, Dialog, DialogFooter, type IconName } from "@dougbot/ui";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useCallback, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useApi } from "@/api/context";
import { MenuEntries } from "@/components/DesktopMenus";
import { LazyMenu } from "@/components/LazyMenu";
import { goToTarget } from "@/components/NotificationOpen";
import { useOrg } from "@/components/org-context";
import type { MenuEntry } from "@/lib/context-menu";
import { useToast } from "@/lib/toast";
import { fileSaver, saveSpaced } from "./fileSaver";
import { useFileShare } from "./ShareDialog";

type Target = Pick<Artifact, "id" | "title">;

/**
 * "Mover para a lixeira": a confirmation naming the file (it goes to the trash for
 * 30 days; messages that cite it show "Arquivo removido"), then a toast with
 * "Desfazer", which restores it. Several at once (the Drive's selection): one
 * confirmation and one toast for all of them.
 */
export function useDeleteArtifact(onDeleted?: (ids: string[]) => void) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const api = useApi();
  const qc = useQueryClient();
  const toast = useToast();
  const [targets, setTargets] = useState<Target[]>([]);
  const [busy, setBusy] = useState(false);
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: keys.artifacts(org.id) });
  };
  const restore = async (ids: string | string[]) => {
    const list = typeof ids === "string" ? [ids] : ids;
    let failed: unknown = null;
    for (const id of list) {
      try {
        await api.artifacts.restore(org.id, id);
      } catch (err) {
        failed = err;
      }
    }
    if (failed) {
      toast.show(
        failed instanceof ApiError && failed.status === 409 ? t("artifacts.purged") : errorText(t, failed),
        "error",
      );
    } else {
      toast.show(list.length > 1 ? t("artifacts.restoredMany", { count: list.length }) : t("artifacts.restored"));
    }
    refresh();
  };
  const confirm = async () => {
    if (targets.length === 0) return;
    setBusy(true);
    const removed: string[] = [];
    let failed: unknown = null;
    for (const target of targets) {
      try {
        await api.artifacts.remove(org.id, target.id);
        removed.push(target.id);
      } catch (err) {
        failed = err;
      }
    }
    setBusy(false);
    setTargets([]);
    if (removed.length > 0) {
      onDeleted?.(removed);
      refresh();
      toast.show(
        removed.length > 1 ? t("artifacts.deletedMany", { count: removed.length }) : t("artifacts.deleted"),
        "info",
        { label: t("artifacts.undo"), run: () => void restore(removed) },
      );
    }
    if (failed) {
      toast.show(
        failed instanceof ApiError && failed.status === 403 ? t("artifacts.deleteForbidden") : errorText(t, failed),
        "error",
      );
    }
  };
  const one = targets.length === 1 ? targets[0] : undefined;
  const dialog = (
    <Dialog
      open={targets.length > 0}
      onOpenChange={(o) => !o && setTargets([])}
      title={
        one
          ? t("artifacts.deleteTitle", { title: one.title })
          : t("artifacts.deleteManyTitle", { count: targets.length })
      }
      description={t("artifacts.deleteBody")}
      closeLabel={t("common.close")}
      width={460}
    >
      <DialogFooter>
        <Button onClick={() => setTargets([])}>{t("common.cancel")}</Button>
        <Button variant="danger" loading={busy} disabled={busy} onClick={() => void confirm()}>
          {t("artifacts.deleteConfirm")}
        </Button>
      </DialogFooter>
    </Dialog>
  );
  const ask = (target: Target | Target[]) => setTargets(Array.isArray(target) ? target : [target]);
  return { ask, dialog, restore };
}

export type DownloadFormat = "pdf" | "docx" | "csv" | "xlsx" | "pptx" | "md";
type Downloadable = Pick<Artifact, "id" | "kind" | "title"> & Partial<Pick<Artifact, "version" | "createdBy">>;

/**
 * Baixar: the original (uploads as they were sent; the rest as stored: .md,
 * .csv, .patch, .mmd, .html) or a copy the server converts (documents → PDF
 * or Word, tables → CSV). The copy is named by `deliveryFileName`
 * (docs/adr/doug-0195-delivery-kit.md): an agent's file by what it is, "v2"
 * when it has versions, the extension its bytes really have; a person's upload
 * keeps its name. The stored file is never renamed.
 */
export function useArtifactDownload() {
  const { t } = useTranslation();
  const { org } = useOrg();
  const api = useApi();
  const toast = useToast();
  const nameOf = (a: Downloadable, version?: number, content?: ArtifactContent, format?: string) =>
    deliveryFileName({
      title: a.title,
      kind: a.kind,
      fileName: content?.kind === "file" ? content.name : null,
      contentType: content?.kind === "file" ? content.contentType : null,
      format: format ?? null,
      version: version ?? a.version,
      latest: a.version,
      madeByAgent: a.createdBy?.type === "agent",
      fallback: t("deliveryKit.fallbackName"),
    });
  const original = async (
    a: Downloadable,
    version?: number,
    content?: ArtifactContent,
    name = nameOf(a, version, content),
  ) => {
    // A live file's version holds its document: what it downloads as is written by the server (ADR 0198).
    if (isLiveFileKind(a.kind) || a.kind === "file") {
      fileSaver.save(api.artifacts.fileUrl(org.id, a.id, { ...(version ? { version } : {}), name }), name);
      return;
    }
    const { url } = await api.artifacts.download(org.id, a.id, version);
    fileSaver.save(url, name);
  };
  const save = async (a: Downloadable, format?: DownloadFormat, version?: number, content?: ArtifactContent) => {
    if (!format) return original(a, version, content);
    const name = nameOf(a, version, content, format);
    fileSaver.save(api.artifacts.fileUrl(org.id, a.id, { version, format, name }), name);
  };
  /**
   * Several originals from one click (the Drive's selection), as the delivery kit saves its files one by one: no two
   * share a name, and they leave spaced apart. One that fails doesn't hold back the rest; they are said together.
   */
  const saveMany = async (files: readonly Downloadable[]) => {
    // A live file as it is now: its versions are checkpoints behind it (ADR 0196 §7).
    const versionOf = (a: Downloadable) => (isLiveFileKind(a.kind) ? undefined : a.version);
    const names = uniqueNames(files.map((a) => nameOf(a, versionOf(a))));
    let failed: unknown = null;
    await saveSpaced(files, async (a, i) => {
      try {
        await original(a, versionOf(a), undefined, names[i]);
      } catch (err) {
        failed = err;
      }
    });
    if (failed) toast.show(errorText(t, failed), "error");
  };
  /** What a kind can be saved as ("Original" for all but tables, whose original is the CSV). */
  const formats = (kind: ArtifactKind): { key: string; format?: DownloadFormat; icon: IconName; label: string }[] => [
    // A document (a live file, ADR 0200): Word, its Markdown, or a PDF.
    ...(kind === "document"
      ? [
          { key: "docx", format: "docx" as const, icon: "page" as const, label: t("live.shell.formats.docx") },
          { key: "md", format: "md" as const, icon: "document" as const, label: t("live.shell.formats.md") },
          { key: "pdf", format: "pdf" as const, icon: "document" as const, label: t("live.shell.formats.pdf") },
        ]
      : []),
    ...(kind === "table"
      ? [{ key: "csv", format: "csv" as const, icon: "table" as const, label: t("artifacts.formatCsv") }]
      : []),
    // Live files (ADR 0198): a spreadsheet as Excel or CSV, a presentation as PowerPoint or PDF, a canvas as JSON.
    ...(kind === "spreadsheet"
      ? [
          { key: "xlsx", format: "xlsx" as const, icon: "spreadsheet" as const, label: t("live.shell.formats.xlsx") },
          { key: "csv", format: "csv" as const, icon: "table" as const, label: t("live.shell.formats.csv") },
        ]
      : []),
    ...(kind === "slides"
      ? [
          { key: "pptx", format: "pptx" as const, icon: "slides" as const, label: t("live.shell.formats.pptx") },
          { key: "pdf", format: "pdf" as const, icon: "document" as const, label: t("live.shell.formats.pdf") },
        ]
      : []),
    ...(kind === "canvas" ? [{ key: "json", icon: "code" as const, label: t("live.shell.formats.json") }] : []),
    ...(kind !== "table" && !isLiveFileKind(kind)
      ? [{ key: "original", icon: "download" as const, label: t("artifacts.formatOriginal") }]
      : []),
  ];
  return { save, saveMany, formats };
}

/**
 * A file's actions, for its "…" (viewer header, Drive rows) and its right click (Drive cards and rows): open and
 * download when given, Compartilhar, its link (through the share dialog while only its conversation sees it), its
 * conversation, versions, move to the trash. The caller renders `dialog`.
 */
export function useArtifactEntries() {
  const { t } = useTranslation();
  const { org } = useOrg();
  const navigate = useNavigate();
  const downloads = useArtifactDownload();
  const share = useFileShare();
  const depsRef = useRef({ t, org, navigate, downloads, share });
  depsRef.current = { t, org, navigate, downloads, share };
  const build = useCallback(
    (
      artifact: Artifact,
      { onOpen, onVersions, onDelete, download, onMove, onKeep, onScrollTest }: ArtifactMenuOptions,
    ): MenuEntry[] => {
      const { t: tr, org: curOrg, navigate: nav, downloads: dl, share: sh } = depsRef.current;
      const place = artifactPlace(artifact);
      const placeEntry: MenuEntry[] = place
        ? [
            {
              kind: "item",
              id: "conversation",
              label: tr(artifact.audience.kind === "dm" ? "artifacts.openInDm" : "artifacts.openInChannel"),
              icon: artifact.audience.kind === "dm" ? "message" : place.to.includes("threads") ? "thread" : "channel",
              run: () => goToTarget(nav, curOrg.id, place),
            },
          ]
        : [];
      return [
        ...(onOpen
          ? ([
              { kind: "item", id: "open", label: tr("artifacts.openFile"), icon: "external", run: () => onOpen() },
            ] satisfies MenuEntry[])
          : []),
        ...(download
          ? ([
              {
                kind: "item",
                id: "download",
                label: tr("artifacts.download"),
                icon: "download",
                run: () => void dl.save(artifact),
              },
            ] satisfies MenuEntry[])
          : []),
        ...(artifact.inDrive !== false
          ? ([
              { kind: "item", id: "share", label: tr("share.button"), icon: "personAdd", run: () => sh.open(artifact) },
            ] satisfies MenuEntry[])
          : []),
        {
          kind: "item",
          id: "copy-link",
          label: tr("artifacts.copyLink"),
          icon: "link",
          run: () => sh.copyLink(artifact),
        },
        ...placeEntry,
        ...(onScrollTest
          ? ([
              { kind: "item", id: "scroll-test", label: tr("scrollTest.action"), icon: "chart", run: onScrollTest },
            ] satisfies MenuEntry[])
          : []),
        ...(onMove
          ? ([
              { kind: "item", id: "move", label: tr("drive.folders.moveTo"), icon: "folder", run: onMove },
            ] satisfies MenuEntry[])
          : []),
        ...(onKeep && artifact.expiresAt
          ? ([
              { kind: "item", id: "keep", label: tr("drive.keepDraft"), icon: "pin", run: onKeep },
            ] satisfies MenuEntry[])
          : []),
        ...(onVersions
          ? ([
              { kind: "item", id: "versions", label: tr("artifacts.seeVersions"), icon: "waiting", run: onVersions },
            ] satisfies MenuEntry[])
          : []),
        ...(artifact.canDelete
          ? ([
              { kind: "separator" },
              {
                kind: "item",
                id: "delete",
                label: tr("artifacts.delete"),
                icon: "trash",
                danger: true,
                run: onDelete,
              },
            ] satisfies MenuEntry[])
          : []),
      ];
    },
    [],
  );
  return useMemo(() => Object.assign(build, { dialog: share.dialog }), [build, share.dialog]);
}

export type ArtifactEntriesBuilder = (artifact: Artifact, options: ArtifactMenuOptions) => MenuEntry[];

export interface ArtifactMenuOptions {
  /** "Abrir" (Drive). */
  onOpen?: () => void;
  onVersions?: () => void;
  onDelete: () => void;
  /** "Baixar" the original (Drive's right click; the details and the viewer have their own button). */
  download?: boolean;
  /** "Mover para…" a Drive folder (docs/adr/doug-0036-drive-folders.md). */
  onMove?: () => void;
  /** "Manter" a draft, shown only on one. */
  onKeep?: () => void;
  /** "Testar no feed": a picture or a video in a scroll test (docs/adr/doug-0191-scroll-test.md). */
  onScrollTest?: () => void;
}

function ArtifactMoreMenuButton({
  artifact,
  plain,
  buildEntries,
  options,
}: {
  artifact: Artifact;
  plain?: boolean;
  buildEntries: ArtifactEntriesBuilder;
  options: ArtifactMenuOptions;
}) {
  const { t } = useTranslation();
  const label = t("artifacts.more", { title: artifact.title });
  return (
    <LazyMenu
      align="end"
      label={label}
      trigger={
        plain ? (
          <Button iconOnly icon="more" aria-label={label} title={t("artifacts.moreShort")} />
        ) : (
          <Button size="sm" variant="ghost" iconOnly icon="more" aria-label={label} title={t("artifacts.moreShort")} />
        )
      }
    >
      {() => <MenuEntries entries={buildEntries(artifact, options)} />}
    </LazyMenu>
  );
}

function ArtifactMoreMenuOwn({
  artifact,
  plain,
  options,
}: {
  artifact: Artifact;
  plain?: boolean;
  options: ArtifactMenuOptions;
}) {
  const entries = useArtifactEntries();
  return (
    <>
      <ArtifactMoreMenuButton artifact={artifact} plain={plain} buildEntries={entries} options={options} />
      {entries.dialog}
    </>
  );
}

/** "…" on a file (viewer header, Drive rows, the details): its actions (`useArtifactEntries`). */
export function ArtifactMoreMenu({
  artifact,
  plain,
  entries,
  ...options
}: {
  artifact: Artifact;
  /** A full-size bordered button, matching the plain buttons it sits beside (the details' actions). */
  plain?: boolean;
  /** Shared builder hoisted by a list page so each row avoids mounting its own share dialog and query observers. */
  entries?: ArtifactEntriesBuilder;
} & ArtifactMenuOptions) {
  if (entries) {
    return <ArtifactMoreMenuButton artifact={artifact} plain={plain} buildEntries={entries} options={options} />;
  }
  return <ArtifactMoreMenuOwn artifact={artifact} plain={plain} options={options} />;
}
