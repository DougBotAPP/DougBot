import { Button, Icon, type IconName, isApple, Menu, MenuItem, MenuSeparator, useScrollSides } from "@dougbot/ui";
import { useRef } from "react";
import { useTranslation } from "react-i18next";
import { useRoving } from "../roving";
import { toolKeys as docKeys, keep, LinkButton, toolButton } from "../toolbar";
import type { DocFormat, DocStyle } from "./commands";
import "../slides/slides.css";
import "../spreadsheet/sheet.css";

/**
 * The document's toolbar (ADR 0200), in the spreadsheet's look (`sheet-tools`): undo and redo | the block's style
 * ("Text ▾": text, headings 1 to 3, quote, code) | bold, italic, underline, strikethrough | lists, quote, code |
 * link, picture, table. One row of 32 px buttons scrolling sideways when it doesn't fit, a single tab stop moved with
 * the arrow keys; every tip says the button's name and its keys. The picture and table buttons turn into menus of what
 * to do with the picture or the table the caret is on.
 */

export interface DocToolbarProps {
  format: DocFormat;
  canUndo: boolean;
  canRedo: boolean;
  /** Pictures on their way in. */
  uploading: number;
  /** The table the caret is in has a header row. */
  header: boolean;
  onUndo(): void;
  onRedo(): void;
  onStyle(style: DocStyle): void;
  onMark(mark: "bold" | "italic" | "underline" | "strike"): void;
  onList(kind: "bullet" | "ordered"): void;
  onLink(href: string | null): void;
  linkOpen: boolean;
  onLinkOpenChange(open: boolean): void;
  onUpload(): void;
  onDrive(): void;
  onImageWidth(width: number | null): void;
  onRemoveImage(): void;
  onInsertTable(): void;
  onTable(action: TableAction): void;
  /** Focus goes back to the text after a menu. */
  onDone(): void;
}

export type TableAction =
  | "rowAbove"
  | "rowBelow"
  | "columnLeft"
  | "columnRight"
  | "deleteRow"
  | "deleteColumn"
  | "header"
  | "deleteTable";

export const DOC_STYLES: readonly DocStyle[] = ["text", "h1", "h2", "h3", "quote", "code"];

/** Widths a picture takes, as a share of the page (null: its own size). */
const WIDTHS: readonly { key: "small" | "medium" | "large" | "full" | "natural"; width: number | null }[] = [
  { key: "small", width: 1 / 3 },
  { key: "medium", width: 1 / 2 },
  { key: "large", width: 3 / 4 },
  { key: "full", width: 1 },
  { key: "natural", width: null },
];

export { docKeys };

/** The keys of a style in the menu (text and the headings have them). */
export function styleKeys(style: DocStyle): ReturnType<typeof docKeys> | null {
  if (style === "text") return docKeys("0", { alt: true });
  if (style === "h1" || style === "h2" || style === "h3") return docKeys(style.slice(1), { alt: true });
  return null;
}

