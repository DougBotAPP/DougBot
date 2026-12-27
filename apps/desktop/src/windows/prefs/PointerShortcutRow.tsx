import { Button, Dialog, DialogBody, DialogFooter, Icon, Kbd, Select, Switch } from "@dougbot/ui";
import { type KeyboardEvent, memo, useEffect, useEffectEvent, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  defaultHold,
  type HoldControl,
  holdDelays,
  holdKeys,
  type PointerShortcutKind,
  type PointerShortcutSettings,
  pointShortcutFromKey,
  SHORTCUT_POINT,
  SHORTCUT_QUICK,
  shortcutModifiers,
  validPointShortcut,
} from "../../../electron/shared/pointer-shortcut";
import { useHost } from "../../app";
import { hintFor, PrefRow } from "../../ui/settings";
import { useToast } from "../../ui/Toast";
import "./pointer-shortcut.css";

export function useShortcutKeys() {
  const { t } = useTranslation();
  const { platform } = useHost();
  const mac = platform === "mac";
  const labels: Record<string, string> = {
    Control: "Ctrl",
    Alt: mac ? "Option" : "Alt",
    Super: mac ? "Cmd" : platform === "windows" ? "Win" : "Super",
    Space: t("desktop.prefs.pointer.space"),
    Up: "↑",
    Down: "↓",
    Left: "←",
    Right: "→",
  };
  return (accelerator: string) => accelerator.split("+").map((part) => labels[part] ?? part);
}

