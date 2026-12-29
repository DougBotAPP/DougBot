import { DougLogoImage, switchTheme } from "@dougbot/ui";
import {
  type ReactNode,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  useEffect,
  useRef,
  useState,
} from "react";
import type { WidgetSizePreset, WidgetSurfaceState } from "../../electron/shared/home-widgets";
import {
  WIDGET_MAX_HEIGHT,
  WIDGET_MAX_WIDTH,
  WIDGET_MIN_HEIGHT,
  WIDGET_MIN_WIDTH,
} from "../../electron/shared/home-widgets";
import { widgetApi, widgetBridge } from "./bridge";
import { Icon } from "./icons";
import { WidgetBody } from "./WidgetBody";

const SIZES: Array<[WidgetSizePreset, string]> = [
  ["p", "P"],
  ["m", "M"],
  ["g", "G"],
  ["xl", "XL"],
];

const msgOf = (error: unknown): string =>
  error instanceof Error && error.message
    ? error.message
    : typeof error === "string"
      ? error
      : "Não foi possível concluir";

function Shell({
  state,
  children,
  onOpenMenu,
  menuButtonRef,
  footer,
}: {
  state: WidgetSurfaceState | null;
  children: ReactNode;
  onOpenMenu?: () => void;
  menuButtonRef?: RefObject<HTMLButtonElement | null>;
  footer?: ReactNode;
}) {
  const skin = state?.snapshot?.spec.skin || "paper";
  const template = state?.snapshot?.spec.template || "custom";
  const theme = state?.theme || "dark";
  const size = state?.size || "m";
  return (
    <div className="widget-root">
      <div className={`widget-shell wz wz--skin-${skin} wz--tpl-${template}`} data-size={size} data-theme={theme}>
        <div className="widget-grip">
          <div className="widget-grip__brand">
            <DougLogoImage className="widget-grip__logo" size={20} />
            <span className="widget-grip__name">Widget · Só você</span>
            {state && !state.active ? <span className="widget-grip__chip">pausado</span> : null}
            {state?.active && state.status === "unauthorized" ? (
              <span className="widget-grip__chip widget-grip__chip--warn">sessão</span>
            ) : null}
            {state?.active && state.status !== "unauthorized" && state.offline ? (
              <span className="widget-grip__chip widget-grip__chip--warn">offline</span>
            ) : null}
          </div>
          <div className="widget-grip__acts">
            {onOpenMenu ? (
              <button
                ref={menuButtonRef}
                type="button"
                className="icon-btn"
                aria-label="Gerir widget"
                aria-haspopup="dialog"
                onClick={onOpenMenu}
              >
                <Icon name="more" />
              </button>
            ) : null}
          </div>
        </div>
        {children}
        {footer}
      </div>
    </div>
  );
}