export function DocToolbar(props: DocToolbarProps) {
  const { t } = useTranslation();
  const { format } = props;
  const bar = useRef<HTMLDivElement>(null);
  const sides = useScrollSides(bar);
  useRoving(bar);
  const apple = isApple();

  const tool = toolButton(props.onDone);

  const menuButton = (icon: IconName, name: string, pressed?: boolean) => (
    <Button
      size="sm"
      variant="ghost"
      className="sheet-tools__menu"
      aria-label={name}
      title={name}
      aria-pressed={pressed}
      onMouseDown={keep}
    >
      <Icon name={icon} size={20} />
      <Icon name="chevronDown" size={14} className="sheet-tools__chev" />
    </Button>
  );

  const sep = <span className="sheet-tools__sep" aria-hidden="true" />;
  const styleName = (style: DocStyle) => t(`live.doc.style.${style}`);
  const check = (on: boolean) => (on ? "check" : undefined);
  const blank = (on: boolean) => (on ? undefined : <span className="sheet-tools__blank" />);

  return (
    <div
      ref={bar}
      className="sheet-tools lf-doc__tools"
      data-sides={sides}
      role="toolbar"
      aria-label={t("live.doc.toolbar")}
      aria-orientation="horizontal"
    >
      {tool("undo", t("common.undo"), props.onUndo, { disabled: !props.canUndo, shortcut: docKeys("Z") })}
      {tool("redo", t("live.doc.redo"), props.onRedo, {
        disabled: !props.canRedo,
        shortcut: apple ? docKeys("Z", { shift: true }) : docKeys("Y"),
      })}
      {sep}
      <Menu
        label={t("live.doc.style.label")}
        onClosed={props.onDone}
        trigger={
          <Button
            size="sm"
            variant="ghost"
            className="sheet-tools__menu lf-doc__style"
            aria-label={`${t("live.doc.style.label")}: ${styleName(format.style)}`}
            title={t("live.doc.style.label")}
            onMouseDown={keep}
          >
            <span className="lf-doc__style-name">{styleName(format.style)}</span>
            <Icon name="chevronDown" size={14} className="sheet-tools__chev" />
          </Button>
        }
      >
        {DOC_STYLES.map((style) => (
          <MenuItem
            key={style}
            icon={check(format.style === style)}
            leading={blank(format.style === style)}
            hint={styleKeys(style)?.shown}
            onSelect={() => props.onStyle(style)}
          >
            <span className="lf-doc__style-item" data-style={style}>
              {styleName(style)}
            </span>
          </MenuItem>
        ))}
      </Menu>
      {sep}
      {tool("bold", t("live.doc.bold"), () => props.onMark("bold"), {
        pressed: format.bold,
        shortcut: docKeys("B"),
      })}
      {tool("italic", t("live.doc.italic"), () => props.onMark("italic"), {
        pressed: format.italic,
        shortcut: docKeys("I"),
      })}
      {tool("underline", t("live.doc.underline"), () => props.onMark("underline"), {
        pressed: format.underline,
        shortcut: docKeys("U"),
      })}
      {tool("strike", t("live.doc.strike"), () => props.onMark("strike"), {
        pressed: format.strike,
        shortcut: docKeys("X", { shift: true }),
      })}
      {sep}
      {tool("bulletList", t("live.doc.bulletList"), () => props.onList("bullet"), {
        pressed: format.list === "bullet",
        shortcut: docKeys("8", { shift: true }),
      })}
      {tool("numberedList", t("live.doc.numberedList"), () => props.onList("ordered"), {
        pressed: format.list === "ordered",
        shortcut: docKeys("7", { shift: true }),
      })}
      {tool("quote", t("live.doc.quote"), () => props.onStyle("quote"), { pressed: format.style === "quote" })}
      {tool("codeBlock", t("live.doc.codeBlock"), () => props.onStyle("code"), { pressed: format.style === "code" })}
      {sep}
      <LinkButton
        editor="doc"
        current={format.link}
        open={props.linkOpen}
        onOpenChange={props.onLinkOpenChange}
        onLink={props.onLink}
        onDone={props.onDone}
        shortcut={docKeys("K")}
      />
      {format.image ? (
        <Menu
          label={t("live.doc.image.menu")}
          onClosed={props.onDone}
          trigger={menuButton("image", t("live.doc.image.menu"), true)}
        >
          {WIDTHS.map(({ key, width }) => (
            <MenuItem key={key} leading={blank(false)} onSelect={() => props.onImageWidth(width)}>
              {t(`live.doc.image.${key}`)}
            </MenuItem>
          ))}
          <MenuSeparator />
          <MenuItem icon="trash" danger onSelect={props.onRemoveImage}>
            {t("live.doc.image.remove")}
          </MenuItem>
        </Menu>
      ) : (
        <Menu
          label={t("live.doc.image.add")}
          onClosed={props.onDone}
          trigger={menuButton("image", t("live.doc.image.add"))}
        >
          <MenuItem icon="upload" onSelect={props.onUpload}>
            {t("live.doc.image.upload")}
          </MenuItem>
          <MenuItem icon="drive" onSelect={props.onDrive}>
            {t("live.doc.image.drive")}
          </MenuItem>
        </Menu>
      )}
      {format.table ? (
        <Menu
          label={t("live.doc.table.menu")}
          onClosed={props.onDone}
          trigger={menuButton("table", t("live.doc.table.menu"), true)}
        >
          <MenuItem icon="arrowUp" onSelect={() => props.onTable("rowAbove")}>
            {t("live.doc.table.rowAbove")}
          </MenuItem>
          <MenuItem icon="arrowDown" onSelect={() => props.onTable("rowBelow")}>
            {t("live.doc.table.rowBelow")}
          </MenuItem>
          <MenuItem icon="chevronLeft" onSelect={() => props.onTable("columnLeft")}>
            {t("live.doc.table.columnLeft")}
          </MenuItem>
          <MenuItem icon="chevronRight" onSelect={() => props.onTable("columnRight")}>
            {t("live.doc.table.columnRight")}
          </MenuItem>
          <MenuSeparator />
          <MenuItem icon={check(props.header)} leading={blank(props.header)} onSelect={() => props.onTable("header")}>
            {t("live.doc.table.header")}
          </MenuItem>
          <MenuSeparator />
          <MenuItem icon="dash" onSelect={() => props.onTable("deleteRow")}>
            {t("live.doc.table.deleteRow")}
          </MenuItem>
          <MenuItem icon="dash" onSelect={() => props.onTable("deleteColumn")}>
            {t("live.doc.table.deleteColumn")}
          </MenuItem>
          <MenuItem icon="trash" danger onSelect={() => props.onTable("deleteTable")}>
            {t("live.doc.table.deleteTable")}
          </MenuItem>
        </Menu>
      ) : (
        tool("table", t("live.doc.table.insert"), props.onInsertTable)
      )}
      {props.uploading > 0 && (
        <span className="lf-doc__busy" role="status">
          {t("live.doc.image.uploading", { count: props.uploading })}
        </span>
      )}
    </div>
  );
}
