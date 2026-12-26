import type { Artifact, ArtifactAuthor, ArtifactKind } from "@dougbot/client";
import { isLiveFileKind } from "@dougbot/client";
import { KIND_ICON } from "@dougbot/client/lib/artifacts";
import { fileIcon } from "@dougbot/client/lib/files";
import { relativeTime } from "@dougbot/client/lib/format";
import { Checkbox, cx, Icon, type IconName } from "@dougbot/ui";
import { type DragEvent, type MouseEvent, memo } from "react";
import { useTranslation } from "react-i18next";
import { ActorAvatar } from "@/components/AgentAvatar";
import { type ArtifactEntriesBuilder, ArtifactMoreMenu } from "@/components/artifacts/ArtifactActions";
import { entityMenu } from "@/lib/entity-menu";
import { DrivePreview } from "./DrivePreview";

const DRAFT_FMT_CACHE = new Map<string, Intl.DateTimeFormat>();

function draftDateFormatter(locale: string): Intl.DateTimeFormat {
  let fmt = DRAFT_FMT_CACHE.get(locale);
  if (!fmt) {
    if (DRAFT_FMT_CACHE.size >= 32) DRAFT_FMT_CACHE.clear();
    fmt = new Intl.DateTimeFormat(locale, { day: "numeric", month: "short" });
    DRAFT_FMT_CACHE.set(locale, fmt);
  }
  return fmt;
}

/** Shift on a checkbox picks the range from the last pick, as Shift on a title does. */
const shiftRange = (e: MouseEvent<HTMLButtonElement>, a: Artifact, onPick: ItemProps["onPick"]) => {
  if (!e.shiftKey) return;
  e.preventDefault();
  onPick(a, e);
};

/** The kind's icon; uploaded files by their name (the list has no content type). */
export const itemIcon = (a: Pick<Artifact, "kind" | "title">): IconName =>
  a.kind === "file" ? fileIcon(a.title) : (KIND_ICON[a.kind as ArtifactKind] ?? "file");

export interface ItemProps {
  artifact: Artifact;
  selected: boolean;
  /** Author name resolver hoisted from DrivePage so each row avoids subscribing to directory. */
  authorName: (a: ArtifactAuthor) => string;
  /** Menu entries builder hoisted from DrivePage so each row avoids mounting its own ShareDialog. */
  entries: ArtifactEntriesBuilder;
  /** Where it came from: "#eng", "DM com Theo", "sem canal". */
  channelName: (a: Artifact) => string;
  /** A click: the file opens, or selection with Shift / ⌘ / while selecting. Shift on a checkbox comes here too. */
  onPick: (a: Artifact, e: MouseEvent) => void;
  onToggle: (a: Artifact) => void;
  /** The viewer, from the menu's "Abrir". */
  onOpen: (a: Artifact) => void;
  onDelete: (a: Artifact) => void;
  /** "Mover para…" a folder; absent: the viewer can't file files. */
  onMove?: (a: Artifact) => void;
  /** "Manter" a draft. */
  onKeep?: (a: Artifact) => void;
  /** A drag starts: the page says what it carries (this file, or the selection it is in). */
  onDragStart?: (a: Artifact, e: DragEvent) => void;
}

/** "Rascunho": it goes to the trash on its own unless worked on again or kept. */
function DraftMark({ a }: { a: Artifact }) {
  const { t, i18n } = useTranslation();
  if (!a.expiresAt) return null;
  const day = draftDateFormatter(i18n.language).format(new Date(a.expiresAt));
  return (
    <span className="drive-draft" title={t("drive.draftUntil", { date: day })}>
      {t("drive.draft")}
    </span>
  );
}

/** A card's or row's right click and menu key: the same actions as its "…", with open and download first. */
function itemMenuProps(
  entries: ArtifactEntriesBuilder,
  a: Artifact,
  onOpen: (a: Artifact) => void,
  onDelete: (a: Artifact) => void,
  onMove?: (a: Artifact) => void,
  onKeep?: (a: Artifact) => void,
) {
  return entityMenu(() => [
    { kind: "header", label: a.title },
    ...entries(a, {
      onOpen: () => onOpen(a),
      onDelete: () => onDelete(a),
      download: true,
      onMove: onMove && (() => onMove(a)),
      onKeep: onKeep && (() => onKeep(a)),
    }),
  ]);
}

/**
 * A grid card: the real preview, the kind (and version, but for a live file, whose versions are checkpoints behind it:
 * ADR 0196 §7) on glass, the title,
 * who made it, where and when. The title's button stretches over the card;
 * the checkbox sits above it.
 */
