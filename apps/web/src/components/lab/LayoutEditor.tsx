import { RAIL_FIXED, railSplit, withRailPage } from "@dougbot/client/lib/rail-pages";
import { placeAmong } from "@dougbot/client/lib/sidebar-view";
import { Button, Dialog, DialogBody, DialogFooter, Icon, Segmented } from "@dougbot/ui";
import { type PointerEvent as ReactPointerEvent, useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { useAncestorFlag } from "@/lib/dom-flag";
import { useSidebarLimits, useSidebarWidth } from "@/lib/sidebar-width";
import { DEFAULT_LAYOUT, useCustomLayout } from "./custom-layout";
import { RailCaption } from "./RailLabel";
import { RailPageChoices, type RailSetupPage } from "./RailSetup";

export function LayoutNotice({ close }: { close: () => void }) {
  const { t } = useTranslation();
  const editor = useCustomLayout();
  if (!editor) return null;
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
      title={t("shell.customMode.title")}
      closeLabel={t("common.close")}
    >
      <DialogBody>{t("shell.customMode.notice")}</DialogBody>
      <DialogFooter>
        <Button onClick={close}>{t("common.cancel")}</Button>
        <Button
          variant="primary"
          onClick={() => {
            close();
            editor.begin();
          }}
        >
          {t("common.continue")}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}

type Pages = { pages: readonly RailSetupPage[]; byDefault: readonly string[] };

export function LayoutEditor({ pages, byDefault }: Pages) {
  const { t } = useTranslation();
  const editor = useCustomLayout();
  const width = useSidebarWidth("lab", editor?.layout.chatWidth);
  const limits = useSidebarLimits("lab");
  const panel = useRef<HTMLElement>(null);
  useAncestorFlag(panel, ".shell", "data-layout-editing", Boolean(editor));
  useEffect(() => {
    panel.current?.focus({ preventScroll: true });
  }, []);
  if (!editor) return null;
  const { layout, change, saving, failed, save, close } = editor;
  const sides = (["left", "right"] as const).map((value) => ({ value, label: t(`shell.sidebarSetup.sides.${value}`) }));
  return (
    <section ref={panel} tabIndex={-1} className="layout-editor" aria-label={t("shell.customMode.title")}>
      <div className="layout-editor__body" inert={saving}>
        <div className="layout-editor__content">
          <h1>{t("shell.customMode.title")}</h1>
          <p>{t("shell.customMode.hint")}</p>
          <div className="sidebar-setup__looks">
            {(["railSide", "chatSide"] as const).map((key) => {
              const label = key === "railSide" ? t("lab.pages") : t("lab.conversations");
              return (
                <div key={key} className="settings-row">
                  <span className="settings-row__label">{label}</span>
                  <Segmented
                    size="sm"
                    label={label}
                    options={sides}
                    value={layout[key] ?? DEFAULT_LAYOUT[key]}
                    onValueChange={(side) => change({ [key]: side })}
                  />
                </div>
              );
            })}
            <label className="settings-row">
              <span className="settings-row__label">{t("shell.resizeNav")}</span>
              <span className="layout-editor__width">
                <input
                  type="range"
                  min={limits.min}
                  max={limits.max}
                  value={width}
                  aria-label={t("shell.resizeNav")}
                  onChange={(event) => change({ chatWidth: event.currentTarget.valueAsNumber })}
                />
                <span>{width} px</span>
              </span>
            </label>
            <div className="settings-row">
              <span className="settings-row__label">{t("shell.customMode.avatars")}</span>
              <Segmented
                size="sm"
                label={t("shell.customMode.avatars")}
                value={layout.avatarSize ?? "medium"}
                onValueChange={(avatarSize) => change({ avatarSize })}
                options={[
                  { value: "small", label: t("widgets.sizeNames.s") },
                  { value: "medium", label: t("widgets.sizeNames.m") },
                  { value: "large", label: t("widgets.sizeNames.l") },
                ]}
              />
            </div>
            <div className="settings-row">
              <span className="settings-row__label">{t("shell.sidebarSetup.look")}</span>
              <Segmented
                size="sm"
                label={t("shell.sidebarSetup.look")}
                value={layout.railLook ?? "icons"}
                onValueChange={(railLook) => change({ railLook })}
                options={[
                  { value: "icons", label: t("shell.sidebarSetup.looks.icons") },
                  { value: "names", label: t("shell.sidebarSetup.looks.names") },
                ]}
              />
            </div>
          </div>
          <RailPageChoices
            pages={pages}
            byDefault={byDefault}
            rail={layout.rail}
            save={(next) => change({ rail: next(layout.rail) })}
          />
        </div>
      </div>
      {failed && <p role="alert">{t("shell.customMode.failed")}</p>}
      <div className="layout-editor__actions">
        <Button variant="ghost" icon="undo" disabled={saving} onClick={() => change(DEFAULT_LAYOUT)}>
          {t("shell.customMode.reset")}
        </Button>
        <Button disabled={saving} onClick={close}>
          {t("common.cancel")}
        </Button>
        <Button variant="primary" loading={saving} onClick={save}>
          {t("common.save")}
        </Button>
      </div>
    </section>
  );
}

/** Pressing a grip is also the keyboard/touch shortcut. Only a genuine drag consumes the following click. */
function useGrab() {
  const cancel = useRef<(() => void) | null>(null);
  const moved = useRef(false);
  useEffect(() => () => cancel.current?.(), []);
  const start = (
    e: ReactPointerEvent<HTMLButtonElement>,
    move: (event: PointerEvent) => void,
    finish: (drop: boolean) => void,
  ) => {
    if (e.button !== 0 || cancel.current) return;
    const grip = e.currentTarget;
    const { pointerId, clientX, clientY } = e;
    moved.current = false;
    const drag = (event: PointerEvent) => {
      if (event.pointerId !== pointerId) return;
      if (!moved.current && Math.hypot(event.clientX - clientX, event.clientY - clientY) < 5) return;
      moved.current = true;
      move(event);
    };
    const stop = (drop: boolean) => {
      window.removeEventListener("pointermove", drag);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", abort);
      window.removeEventListener("blur", abort);
      window.removeEventListener("keydown", onEscape, true);
      grip.removeEventListener("lostpointercapture", abort);
      cancel.current = null;
      if (moved.current) finish(drop);
    };
    const up = (event: PointerEvent) => {
      if (event.pointerId === pointerId) stop(true);
    };
    const abort = () => stop(false);
    const onEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        abort();
      }
    };
    cancel.current = abort;
    grip.setPointerCapture(pointerId);
    grip.addEventListener("lostpointercapture", abort);
    window.addEventListener("pointermove", drag);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", abort);
    window.addEventListener("blur", abort);
    window.addEventListener("keydown", onEscape, true);
  };
  return { start, moved };
}

