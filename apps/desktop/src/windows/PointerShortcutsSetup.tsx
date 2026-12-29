import { Button, Icon } from "@dougbot/ui";
import { useEffect, useEffectEvent, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  type PointerShortcutKind,
  type PointerShortcutSettings,
  SHORTCUT_POINT,
  SHORTCUT_QUICK,
} from "../../electron/shared/pointer-shortcut";
import { useHost } from "../app";
import { PrefCard, PrefRow } from "../ui/settings";
import { useToast } from "../ui/Toast";
import { ShortcutEditor, useShortcutKeys } from "./prefs/PointerShortcutRow";

/** First-open sheet letting the user pick their Point at Screen and Quick Ask shortcuts (or disable them). */
export function PointerShortcutsSetup({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation();
  const host = useHost();
  const toast = useToast();
  const keys = useShortcutKeys();
  const [settings, setSettings] = useState<PointerShortcutSettings | null>(null);
  const [editing, setEditing] = useState<PointerShortcutKind | null>(null);
  const [saving, setSaving] = useState(false);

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

  const pointKey = settings?.accelerator ?? SHORTCUT_POINT;
  const quickKey = settings?.quickAccelerator ?? SHORTCUT_QUICK;
  const pointLabel = keys(pointKey).join(" + ");
  const quickLabel = keys(quickKey).join(" + ");

  const finish = async (on: boolean) => {
    setSaving(true);
    try {
      await host.setPointerShortcuts({
        on,
        accelerator: pointKey,
        quickAccelerator: quickKey,
        holdToPoint: false,
        configured: true,
      });
      onClose();
    } catch {
      setSaving(false);
      toast(t("desktop.common.error"), "alert");
    }
  };

  return (
    <div className="dk-fr__sheet dk-pair">
      <Icon name="keyboard" size={20} />
      <h1>{t("desktop.prefs.pointer.setupTitle")}</h1>
      <p className="dk-fr__lead">{t("desktop.prefs.pointer.setupLead")}</p>
      <PrefCard>
        <PrefRow
          title={t("desktop.prefs.pointer.title")}
          desc={t("desktop.prefs.pointer.hint")}
          end={
            <Button
              size="sm"
              icon="edit"
              aria-label={t("desktop.prefs.pointer.edit", { keys: pointLabel })}
              aria-haspopup="dialog"
              disabled={!settings || saving}
              onClick={() => setEditing("point")}
            >
              {pointLabel}
            </Button>
          }
        />
        <PrefRow
          title={t("desktop.prefs.pointer.quickTitle")}
          desc={t("desktop.prefs.pointer.quickHint")}
          end={
            <Button
              size="sm"
              icon="edit"
              aria-label={t("desktop.prefs.pointer.editQuick", { keys: quickLabel })}
              aria-haspopup="dialog"
              disabled={!settings || saving}
              onClick={() => setEditing("quick")}
            >
              {quickLabel}
            </Button>
          }
        />
      </PrefCard>
      <div className="dk-fr__acts">
        <Button variant="ghost" disabled={saving} onClick={() => void finish(false)}>
          {t("desktop.prefs.pointer.setupDisable")}
        </Button>
        <Button variant="primary" disabled={!settings} loading={saving} onClick={() => void finish(true)}>
          {t("desktop.prefs.pointer.setupConfirm")}
        </Button>
      </div>
      {editing && settings && (
        <ShortcutEditor
          kind={editing}
          current={editing === "quick" ? settings.quickAccelerator : settings.accelerator}
          other={editing === "quick" ? settings.accelerator : settings.quickAccelerator}
          test={false}
          onClose={() => setEditing(null)}
          onSave={(value) => {
            setSettings(value);
            setEditing(null);
          }}
        />
      )}
    </div>
  );
}
