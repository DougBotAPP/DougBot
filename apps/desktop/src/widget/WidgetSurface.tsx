import { switchTheme } from "@dougbot/ui/boot";
import {
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type RefObject,
  useEffect,
  useRef,
  useState,
} from "react";
import type {
  WidgetOpacity,
  WidgetOpacityMode,
  WidgetSizePreset,
  WidgetSurfaceState,
} from "../../electron/shared/home-widgets";
import {
  DEFAULT_WIDGET_OPACITY,
  effectiveWidgetOpacity,
  WIDGET_OPACITY_LIMITS,
  WIDGET_SIZES,
} from "../../electron/shared/home-widgets";
import { widgetApi, widgetBridge } from "./bridge";
import { Icon } from "./icons";
import logoUrl from "./logo.svg";
import { WidgetBody } from "./WidgetBody";

const SHELL_SKINS = ["paper", "ink", "agent", "ok", "warn", "danger", "glass", "neon", "sunset"];
const SHELL_ACCENTS = ["lime", "blue", "green", "teal", "amber", "violet", "pink", "orange", "red", "ink", "paper"];
const SHELL_SURFACES = ["glass", "solid", "outline"];
const SHELL_RADII = ["soft", "round", "sharp"];
const SHELL_PATTERNS = ["none", "glow", "dots", "grid", "stripes"];
const SHELL_ALIGNS = ["left", "center", "right"];
const SHELL_ANIMS = ["none", "pulse", "glow", "shimmer", "slide", "bounce", "border", "count"];
const SHELL_SPEEDS = ["slow", "normal", "fast"];
const tokenOf = (value: unknown, list: readonly string[], fallback: string): string =>
  typeof value === "string" && list.includes(value) ? value : fallback;

const SIZES: Array<[WidgetSizePreset, string]> = [
  ["p", WIDGET_SIZES.p.label],
  ["m", WIDGET_SIZES.m.label],
  ["g", WIDGET_SIZES.g.label],
  ["xl", WIDGET_SIZES.xl.label],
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
  onTogglePin,
  pinBusy,
  notice,
  footer,
  opacity: opacityProp,
  effectiveOpacity,
  rootRef,
}: {
  state: WidgetSurfaceState | null;
  children: ReactNode;
  onOpenMenu?: () => void;
  menuButtonRef?: RefObject<HTMLButtonElement | null>;
  onTogglePin?: () => void;
  pinBusy?: boolean;
  notice?: ReactNode;
  footer?: ReactNode;
  opacity?: WidgetOpacity;
  effectiveOpacity?: number;
  rootRef?: RefObject<HTMLDivElement | null>;
}) {
  const opacity = opacityProp ?? DEFAULT_WIDGET_OPACITY;
  const visualOpacity = effectiveOpacity ?? 1;
  const shellStyle = { "--widget-opacity": String(visualOpacity) } as CSSProperties;
  const spec = state?.snapshot?.spec;
  const skin = tokenOf(spec?.skin, SHELL_SKINS, "paper");
  const accent = tokenOf(spec?.accent, SHELL_ACCENTS, "lime");
  const template = String(spec?.template || "custom").replace(/[^a-z0-9_-]/gi, "");
  const visual: Record<string, unknown> =
    spec?.visual && typeof spec.visual === "object" ? (spec.visual as unknown as Record<string, unknown>) : {};
  const animation: Record<string, unknown> | null =
    spec?.animation && typeof spec.animation === "object"
      ? (spec.animation as unknown as Record<string, unknown>)
      : null;
  const animPreset = animation ? tokenOf(animation.preset, SHELL_ANIMS, "none") : "none";
  const animSpeed = animation ? tokenOf(animation.speed, SHELL_SPEEDS, "normal") : "normal";
  const theme = state?.theme || "dark";
  const size = state?.size || "m";
  const pinned = state?.pinned === true;
  const classes = ["widget-shell", "wz", `wz--skin-${skin}`, `wz--accent-${accent}`, `wz--tpl-${template}`];
  const surface = tokenOf(visual.surface, SHELL_SURFACES, "");
  const radius = tokenOf(visual.radius, SHELL_RADII, "");
  const pattern = tokenOf(visual.pattern, SHELL_PATTERNS, "");
  const align = tokenOf(visual.align, SHELL_ALIGNS, "");
  if (surface) classes.push(`wz--surface-${surface}`);
  if (radius) classes.push(`wz--radius-${radius}`);
  if (pattern) classes.push(`wz--pattern-${pattern}`);
  if (align) classes.push(`wz--align-${align}`);
  if (animPreset && animPreset !== "none") classes.push(`wz--anim-${animPreset}`, `wz--speed-${animSpeed}`);
  return (
    <div className="widget-root" ref={rootRef}>
      <div
        className={classes.join(" ")}
        data-size={size}
        data-theme={theme}
        data-opacity-mode={opacity.mode}
        style={shellStyle}
      >
        <div className="widget-grip">
          <div className="widget-grip__brand">
            <img className="widget-grip__logo" src={logoUrl} alt="" aria-hidden="true" draggable={false} />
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
            {onTogglePin ? (
              <button
                type="button"
                className={`icon-btn pin-btn${pinned ? " is-on" : ""}`}
                aria-label={pinned ? "Desafixar do topo" : "Fixar no topo"}
                aria-pressed={pinned}
                title={pinned ? "Desafixar do topo" : "Fixar no topo"}
                disabled={pinBusy || !state?.active}
                onClick={onTogglePin}
              >
                <Icon name={pinned ? "pinOff" : "pin"} />
              </button>
            ) : null}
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
        {notice}
        {children}
        {footer}
      </div>
    </div>
  );
}