export const PointerShortcutRow = memo(function PointerShortcutRow() {
  const { t } = useTranslation();
  const host = useHost();
  const toast = useToast();
  const keys = useShortcutKeys();
  const [settings, setSettings] = useState<PointerShortcutSettings | null>(null);
  const [editor, setEditor] = useState<{ kind: PointerShortcutKind; mode: "record" | "test" } | null>(null);
  const [busy, setBusy] = useState(false);
  const showLoadError = useEffectEvent(() => toast(t("desktop.common.error"), "alert"));
  useEffect(() => {
    let live = true;
    host
      .pointerShortcuts()
      .then((value) => {
        if (live) setSettings(value);
      })
      .catch(() => {
        if (live) showLoadError();
      });
    return () => {
      live = false;
    };
  }, [host]);

  const toggle = async (on: boolean) => {
    setBusy(true);
    try {
      setSettings(await host.setPointerShortcuts({ on }));
    } catch {
      toast(t("desktop.common.error"), "alert");
    } finally {
      setBusy(false);
    }
  };

  const windows = host.platform === "windows";
  const control = settings?.holdControl ?? defaultHold;
  const toggleHold = async (holdToPoint: boolean, change?: Partial<HoldControl>) => {
    setBusy(true);
    try {
      setSettings(
        await host.setPointerShortcuts({ holdToPoint, ...(change && { holdControl: { ...control, ...change } }) }),
      );
    } catch {
      toast(t("desktop.common.error"), "alert");
    } finally {
      setBusy(false);
    }
  };

  const pointTitle = t("desktop.prefs.pointer.title");
  const quickTitle = t("desktop.prefs.pointer.quickTitle");
  const altKey = keys("Alt")[0];
  const holdTitle = windows
    ? t("desktop.prefs.pointer.triggerTitle")
    : t("desktop.prefs.pointer.holdTitle", { key: altKey });
  const pointLabel = keys(settings?.accelerator ?? SHORTCUT_POINT).join(" + ");
  const quickLabel = keys(settings?.quickAccelerator ?? SHORTCUT_QUICK).join(" + ");
  const disabled = !settings?.on || busy;
  const hasHold = host.platform !== "linux";
  return (
    <>
      <PrefRow
        title={pointTitle}
        hint={hintFor(t, pointTitle, t("desktop.prefs.pointer.hint"))}
        htmlFor="pointer-shortcuts"
        desc={settings?.on && !settings.registered && t("desktop.prefs.pointer.unavailable")}
        end={
          <div className="dk-shortcut-actions">
            <Button
              size="sm"
              icon="edit"
              aria-label={t("desktop.prefs.pointer.edit", { keys: pointLabel })}
              aria-haspopup="dialog"
              disabled={disabled}
              onClick={() => setEditor({ kind: "point", mode: "record" })}
            >
              {pointLabel}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              aria-haspopup="dialog"
              disabled={disabled}
              onClick={() => setEditor({ kind: "point", mode: "test" })}
            >
              {t("desktop.prefs.pointer.test")}
            </Button>
            <Switch
              id="pointer-shortcuts"
              aria-describedby="pointer-shortcuts-hint"
              checked={!!settings?.on}
              disabled={!settings || busy}
              onCheckedChange={toggle}
            />
          </div>
        }
      />
      <PrefRow
        title={quickTitle}
        hint={hintFor(t, quickTitle, t("desktop.prefs.pointer.quickHint"))}
        desc={settings?.on && !settings.quickRegistered && t("desktop.prefs.pointer.unavailable")}
        end={
          <div className="dk-shortcut-actions">
            <Button
              size="sm"
              icon="edit"
              aria-label={t("desktop.prefs.pointer.editQuick", { keys: quickLabel })}
              aria-haspopup="dialog"
              disabled={disabled}
              onClick={() => setEditor({ kind: "quick", mode: "record" })}
            >
              {quickLabel}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              aria-haspopup="dialog"
              disabled={disabled}
              onClick={() => setEditor({ kind: "quick", mode: "test" })}
            >
              {t("desktop.prefs.pointer.test")}
            </Button>
          </div>
        }
      />
      {hasHold && (
        <PrefRow
          title={holdTitle}
          hint={hintFor(
            t,
            holdTitle,
            windows ? t("desktop.prefs.pointer.triggerHint") : t("desktop.prefs.pointer.holdHint", { key: altKey }),
          )}
          htmlFor="pointer-hold"
          end={
            <Switch
              id="pointer-hold"
              aria-describedby="pointer-hold-hint"
              checked={!!settings?.holdToPoint}
              disabled={disabled}
              onCheckedChange={(on) => toggleHold(on)}
            />
          }
        />
      )}
      {windows && settings && (
        <>
          <PrefRow
            title={t("desktop.prefs.pointer.triggerKey")}
            htmlFor="pointer-trigger-key"
            end={
              <Select
                id="pointer-trigger-key"
                size="sm"
                align="end"
                disabled={disabled}
                value={control.key}
                options={holdKeys.map((key) => ({
                  value: key,
                  label:
                    key === "RightAlt"
                      ? t("desktop.prefs.pointer.rightAlt")
                      : key === "Mouse4" || key === "Mouse5"
                        ? t("desktop.prefs.pointer.mouseButton", { number: key.slice(-1) })
                        : key,
                }))}
                onValueChange={(value) => {
                  const key = holdKeys.find((item) => item === value);
                  if (key) void toggleHold(settings.holdToPoint, { key });
                }}
              />
            }
          />
          <PrefRow
            title={t("desktop.prefs.pointer.triggerDelay")}
            htmlFor="pointer-trigger-delay"
            end={
              <Select
                id="pointer-trigger-delay"
                size="sm"
                align="end"
                disabled={disabled}
                value={String(control.delay)}
                options={holdDelays.map((ms) => ({ value: String(ms), label: `${ms} ms` }))}
                onValueChange={(value) => {
                  const delay = holdDelays.find((ms) => String(ms) === value);
                  if (delay) void toggleHold(settings.holdToPoint, { delay });
                }}
              />
            }
          />
          <PrefRow
            title={t("desktop.prefs.pointer.triggerToggle")}
            htmlFor="pointer-trigger-toggle"
            end={
              <Switch
                id="pointer-trigger-toggle"
                checked={control.toggle}
                disabled={disabled}
                onCheckedChange={(toggle) => toggleHold(settings.holdToPoint, { toggle })}
              />
            }
          />
        </>
      )}
      {editor && settings && (
        <ShortcutEditor
          kind={editor.kind}
          current={editor.kind === "quick" ? settings.quickAccelerator : settings.accelerator}
          other={editor.kind === "quick" ? settings.accelerator : settings.quickAccelerator}
          test={editor.mode === "test"}
          onClose={() => setEditor(null)}
          onSave={(value) => {
            setSettings(value);
            setEditor(null);
          }}
        />
      )}
    </>
  );
});

type Phase = "checking" | "ready" | "tested" | "unavailable" | "error";