export const DriveCard = memo(function DriveCard({
  artifact: a,
  selected,
  authorName,
  entries,
  channelName,
  onPick,
  onToggle,
  onOpen,
  onDelete,
  onMove,
  onKeep,
  onDragStart,
}: ItemProps) {
  const { t, i18n } = useTranslation();
  const name = authorName(a.createdBy);
  const menuProps = itemMenuProps(entries, a, onOpen, onDelete, onMove, onKeep);
  return (
    <article
      className={cx("drive-card", selected && "drive-card--selected")}
      data-kind={a.kind}
      draggable={Boolean(onDragStart)}
      onDragStart={onDragStart && ((e) => onDragStart(a, e))}
      {...menuProps}
    >
      <DrivePreview artifact={a} />
      <span className="drive-card__kind">
        <Icon name={itemIcon(a)} size={14} />
        <span>
          {t(`artifacts.kind.${a.kind}`)}
          {a.version > 1 && !isLiveFileKind(a.kind) && ` · ${t("artifacts.version", { version: a.version })}`}
        </span>
      </span>
      <div className="drive-card__body">
        <div className="drive-card__head">
          <button
            type="button"
            className="drive-card__title drive-hit"
            // A live file opens its own page, the rest the viewer (a dialog).
            aria-haspopup={isLiveFileKind(a.kind) ? undefined : "dialog"}
            onClick={(e) => onPick(a, e)}
          >
            {a.title}
          </button>
          <span className="drive-card__more">
            <ArtifactMoreMenu
              artifact={a}
              entries={entries}
              onOpen={() => onOpen(a)}
              onDelete={() => onDelete(a)}
              onMove={onMove && (() => onMove(a))}
              onKeep={onKeep && (() => onKeep(a))}
            />
          </span>
        </div>
        <DraftMark a={a} />
        <span className="drive-card__meta">
          <ActorAvatar size="xs" actor={a.createdBy} name={name} />
          <span className="drive-card__name">{name}</span>
          <span className="drive-card__where">{channelName(a)}</span>
          <time className="drive-card__when tabular" dateTime={a.updatedAt}>
            {relativeTime(t, i18n.language, a.updatedAt)}
          </time>
        </span>
      </div>
      <Checkbox
        className="drive-check"
        checked={selected}
        onCheckedChange={() => onToggle(a)}
        onClick={(e) => shiftRange(e, a, onPick)}
        aria-label={t("drive.select", { title: a.title })}
      />
    </article>
  );
});

/** A list row: checkbox, small preview + title, who, where, when, "…". */
export const DriveRow = memo(function DriveRow({
  artifact: a,
  selected,
  authorName,
  entries,
  channelName,
  onPick,
  onToggle,
  onOpen,
  onDelete,
  onMove,
  onKeep,
  onDragStart,
}: ItemProps) {
  const { t, i18n } = useTranslation();
  const name = authorName(a.createdBy);
  const when = relativeTime(t, i18n.language, a.updatedAt);
  const menuProps = itemMenuProps(entries, a, onOpen, onDelete, onMove, onKeep);
  return (
    <li
      className={cx("drive-row", selected && "drive-row--selected")}
      data-kind={a.kind}
      draggable={Boolean(onDragStart)}
      onDragStart={onDragStart && ((e) => onDragStart(a, e))}
      {...menuProps}
    >
      <Checkbox
        className="drive-check"
        checked={selected}
        onCheckedChange={() => onToggle(a)}
        onClick={(e) => shiftRange(e, a, onPick)}
        aria-label={t("drive.select", { title: a.title })}
      />
      <span className="drive-row__name">
        <DrivePreview artifact={a} size="sm" />
        <span className="drive-row__text">
          <button
            type="button"
            className="drive-row__title drive-hit"
            aria-haspopup={isLiveFileKind(a.kind) ? undefined : "dialog"}
            onClick={(e) => onPick(a, e)}
          >
            {a.title}
          </button>
          <span className="drive-row__sub">
            <Icon name={itemIcon(a)} size={14} />
            <span className="drive-row__subtext">
              {t(`artifacts.kind.${a.kind}`)}
              {a.version > 1 && !isLiveFileKind(a.kind) && ` · ${t("artifacts.version", { version: a.version })}`}
              <span className="drive-row__mobile">{` · ${name}`}</span>
            </span>
            <span className="drive-row__mobile">· {when}</span>
            <DraftMark a={a} />
          </span>
        </span>
      </span>
      <span className="drive-row__who">
        <ActorAvatar size="xs" actor={a.createdBy} name={name} />
        <span>{name}</span>
      </span>
      <span className="drive-row__where">{channelName(a)}</span>
      <time className="drive-row__when tabular" dateTime={a.updatedAt}>
        {when}
      </time>
      <span className="drive-row__more">
        <ArtifactMoreMenu
          artifact={a}
          entries={entries}
          onOpen={() => onOpen(a)}
          onDelete={() => onDelete(a)}
          onMove={onMove && (() => onMove(a))}
          onKeep={onKeep && (() => onKeep(a))}
        />
      </span>
    </li>
  );
});