export function ColumnGrip({ column }: { column: "chatSide" | "railSide" }) {
  const { t } = useTranslation();
  const editor = useCustomLayout();
  const grab = useGrab();
  if (!editor?.editing) return null;
  const chat = column === "chatSide";
  const side = editor.layout[column] ?? DEFAULT_LAYOUT[column];
  const next = side === "left" ? "right" : "left";
  const name = chat ? t("lab.conversations") : t("lab.pages");
  return (
    <button
      type="button"
      className="layout-grip"
      disabled={editor.saving}
      aria-label={`${name} · ${t(`shell.sidebarSetup.sides.${next}`)}`}
      onClick={(e) => {
        if (!e.detail || !grab.moved.current) editor.change({ [column]: next });
      }}
      onPointerDown={(e) => {
        const nav = e.currentTarget.closest("nav");
        if (!nav) return;
        let target = side;
        grab.start(
          e,
          (event) => {
            target = event.clientX < window.innerWidth / 2 ? "left" : "right";
            nav.style.translate = `${event.clientX - e.clientX}px 0`;
            nav.dataset.layoutLifted = "";
            document.body.dataset.layoutDrop = target;
            document.body.dataset.layoutDestination = t(`shell.sidebarSetup.sides.${target}`);
          },
          (drop) => {
            delete document.body.dataset.layoutDrop;
            delete nav.dataset.layoutLifted;
            delete document.body.dataset.layoutDestination;
            nav.style.removeProperty("translate");
            if (drop) editor.change({ [column]: target });
          },
        );
      }}
    >
      <Icon name="grip" size={16} />
      {chat && name}
    </button>
  );
}

export function EditablePages({ pages, byDefault }: Pages) {
  const editor = useCustomLayout();
  const grab = useGrab();
  if (!editor) return null;
  const { layout } = editor;
  const { bar } = railSplit(pages, layout.rail, byDefault);
  const shown = bar.filter((p) => p.id !== RAIL_FIXED).map((p) => p.id);
  return (
    <div className="lab-rail__group">
      <ColumnGrip column="railSide" />
      {bar.map((p) => (
        <button
          type="button"
          key={p.id}
          className="lab-rail__button"
          data-layout-icon={p.id}
          data-rail-label={p.label}
          data-no-tip=""
          aria-label={p.label}
          disabled={editor.saving || p.id === RAIL_FIXED}
          onClick={(e) => {
            if (e.detail && grab.moved.current) return;
            const row = document.querySelector<HTMLElement>(`.layout-editor [data-page="${p.id}"]`);
            row?.scrollIntoView?.({ block: "center" });
            row?.querySelector<HTMLElement>('[aria-checked="true"]')?.focus({ preventScroll: true });
          }}
          onPointerDown={(e) => {
            const item = e.currentTarget;
            const slots = [
              ...(item.parentElement?.querySelectorAll<HTMLElement>("[data-layout-icon]:not([disabled])") ?? []),
            ];
            const from = slots.indexOf(item);
            if (from < 0) return;
            const boxes = slots.map((el) => el.getBoundingClientRect());
            const centers = boxes.map((box) => box.top + box.height / 2);
            const origin = boxes[from];
            if (!origin) return;
            let to = from;
            grab.start(
              e,
              (event) => {
                const dy = event.clientY - e.clientY;
                const center = origin.top + origin.height / 2 + dy;
                to = centers.reduce(
                  (best, y, i) => (Math.abs(y - center) < Math.abs((centers[best] ?? 0) - center) ? i : best),
                  from,
                );
                item.parentElement?.setAttribute("data-sorting", "");
                item.dataset.layoutLifted = "";
                slots.forEach((el, i) => {
                  const at = i < from && i >= to ? i + 1 : i > from && i <= to ? i - 1 : i;
                  el.style.translate = `0 ${i === from ? dy : (boxes[at]?.top ?? 0) - (boxes[i]?.top ?? 0)}px`;
                });
              },
              (drop) => {
                item.parentElement?.removeAttribute("data-sorting");
                delete item.dataset.layoutLifted;
                for (const el of slots) el.style.removeProperty("translate");
                if (!drop || from === to) return;
                const rail = withRailPage(layout.rail, p.id, false, byDefault);
                rail.splice(placeAmong(rail, shown, p.id, to), 0, p.id);
                editor.change({ rail });
              },
            );
          }}
        >
          {p.mark ?? <Icon name={p.icon} />}
          {layout.railLook === "names" && <RailCaption>{p.label}</RailCaption>}
        </button>
      ))}
    </div>
  );
}