export function WidgetSurface() {
  const [state, setState] = useState<WidgetSurfaceState | null>(null);
  const [panel, setPanel] = useState<"none" | "manage">("none");
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [localNotice, setLocalNotice] = useState<string | null>(null);
  const menuButtonRef = useRef<HTMLButtonElement | null>(null);
  const backButtonRef = useRef<HTMLButtonElement | null>(null);
  const keepButtonRef = useRef<HTMLButtonElement | null>(null);
  const menuFocusTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const resizeRef = useRef<{
    startX: number;
    startY: number;
    startW: number;
    startH: number;
    targetW: number;
    targetH: number;
    raf: number | null;
  } | null>(null);

  useEffect(
    () => () => {
      if (menuFocusTimerRef.current !== null) {
        clearTimeout(menuFocusTimerRef.current);
        menuFocusTimerRef.current = null;
      }
      const activeResize = resizeRef.current;
      if (activeResize && activeResize.raf !== null) {
        cancelAnimationFrame(activeResize.raf);
        activeResize.raf = null;
      }
      resizeRef.current = null;
    },
    [],
  );

  // The question opens at the panel's foot, past what a small widget shows: it comes into sight with the safe answer
  // focused, or the press looks like it did nothing.
  useEffect(() => {
    if (!confirmDelete) return;
    keepButtonRef.current?.closest(".manage__confirm")?.scrollIntoView?.({ block: "nearest" });
    keepButtonRef.current?.focus({ preventScroll: true });
  }, [confirmDelete]);

  useEffect(() => {
    let live = true;
    const bridge = widgetBridge();
    const off = bridge.onState((next) => {
      if (live) setState(next);
    });
    void widgetApi
      .state()
      .then((initial) => {
        if (live && initial) setState(initial);
      })
      .catch(() => {});
    return () => {
      live = false;
      off();
    };
  }, []);

  const hasState = state !== null;
  const theme = state?.theme;
  const title = state?.title;
  useEffect(() => {
    if (!hasState) return;
    if (theme) switchTheme(theme);
    document.title = title || "Douggy Widget";
  }, [hasState, theme, title]);

  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(null), 3600);
    return () => clearTimeout(timer);
  }, [toast]);

  useEffect(() => {
    if (!localNotice) return;
    const timer = setTimeout(() => setLocalNotice(null), 3600);
    return () => clearTimeout(timer);
  }, [localNotice]);

  useEffect(() => {
    if (panel !== "manage") return;
    const timer = setTimeout(() => backButtonRef.current?.focus(), 0);
    return () => clearTimeout(timer);
  }, [panel]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (confirmDelete) {
        setConfirmDelete(false);
        return;
      }
      if (panel === "manage") {
        setPanel("none");
        if (menuFocusTimerRef.current !== null) clearTimeout(menuFocusTimerRef.current);
        menuFocusTimerRef.current = setTimeout(() => {
          menuFocusTimerRef.current = null;
          menuButtonRef.current?.focus();
        }, 0);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [panel, confirmDelete]);

  const manage = async (action: string, args: Record<string, unknown> = {}) => {
    setBusy(action);
    try {
      const result = await widgetApi.management(action, args);
      if (action === "pause") {
        setPanel("none");
        setLocalNotice(result.routinePaused ? "Widget desativado · rotina pausada" : "Widget desativado");
      } else if (action === "refresh") {
        setPanel("none");
        setLocalNotice(result?.refreshed ? "Widget atualizado" : "Atualização solicitada");
      } else if (action === "activate") {
        setPanel("none");
        setLocalNotice(result.routineResumed ? "Widget ativado · rotina retomada" : "Widget ativado");
      } else if (action === "edit" || action === "resolve" || action === "signIn") {
        setPanel("none");
      } else if (action === "setTheme") {
        setLocalNotice(args.theme === "light" ? "Tema claro" : "Tema escuro");
      }
      return result;
    } catch (error) {
      setToast(msgOf(error));
      return null;
    } finally {
      setBusy(null);
    }
  };

  const resizeMove = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const r = resizeRef.current;
    if (!r) return;
    r.targetW = Math.max(WIDGET_MIN_WIDTH, Math.min(WIDGET_MAX_WIDTH, Math.round(r.startW + event.clientX - r.startX)));
    r.targetH = Math.max(
      WIDGET_MIN_HEIGHT,
      Math.min(WIDGET_MAX_HEIGHT, Math.round(r.startH + event.clientY - r.startY)),
    );
    if (r.raf !== null) return;
    r.raf = requestAnimationFrame(() => {
      const current = resizeRef.current;
      if (!current) return;
      current.raf = null;
      void widgetApi.resize(current.targetW, current.targetH).catch(() => {});
    });
  };
  const resizeUp = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const r = resizeRef.current;
    if (!r) return;
    if (r.raf !== null) cancelAnimationFrame(r.raf);
    resizeRef.current = null;
    try {
      event.currentTarget.releasePointerCapture(event.pointerId);
    } catch {
      // Pointer already gone.
    }
    void widgetApi.resize(r.targetW, r.targetH).catch(() => {});
  };

  if (!state) {
    return (
      <Shell state={null}>
        <div className="widget-state" role="status" aria-live="polite">
          <span className="widget-state__ico">
            <Icon name="spin" className="spin" />
          </span>
          <b>Carregando widget…</b>
          <p>Sincronizando com sua conta DougBot.</p>
        </div>
      </Shell>
    );
  }

  const snapshot = state.snapshot;
  const offline = state.offline || state.status === "offline";

  const footer = (
    <div className="widget-foot">
      <FooterStatus state={state} />
      <button
        type="button"
        className="resize-grip"
        aria-label="Redimensionar widget"
        title="Arraste para redimensionar"
        onPointerDown={(event) => {
          event.preventDefault();
          try {
            event.currentTarget.setPointerCapture(event.pointerId);
          } catch {
            // Synthetic events in tests have no capture.
          }
          resizeRef.current = {
            startX: event.clientX,
            startY: event.clientY,
            startW: window.innerWidth,
            startH: window.innerHeight,
            targetW: window.innerWidth,
            targetH: window.innerHeight,
            raf: null,
          };
        }}
        onPointerMove={resizeMove}
        onPointerUp={resizeUp}
        onPointerCancel={resizeUp}
      >
        <Icon name="resize" size={16} />
      </button>
    </div>
  );

  const openMenu = () => {
    setConfirmDelete(false);
    setPanel("manage");
  };

  const managePanel = (
    <div className="manage" role="dialog" aria-label="Gerir widget">
      <div className="manage__head">
        <button
          ref={backButtonRef}
          type="button"
          className="icon-btn"
          aria-label="Voltar ao widget"
          onClick={() => {
            setPanel("none");
            setConfirmDelete(false);
          }}
        >
          <Icon name="back" />
        </button>
        <span className="manage__title">Gerir widget</span>
      </div>
      <button type="button" className="manage__item" disabled={busy !== null} onClick={() => void manage("edit")}>
        <Icon name="pencil" />
        Editar no DougBot
      </button>
      <button type="button" className="manage__item" disabled={busy !== null} onClick={() => void manage("refresh")}>
        <Icon name="refresh" />
        Atualizar
      </button>
      {state.active ? (
        <button type="button" className="manage__item" disabled={busy !== null} onClick={() => void manage("pause")}>
          <Icon name="pause" />
          Desativar neste computador
        </button>
      ) : (
        <button type="button" className="manage__item" disabled={busy !== null} onClick={() => void manage("activate")}>
          <Icon name="play" />
          Ativar neste computador
        </button>
      )}
      <button type="button" className="manage__item" disabled={busy !== null} onClick={() => void manage("remove")}>
        <Icon name="monitor" />
        Remover da área de trabalho
      </button>
      <button
        type="button"
        className="manage__item"
        disabled={busy !== null}
        onClick={() => void manage("setTheme", { theme: state.theme === "dark" ? "light" : "dark" })}
      >
        <Icon name={state.theme === "dark" ? "sun" : "moon"} />
        {state.theme === "dark" ? "Usar tema claro" : "Usar tema escuro"}
      </button>
      <span className="manage__label">Tamanho</span>
      {/* biome-ignore lint/a11y/useSemanticElements: size choices are toggle buttons in a labelled group */}
      <div className="manage__sizes" role="group" aria-label="Tamanho do widget">
        {SIZES.map(([value, label]) => (
          <button
            key={value}
            type="button"
            className={`manage__size${state.size === value ? " is-sel" : ""}`}
            aria-pressed={state.size === value}
            disabled={busy !== null}
            onClick={() => void manage("setSize", { size: value })}
          >
            {label}
          </button>
        ))}
      </div>
      <button
        type="button"
        className="manage__item manage__item--danger"
        disabled={busy !== null}
        onClick={() => setConfirmDelete(true)}
      >
        <Icon name="trash" />
        Apagar de vez
      </button>
      {confirmDelete ? (
        <div className="manage__confirm" role="alertdialog" aria-label="Apagar widget de vez">
          <p>Apagar “{state.title}” de vez? Definição, versões, estado, respostas e rotina somem da conta.</p>
          <div className="manage__confirm-actions">
            <button
              ref={keepButtonRef}
              type="button"
              className="wz-btn wz-btn--sm"
              onClick={() => setConfirmDelete(false)}
            >
              Cancelar
            </button>
            <button
              type="button"
              className="wz-btn wz-btn--sm wz-btn--danger"
              disabled={busy !== null}
              onClick={() => void manage("delete")}
            >
              <Icon name="trash" size={15} />
              Apagar de vez
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );

  let body: ReactNode;
  if (panel === "manage") {
    body = managePanel;
  } else if (!state.active) {
    body = (
      <div className="widget-state widget-state--paused" role="status">
        <span className="widget-state__ico">
          <Icon name="pause" />
        </span>
        <b>Widget desativado</b>
        <p>Atualizações e interações pausadas neste computador. Sua definição e seu estado continuam guardados.</p>
        <button
          type="button"
          className="wz-btn wz-btn--cta"
          disabled={busy !== null}
          onClick={() => void manage("activate")}
        >
          <Icon name="play" size={16} />
          Ativar widget
        </button>
      </div>
    );
  } else if (state.status === "unauthorized") {
    const reconnect = (state.error ?? "").includes("Reconecte");
    body = (
      <div className="widget-state" role="alert">
        <span className="widget-state__ico">
          <Icon name="lock" />
        </span>
        <b>{reconnect ? "Reconecte este widget" : "Sessão expirada"}</b>
        <p>{state.error ?? "Entre novamente no DougBot para sincronizar seus widgets."}</p>
        <button
          type="button"
          className="wz-btn wz-btn--cta"
          disabled={busy !== null}
          onClick={() => void manage(reconnect ? "resolve" : "signIn")}
        >
          <Icon name="shield" size={16} />
          {reconnect ? "Abrir no DougBot" : "Entrar novamente"}
        </button>
      </div>
    );
  } else if (!snapshot && (state.status === "loading" || state.status === "offline" || state.status === "error")) {
    const loading = state.status === "loading";
    const bad = state.status === "error";
    body = (
      <div className="widget-state" role="status" aria-live="polite">
        <span className="widget-state__ico">
          <Icon name={loading ? "spin" : bad ? "alert" : "wifioff"} className={loading ? "spin" : undefined} />
        </span>
        <b>{loading ? "Carregando widget…" : bad ? "Não foi possível carregar" : "Sem conexão"}</b>
        <p>
          {loading
            ? "Sincronizando com sua conta DougBot."
            : (state.error ?? (offline ? "Mostrando o último salvo quando houver." : "Tente de novo em instantes."))}
        </p>
        {!loading ? (
          <button
            type="button"
            className="wz-btn wz-btn--cta"
            disabled={busy !== null}
            onClick={() => void manage("refresh")}
          >
            <Icon name="refresh" size={16} />
            Tentar de novo
          </button>
        ) : null}
      </div>
    );
  } else if (snapshot) {
    body = (
      <WidgetBody key={snapshot.id} state={state} snapshot={snapshot} toast={(message) => setLocalNotice(message)} />
    );
  } else {
    body = (
      <div className="widget-state" role="alert">
        <span className="widget-state__ico">
          <Icon name="alert" />
        </span>
        <b>Widget indisponível</b>
        <p>Não foi possível desenhar este widget.</p>
      </div>
    );
  }

  return (
    <Shell state={state} onOpenMenu={openMenu} menuButtonRef={menuButtonRef} footer={footer}>
      {body}
      {toast || localNotice ? (
        <div
          className="w-alert w-alert--warn"
          role="status"
          aria-live="polite"
          style={{ position: "absolute", left: 14, right: 14, bottom: 54, zIndex: 20 }}
        >
          <div className="w-alert__top">
            <span className="w-alert__ico">
              <Icon name="info" />
            </span>
            <div className="w-alert__txt">
              <span>{toast ?? localNotice}</span>
            </div>
          </div>
        </div>
      ) : null}
    </Shell>
  );
}

function FooterStatus({ state }: { state: WidgetSurfaceState }) {
  let cls = "";
  let icon = "check";
  let text = "Sincronizado";
  let spin = false;
  if (!state.active) {
    icon = "pause";
    text = "Desativado neste computador";
  } else if (state.status === "unauthorized") {
    cls = "is-bad";
    icon = "lock";
    text = "Sessão expirada";
  } else if (state.offline || state.status === "offline") {
    cls = "is-off";
    icon = "wifioff";
    text = "Offline · último salvo";
  } else if (state.status === "loading") {
    icon = "spin";
    spin = true;
    text = "Sincronizando…";
  } else if (state.syncing) {
    icon = "spin";
    spin = true;
    text = `Sincronizando ${state.queueCount}…`;
  } else if (state.error) {
    cls = "is-off";
    icon = "alert";
    text = "Não foi possível atualizar";
  } else if (state.queueCount > 0) {
    cls = "is-off";
    icon = "refresh";
    text = `${state.queueCount} na fila`;
  }
  return (
    <span className={`widget-foot__status ${cls}`} title={state.error ?? text}>
      <Icon name={icon} className={spin ? "spin" : undefined} size={13} />
      <span>{text}</span>
      {state.queueCount > 0 && !state.syncing ? (
        <span className="widget-foot__queue">{state.queueCount} na fila</span>
      ) : null}
    </span>
  );
}
