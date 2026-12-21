import { Switch } from "@dougbot/ui";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useHost } from "../../app";
import type { DougCommand } from "../../host/types";
import { hintFor, PrefRow } from "../../ui/settings";
import { useToast } from "../../ui/Toast";

/** The `doug` command in the terminal (docs/adr/doug-0220-local-folder-and-cli.md). Nothing where a build has none. */
export function DougCommandRow() {
  const { t } = useTranslation();
  const host = useHost();
  const toast = useToast();
  const [state, setState] = useState<DougCommand | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let live = true;
    host
      .dougCommand()
      .then((value) => live && setState(value))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [host]);
  if (!state) return null;

  const change = async (on: boolean) => {
    const before = state;
    setBusy(true);
    setState({ path: on ? "doug" : null });
    try {
      setState(await host.setDougCommand(on));
    } catch {
      setState(before);
      toast(t("desktop.common.error"), "alert");
    } finally {
      setBusy(false);
    }
  };

  const title = t("desktop.prefs.general.dougTitle");
  return (
    <PrefRow
      title={title}
      hint={hintFor(t, title, t("desktop.prefs.general.dougDesc"))}
      htmlFor="doug-command"
      desc={
        state.foreign
          ? t("desktop.prefs.general.dougTaken", { path: state.foreign })
          : state.path && !busy && t("desktop.prefs.general.dougReady")
      }
      end={
        <Switch
          id="doug-command"
          aria-describedby="doug-command-hint"
          checked={state.path !== null}
          disabled={busy}
          onCheckedChange={(on) => void change(on)}
        />
      }
    />
  );
}
