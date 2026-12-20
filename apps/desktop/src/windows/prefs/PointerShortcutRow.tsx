import { Button, Dialog, DialogBody, DialogFooter, Icon, Kbd, Switch } from "@dougbot/ui";
import { type KeyboardEvent, useEffect, useEffectEvent, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  type PointerShortcutSettings,
  pointShortcutFromKey,
  SHORTCUT_AUTO,
  SHORTCUT_POINT,
  SHORTCUT_QUICK,
  SHORTCUT_STOP,
  shortcutModifiers,
  validPointShortcut,
} from "../../../electron/shared/pointer-shortcut";
import { useHost } from "../../app";
import { hintFor, PrefRow } from "../../ui/settings";
import { useToast } from "../../ui/Toast";
import "./pointer-shortcut.css";

function useKeys() {
  const { t } = useTranslation();
  const { platform } = useHost();
  const mac = platform === "mac";
  const labels: Record<string, string> = {
    CommandOrControl: mac ? "Cmd" : "Ctrl",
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

export function PointerShortcutRow() {
  const { t, i18n } = useTranslation();
  const host = useHost();
  const toast = useToast();
  const keys = useKeys();
  const [settings, setSettings] = useState<PointerShortcutSettings | null>(null);
  const [editor, setEditor] = useState<"record" | "test" | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let live = true;
    host
      .pointerShortcuts()
      .then((value) => {
        if (live) setSettings(value);
      })
      .catch(() => {
        if (live) toast(t("desktop.common.error"), "alert");
      });
    return () => {
      live = false;
    };
  }, [host, t, toast]);

  const toggle = async (on: boolean) => {
    setBusy(true);
    try {
      setSettings(await host.setPointerShortcuts(on));
    } catch {
      toast(t("desktop.common.error"), "alert");
    } finally {
      setBusy(false);
    }
  };

  const title = t("desktop.prefs.pointer.title");
  const label = keys(settings?.accelerator ?? SHORTCUT_POINT).join(" + ");
  const disabled = !settings?.on || busy;
  const hint =
    host.platform === "linux"
      ? t("desktop.prefs.pointer.hintLinux")
      : t("desktop.prefs.pointer.hint", { key: keys("Alt")[0], quick: keys(SHORTCUT_QUICK).join(" + ") });
  return (
    <>
      <PrefRow
        title={title}
        hint={hintFor(t, title, hint)}
        htmlFor="pointer-shortcuts"
        desc={settings?.on && !settings.registered && t("desktop.prefs.pointer.unavailable")}
        under={
          <>
            {settings?.autoRegistered !== undefined && (
              <small>
                {i18n.language.startsWith("pt") ? "Voz automática" : "Automatic voice control"}{" "}
                <Kbd>{keys(SHORTCUT_AUTO).join(" + ")}</Kbd>
                {!settings.autoRegistered && t("desktop.prefs.pointer.unavailable")}
              </small>
            )}
            {settings?.stopRegistered && (
              <small>
                {t("desktop.notch.stop")} · {t("desktop.tools.appsAndScreen")}{" "}
                <Kbd>{keys(SHORTCUT_STOP).join(" + ")}</Kbd>
              </small>
            )}
          </>
        }
        end={
          <div className="dk-shortcut-actions">
            <Button
              size="sm"
              icon="edit"
              aria-label={t("desktop.prefs.pointer.edit", { keys: label })}
              aria-haspopup="dialog"
              disabled={disabled}
              onClick={() => setEditor("record")}
            >
              {label}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              aria-haspopup="dialog"
              disabled={disabled}
              onClick={() => setEditor("test")}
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
      {editor && settings && (
        <ShortcutEditor
          current={settings.accelerator}
          test={editor === "test"}
          onClose={() => setEditor(null)}
          onSave={(value) => {
            setSettings(value);
            setEditor(null);
          }}
        />
      )}
    </>
  );
}

type Phase = "checking" | "ready" | "tested" | "unavailable" | "error";

function ShortcutEditor({
  current,
  test,
  onClose,
  onSave,
}: {
  current: string;
  test: boolean;
  onClose: () => void;
  onSave: (value: PointerShortcutSettings) => void;
}) {
  const { t } = useTranslation();
  const keys = useKeys();
  const host = useHost();
  const toast = useToast();
  const field = useRef<HTMLButtonElement>(null);
  const pending = useRef<string | null>(null);
  const [draft, setDraft] = useState(test ? current : "");
  const [held, setHeld] = useState("");
  const [phase, setPhase] = useState<Phase>("checking");
  const [saving, setSaving] = useState(false);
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
    if (accelerator && !validPointShortcut(accelerator)) {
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
      void host.previewPointerShortcut(null).catch(() => {});
    };
  }, [host]);
  useEffect(() => {
    if (!checking) return;
    let live = true;
    host
      .previewPointerShortcut(draft)
      .then((ok) => {
        if (live) setPhase(ok ? "ready" : "unavailable");
      })
      .catch(() => {
        if (live) setPhase("error");
      });
    return () => {
      live = false;
    };
  }, [checking, draft, host]);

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
    setHeld(validPointShortcut(pending.current) ? pending.current : shortcutModifiers(event).join("+"));
  };

  const save = async () => {
    if (!ready || saving) return;
    if (openPointer) {
      onClose();
      void host.pointerOpen("pointing").catch(() => toast(t("desktop.common.error"), "alert"));
      return;
    }
    setSaving(true);
    try {
      onSave(await host.setPointerShortcuts(true, draft));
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
            : t("desktop.prefs.pointer.help", { example: keys("Alt+R").join(" + ") });

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !saving) onClose();
      }}
      title={t("desktop.prefs.pointer.dialog")}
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
              ? t("desktop.prefs.pointer.edit", { keys: showing.join(" + ") })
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
          (draft || current) !== SHORTCUT_POINT ? (
            <Button variant="ghost" disabled={saving} onClick={() => select(SHORTCUT_POINT)}>
              {t("desktop.prefs.pointer.restore")}
            </Button>
          ) : undefined
        }
      >
        <Button variant="ghost" disabled={saving} onClick={onClose}>
          {t("desktop.common.cancel")}
        </Button>
        <Button variant="primary" disabled={!ready} loading={saving} onClick={save}>
          {openPointer ? t("desktop.prefs.pointer.title") : t("desktop.prefs.general.save")}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