export function ShortcutEditor({
  kind,
  current,
  other,
  test,
  onClose,
  onSave,
}: {
  kind: PointerShortcutKind;
  current: string;
  other: string;
  test: boolean;
  onClose: () => void;
  onSave: (value: PointerShortcutSettings) => void;
}) {
  const { t } = useTranslation();
  const keys = useShortcutKeys();
  const host = useHost();
  const toast = useToast();
  const field = useRef<HTMLButtonElement>(null);
  const pending = useRef<string | null>(null);
  const [draft, setDraft] = useState(test ? current : "");
  const [held, setHeld] = useState("");
  const [phase, setPhase] = useState<Phase>("checking");
  const [saving, setSaving] = useState(false);
  const fallback = kind === "quick" ? SHORTCUT_QUICK : SHORTCUT_POINT;
  const checking = phase === "checking";
  const recording = !draft || phase === "unavailable" || phase === "error";
  const ready = !!draft && (phase === "ready" || phase === "tested");
  const showing = held || draft ? keys(held || draft) : [];
  const openPointer = test && draft === current;

  const clearHeld = () => {
    pending.current = null;
    setHeld("");
  };

  const select = (accelerator: string) => {
    clearHeld();
    if (accelerator && !validPointShortcut(accelerator, other)) {
      setDraft("");
      setPhase("unavailable");
      return;
    }
    setDraft(accelerator);
    setPhase("checking");
    field.current?.focus();
  };

  const pressed = useEffectEvent((accelerator: string) => {
    if (saving) return;
    if (recording) select(accelerator);
    else if (ready && accelerator === draft) setPhase("tested");
  });
  const close = useEffectEvent(() => onClose());
  useEffect(() => {
    const unsubscribe = host.onPointerShortcut(pressed);
    window.addEventListener("blur", close);
    return () => {
      unsubscribe();
      window.removeEventListener("blur", close);
      void host.previewPointerShortcut(null, kind).catch(() => {});
    };
  }, [host, kind]);
  useEffect(() => {
    if (!checking) return;
    let live = true;
    host
      .previewPointerShortcut(draft, kind)
      .then((ok) => {
        if (live) setPhase(ok ? "ready" : "unavailable");
      })
      .catch(() => {
        if (live) setPhase("error");
      });
    return () => {
      live = false;
    };
  }, [checking, draft, host, kind]);

  const handleKey = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (!recording || event.key === "Escape" || event.key === "Tab") return;
    event.preventDefault();
    event.stopPropagation();
    if (event.repeat || event.nativeEvent.isComposing) return;
    if (pending.current) {
      if (event.type === "keyup") select(pending.current);
      return;
    }
    if (event.type === "keydown") pending.current = pointShortcutFromKey(event);
    setHeld(validPointShortcut(pending.current, other) ? pending.current : shortcutModifiers(event).join("+"));
  };

  const save = async () => {
    if (!ready || saving) return;
    if (openPointer) {
      onClose();
      void host
        .pointerOpen(kind === "quick" ? "quick" : "pointing")
        .catch(() => toast(t("desktop.common.error"), "alert"));
      return;
    }
    setSaving(true);
    try {
      onSave(
        await host.setPointerShortcuts(
          kind === "quick" ? { on: true, quickAccelerator: draft } : { on: true, accelerator: draft },
        ),
      );
    } catch (error) {
      setSaving(false);
      setPhase(error === "shortcut_unavailable" ? "unavailable" : "error");
    }
  };

  const problem = phase === "unavailable" || phase === "error";
  const status =
    phase === "unavailable"
      ? t("desktop.prefs.pointer.unavailable")
      : phase === "error"
        ? t("desktop.common.error")
        : phase === "tested"
          ? t("desktop.prefs.pointer.success")
          : draft
            ? t("desktop.prefs.pointer.verify")
            : t("desktop.prefs.pointer.help", { example: keys("Control+Shift+Space").join(" + ") });

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !saving) onClose();
      }}
      title={t(kind === "quick" ? "desktop.prefs.pointer.dialogQuick" : "desktop.prefs.pointer.dialog")}
      closeLabel={t("desktop.common.close")}
      initialFocus={field}
      width={440}
    >
      <DialogBody>
        <Button
          ref={field}
          className="dk-shortcut-recorder"
          data-phase={phase}
          aria-label={
            showing.length
              ? t(kind === "quick" ? "desktop.prefs.pointer.editQuick" : "desktop.prefs.pointer.edit", {
                  keys: showing.join(" + "),
                })
              : t("desktop.prefs.pointer.record")
          }
          aria-describedby="pointer-shortcut-status"
          disabled={saving}
          onClick={() => select("")}
          onBlur={clearHeld}
          onKeyDown={handleKey}
          onKeyUp={handleKey}
        >
          {showing.length ? (
            showing.map((part) => <Kbd key={part}>{part}</Kbd>)
          ) : (
            <>
              <Icon name="keyboard" size={20} />
              {t("desktop.prefs.pointer.record")}
            </>
          )}
          {draft && !held && <Icon name={phase === "tested" ? "check" : "edit"} size={16} />}
        </Button>
        <div
          id="pointer-shortcut-status"
          role={problem ? "alert" : "status"}
          className="dk-shortcut-status"
          data-phase={phase}
        >
          {status}
        </div>
      </DialogBody>
      <DialogFooter
        note={
          (draft || current) !== fallback && validPointShortcut(fallback, other) ? (
            <Button variant="ghost" disabled={saving} onClick={() => select(fallback)}>
              {t("desktop.prefs.pointer.restore")}
            </Button>
          ) : undefined
        }
      >
        <Button variant="ghost" disabled={saving} onClick={onClose}>
          {t("desktop.common.cancel")}
        </Button>
        <Button variant="primary" disabled={!ready} loading={saving} onClick={save}>
          {openPointer
            ? t(kind === "quick" ? "desktop.prefs.pointer.quickTitle" : "desktop.prefs.pointer.title")
            : t("desktop.prefs.general.save")}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