export function WidgetSurface() {
  const [state, setState] = useState<WidgetSurfaceState | null>(null);
  const [panel, setPanel] = useState<"none" | "manage">("none");
  const [manageView, setManageView] = useState<"main" | "opacity">("main");
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [localNotice, setLocalNotice] = useState<string | null>(null);
  const [opacityLocal, setOpacityLocal] = useState<WidgetOpacity | null>(null);
  const [hovered, setHovered] = useState(false);
  const [pressed, setPressed] = useState(false);
  const [resizing, setResizing] = useState(false);
  const [keyboardFocus, setKeyboardFocus] = useState(false);
  const [bodyInteracting, setBodyInteracting] = useState(false);
  const [smartResting, setSmartResting] = useState(false);
  const menuButtonRef = useRef<HTMLButtonElement | null>(null);
  const backButtonRef = useRef<HTMLButtonElement | null>(null);
  const resizeActive = useRef(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const opacityQueue = useRef<{ pending: WidgetOpacity | null; saving: boolean }>({ pending: null, saving: false });
  const opacity = opacityLocal ?? state?.opacity ?? DEFAULT_WIDGET_OPACITY;
  const interacting =
    panel === "manage" || confirmDelete || hovered || pressed || resizing || keyboardFocus || bodyInteracting;
  const effectiveOpacity = effectiveWidgetOpacity(opacity, interacting, smartResting);

  useEffect(() => {
    const finish = () => {
      if (!resizeActive.current) return;
      resizeActive.current = false;
      void widgetApi.resizeEnd().catch(() => {});
    };
    window.addEventListener("pointerup", finish, true);
    window.addEventListener("pointercancel", finish, true);
    window.addEventListener("blur", finish);
    return () => {
      window.removeEventListener("pointerup", finish, true);
      window.removeEventListener("pointercancel", finish, true);
      window.removeEventListener("blur", finish);
      if (resizeActive.current) {
        resizeActive.current = false;
        void widgetApi.resizeEnd().catch(() => {});
      }
    };
  }, []);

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

  useEffect(() => {
    if (opacity.mode !== "smart") {
      setSmartResting(false);
      return;
    }
    if (interacting) {
      setSmartResting(false);
      return;
    }
    const timer = setTimeout(() => setSmartResting(true), WIDGET_OPACITY_LIMITS.smartDelayMs);
    return () => clearTimeout(timer);
  }, [opacity.mode, interacting]);

  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    let keyboard = true;
    const onWindowPointerDown = () => {
      keyboard = false;
      setKeyboardFocus(false);
    };
    const onWindowKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Tab") keyboard = true;
    };
    const onEnter = () => setHovered(true);
    const onLeave = () => setHovered(false);
    const onPointerDown = (event: Event) => {
      keyboard = false;
      setKeyboardFocus(false);
      setPressed(true);
      const target = event.target as Element | null;
      if (target && typeof target.closest === "function" && target.closest(".resize-grip")) setResizing(true);
    };
    const onUp = () => {
      setPressed(false);
      setResizing(false);
    };
    const onFocusIn = () => {
      if (keyboard) setKeyboardFocus(true);
    };
    const onFocusOut = (event: Event) => {
      const related = (event as FocusEvent).relatedTarget as Node | null;
      if (!related || !root.contains(related)) setKeyboardFocus(false);
    };
    root.addEventListener("pointerenter", onEnter);
    root.addEventListener("pointerleave", onLeave);
    root.addEventListener("pointerdown", onPointerDown);
    root.addEventListener("focusin", onFocusIn);
    root.addEventListener("focusout", onFocusOut);
    window.addEventListener("pointerdown", onWindowPointerDown, true);
    window.addEventListener("keydown", onWindowKeyDown, true);
    window.addEventListener("pointerup", onUp, true);
    window.addEventListener("pointercancel", onUp, true);
    window.addEventListener("blur", onUp);
    return () => {
      root.removeEventListener("pointerenter", onEnter);
      root.removeEventListener("pointerleave", onLeave);
      root.removeEventListener("pointerdown", onPointerDown);
      root.removeEventListener("focusin", onFocusIn);
      root.removeEventListener("focusout", onFocusOut);
      window.removeEventListener("pointerdown", onWindowPointerDown, true);
      window.removeEventListener("keydown", onWindowKeyDown, true);
      window.removeEventListener("pointerup", onUp, true);
      window.removeEventListener("pointercancel", onUp, true);
      window.removeEventListener("blur", onUp);
    };
  }, []);

  useEffect(() => {
    if (panel === "manage") return;
    const active = document.activeElement;
    if (!active || active === document.body || !rootRef.current?.contains(active)) setKeyboardFocus(false);
  }, [panel]);

  useEffect(() => {
    if (!state) return;
    switchTheme(state.theme);
    document.title = state.title || "Douggy Widget";
  }, [state]);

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
    if (panel === "manage") {
      setTimeout(() => backButtonRef.current?.focus(), 0);
    }
  }, [panel]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (confirmDelete) {
        setConfirmDelete(false);
        return;
      }
      if (panel === "manage") {
        if (manageView === "opacity") {
          setManageView("main");
          return;
        }
        setPanel("none");
        setKeyboardFocus(false);
        setTimeout(() => menuButtonRef.current?.focus(), 0);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [panel, manageView, confirmDelete]);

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
      } else if (action === "setPinned") {
        setLocalNotice(args.pinned === true ? "Fixado no topo" : "Desafixado");
      }
      return result;
    } catch (error) {
      setToast(msgOf(error));
      return null;
    } finally {
      setBusy(null);
    }
  };

  const persistOpacity = (next: WidgetOpacity) => {
    const cleaned: WidgetOpacity = {
      mode: next.mode,
      value:
        Math.round(
          Math.min(WIDGET_OPACITY_LIMITS.manualMax, Math.max(WIDGET_OPACITY_LIMITS.manualMin, next.value)) * 100,
        ) / 100,
      smartIdle:
        Math.round(
          Math.min(WIDGET_OPACITY_LIMITS.smartIdleMax, Math.max(WIDGET_OPACITY_LIMITS.smartIdleMin, next.smartIdle)) *
            100,
        ) / 100,
    };
    setOpacityLocal(cleaned);
    const queue = opacityQueue.current;
    queue.pending = cleaned;
    if (queue.saving) return;
    queue.saving = true;
    void (async () => {
      try {
        while (queue.pending) {
          const target = queue.pending;
          queue.pending = null;
          try {
            await widgetApi.management("setOpacity", { opacity: target });
          } catch (error) {
            setToast(msgOf(error));
          }
        }
      } finally {
        queue.saving = false;
      }
    })();
  };

  const setOpacityMode = (mode: WidgetOpacityMode) => {
    if (opacity.mode === mode) return;
    persistOpacity({ ...opacity, mode });
  };

  const setManualPercent = (percent: number) => {
    const clamped = Math.round(Math.min(100, Math.max(30, percent)));
    persistOpacity({ ...opacity, value: clamped / 100 });
  };

  const setSmartIdlePercent = (percent: number) => {
    const clamped = Math.round(Math.min(85, Math.max(30, percent)));
    persistOpacity({ ...opacity, smartIdle: clamped / 100 });
  };

  const onRangeKey = (
    event: ReactKeyboardEvent<HTMLInputElement>,
    minPct: number,
    maxPct: number,
    currentPct: number,
    apply: (pct: number) => void,
  ) => {
    let next: number | null = null;
    if (event.key === "ArrowLeft" || event.key === "ArrowDown") next = currentPct - 1;
    else if (event.key === "ArrowRight" || event.key === "ArrowUp") next = currentPct + 1;
    else if (event.key === "Home") next = minPct;
    else if (event.key === "End") next = maxPct;
    else if (event.key === "PageDown") next = currentPct - 10;
    else if (event.key === "PageUp") next = currentPct + 10;
    if (next === null) return;
    event.preventDefault();
    apply(Math.min(maxPct, Math.max(minPct, next)));
  };

  const togglePin = () => {
    if (!state) return;
    const next = !state.pinned;
    setState({ ...state, pinned: next });
    void manage("setPinned", { pinned: next });
  };

  if (!state) {
    return (
      <Shell state={null} opacity={opacity} effectiveOpacity={effectiveOpacity} rootRef={rootRef}>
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
  const manualPct = Math.round(opacity.value * 100);
  const smartPct = Math.round(opacity.smartIdle * 100);
  const opacitySummary =
    opacity.mode === "normal"
      ? "Normal · 100%"
      : opacity.mode === "smart"
        ? `Inteligente · repouso ${smartPct}%`
        : `Manual · ${manualPct}%`;

  const footer = (
    <div className="widget-foot">
      <FooterStatus state={state} />
      <div className="widget-foot__tools">
        <label className="size-pick" title="Tamanho do widget">
          <Icon name="resize" size={14} />
          <select
            className="size-pick__select"
            aria-label="Tamanho do widget"
            value={state.size}
            disabled={busy !== null}
            onChange={(event) => void manage("setSize", { size: event.currentTarget.value as WidgetSizePreset })}
          >
            {SIZES.map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
          <Icon name="chevronDown" className="size-pick__chev" size={12} />
        </label>
        <button
          type="button"
          className="resize-grip"
          aria-label="Redimensionar widget: arraste o canto"
          title="Arraste o canto para redimensionar"
          onPointerDown={(event) => {
            event.preventDefault();
            resizeActive.current = true;
            try {
              event.currentTarget.setPointerCapture(event.pointerId);
            } catch {
              // Synthetic events in tests have no capture.
            }
            void widgetApi.resizeStart().catch(() => {
              resizeActive.current = false;
            });
          }}
        >
          <Icon name="resize" size={18} />
        </button>
      </div>
    </div>
  );

  const openMenu = () => {
    setConfirmDelete(false);
    setManageView("main");
    setPanel("manage");
  };

  const closeManage = () => {
    if (manageView === "opacity") {
      setManageView("main");
      return;
    }
    setPanel("none");
    setConfirmDelete(false);
    setKeyboardFocus(false);
  };

  const managePanel = (
    <div
      className="manage"
      role="dialog"
      aria-label={manageView === "opacity" ? "Opacidade do widget" : "Gerir widget"}
    >
      <div className="manage__head">
        <button
          ref={backButtonRef}
          type="button"
          className="icon-btn"
          aria-label={manageView === "opacity" ? "Voltar ao menu do widget" : "Voltar ao widget"}
          onClick={closeManage}
        >
          <Icon name="back" />
        </button>
        <span className="manage__title">{manageView === "opacity" ? "Opacidade" : "Gerir widget"}</span>
      </div>
      {manageView === "opacity" ? (
        <>
          <div className="manage__label" id="opacity-mode-label">
            Modo
          </div>
          {/* biome-ignore lint/a11y/useSemanticElements: mode choices are toggle buttons in a labelled group */}
          <div className="manage__modes" role="group" aria-labelledby="opacity-mode-label">
            {(
              [
                ["normal", "Normal"],
                ["smart", "Inteligente"],
                ["manual", "Manual"],
              ] as Array<[WidgetOpacityMode, string]>
            ).map(([mode, label]) => (
              <button
                key={mode}
                type="button"
                className={`manage__mode${opacity.mode === mode ? " is-sel" : ""}`}
                aria-pressed={opacity.mode === mode}
                onClick={() => setOpacityMode(mode)}
              >
                {label}
              </button>
            ))}
          </div>
          {opacity.mode === "normal" ? (
            <p className="opacity-note">Normal: 100% opaco, como hoje. O cartão fica totalmente sólido.</p>
          ) : null}
          {opacity.mode === "manual" ? (
            <>
              <label className="opacity-field" htmlFor="opacity-manual">
                <span className="opacity-field__row">
                  <span className="manage__label">Opacidade</span>
                  <output className="opacity-value">{manualPct}%</output>
                </span>
                <input
                  id="opacity-manual"
                  className="opacity-range"
                  type="range"
                  min={30}
                  max={100}
                  step={1}
                  value={manualPct}
                  aria-label="Opacidade manual"
                  aria-valuetext={`${manualPct}%`}
                  onChange={(event) => setManualPercent(Number(event.currentTarget.value))}
                  onKeyDown={(event) => onRangeKey(event, 30, 100, manualPct, setManualPercent)}
                />
              </label>
              <p className="opacity-note">
                Manual: o cartão fica fixo em {manualPct}% e continua clicável. 100% = como hoje.
              </p>
            </>
          ) : null}
          {opacity.mode === "smart" ? (
            <>
              <label className="opacity-field" htmlFor="opacity-smart-idle">
                <span className="opacity-field__row">
                  <span className="manage__label">Opacidade em repouso</span>
                  <output className="opacity-value">{smartPct}%</output>
                </span>
                <input
                  id="opacity-smart-idle"
                  className="opacity-range"
                  type="range"
                  min={30}
                  max={85}
                  step={1}
                  value={smartPct}
                  aria-label="Opacidade em repouso"
                  aria-valuetext={`${smartPct}%`}
                  onChange={(event) => setSmartIdlePercent(Number(event.currentTarget.value))}
                  onKeyDown={(event) => onRangeKey(event, 30, 85, smartPct, setSmartIdlePercent)}
                />
              </label>
              <div className="opacity-preview" role="img" aria-label={`Prévia em repouso: ${smartPct}% de opacidade`}>
                <div className="opacity-preview__stage" aria-hidden="true">
                  <div className="opacity-preview__ghost" style={{ opacity: opacity.smartIdle }}>
                    <span>Aa</span>
                  </div>
                </div>
                <span className="opacity-preview__txt">Prévia em repouso · {smartPct}%</span>
              </div>
              <p className="opacity-note">
                Inteligente: 100% com mouse em cima, foco, menu, pergunta ou arrasto. Sem interação por ~0,35 s, vai
                para {smartPct}%.
              </p>
            </>
          ) : null}
        </>
      ) : (
        <>
          <button type="button" className="manage__item" disabled={busy !== null} onClick={() => void manage("edit")}>
            <Icon name="pencil" />
            Editar pelo chat
          </button>
          {snapshot?.spec?.connector || snapshot?.permissionRequired ? (
            <button
              type="button"
              className="manage__item"
              disabled={busy !== null}
              onClick={() => void manage("permissions")}
            >
              <Icon name="shield" />
              Permissões
            </button>
          ) : null}
          <button
            type="button"
            className="manage__item"
            disabled={busy !== null}
            onClick={() => void manage("refresh")}
          >
            <Icon name="refresh" />
            Atualizar
          </button>
          <button
            type="button"
            className="manage__item"
            disabled={busy !== null}
            onClick={() => setManageView("opacity")}
          >
            <Icon name="eye" />
            Opacidade
            <span className="manage__value">{opacitySummary}</span>
          </button>
          {state.active ? (
            <button
              type="button"
              className="manage__item"
              disabled={busy !== null}
              onClick={() => void manage("pause")}
            >
              <Icon name="pause" />
              Pausar neste computador
            </button>
          ) : (
            <button
              type="button"
              className="manage__item"
              disabled={busy !== null}
              onClick={() => void manage("activate")}
            >
              <Icon name="play" />
              Ativar neste computador
            </button>
          )}
          <button type="button" className="manage__item" disabled={busy !== null} onClick={() => void manage("remove")}>
            <Icon name="monitor" />
            Remover do desktop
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
          <button
            type="button"
            className="manage__item"
            disabled={busy !== null}
            onClick={() => void manage("setPinned", { pinned: !state.pinned })}
          >
            <Icon name={state.pinned ? "pinOff" : "pin"} />
            {state.pinned ? "Desafixar do topo" : "Fixar no topo"}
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
          <span className="manage__hint">Arraste o canto do widget para ajustar livremente.</span>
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
              <p>
                Apagar “{state.title}” de vez? Definição, versões, estado, respostas e rotina somem da conta DougBot.
                Não dá para desfazer.
              </p>
              <div className="manage__confirm-actions">
                <button type="button" className="wz-btn wz-btn--sm" onClick={() => setConfirmDelete(false)}>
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
        </>
      )}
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
      <WidgetBody
        key={snapshot.id}
        state={state}
        snapshot={snapshot}
        toast={(message) => setLocalNotice(message)}
        onInteractingChange={setBodyInteracting}
      />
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

  const notice =
    toast || localNotice ? (
      <div className="widget-toast" role="status" aria-live="polite">
        <span className="widget-toast__ico">
          <Icon name="info" size={16} />
        </span>
        <span className="widget-toast__txt">{toast ?? localNotice}</span>
      </div>
    ) : null;

  return (
    <Shell
      state={state}
      onOpenMenu={openMenu}
      menuButtonRef={menuButtonRef}
      onTogglePin={togglePin}
      pinBusy={busy === "setPinned"}
      notice={notice}
      footer={footer}
      opacity={opacity}
      effectiveOpacity={effectiveOpacity}
      rootRef={rootRef}
    >
      {body}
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
      <span className="widget-foot__label">{text}</span>
      {state.queueCount > 0 && !state.syncing ? (
        <span className="widget-foot__queue">{state.queueCount} na fila</span>
      ) : null}
    </span>
  );
}
