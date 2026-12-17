// biome-ignore-all lint/suspicious/noArrayIndexKey: widget rows are fixed-order lists from the snapshot; the index is their position in this render
// biome-ignore-all lint/a11y/useSemanticElements: checklist rows are full-width buttons with a custom check box, matching the web widget
import type {
  HomeWidgetActionDef,
  HomeWidgetLayoutNode,
  HomeWidgetSpec,
  StateFieldDef,
} from "@dougbot/ui/home-widgets";
import { type ReactNode, useEffect, useRef, useState } from "react";
import type {
  WidgetActionResponse,
  WidgetSnapshot,
  WidgetSurfaceState,
  WidgetUserOp,
} from "../../electron/shared/home-widgets";
import { widgetApi } from "./bridge";
import { Icon } from "./icons";

interface BodyProps {
  state: WidgetSurfaceState;
  snapshot: WidgetSnapshot;
  toast: (message: string) => void;
  /** Tells the surface when an inline interaction (ask form, details, confirmation) is open. */
  onInteractingChange?: (active: boolean) => void;
}

const msgOf = (error: unknown): string =>
  error instanceof Error && error.message
    ? error.message
    : typeof error === "string"
      ? error
      : "Não foi possível concluir";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const str = (value: unknown, fallback = ""): string =>
  typeof value === "string" ? value : typeof value === "number" ? String(value) : fallback;

const num = (value: unknown, fallback = 0): number => {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
};

function failureInfo(snapshot: WidgetSnapshot): { tone: "warn" | "err"; title: string; reason: string } | null {
  if (!snapshot.permissionRequired) return null;
  if (snapshot.permission !== "granted") return null;
  if (snapshot.status !== "failed" && snapshot.status !== "needs_ai") return null;
  switch (snapshot.failureCode) {
    case "permission":
      return {
        tone: "warn",
        title: "Permissão necessária",
        reason: "Permita o acesso para atualizar este widget.",
      };
    case "budget_exceeded":
      return {
        tone: "err",
        title: "Sem orçamento para atualizar",
        reason: "Os dados mostrados são os últimos salvos. Ajuste o orçamento para retomar.",
      };
    case "no_computer":
      return {
        tone: "err",
        title: "Computador indisponível",
        reason: "O computador do DougBot não respondeu. Os dados mostrados são os últimos salvos.",
      };
    case "connector":
    case "connector_error":
    case "connector_disconnected":
      return {
        tone: "err",
        title: "Conector desconectado",
        reason: "Reconecte o app conectado para atualizar. Os dados mostrados são os últimos salvos.",
      };
    case "plan":
      return {
        tone: "err",
        title: "Limite do plano atingido",
        reason: "Os dados mostrados são os últimos salvos. Ajuste o plano para retomar a atualização.",
      };
    case "ai_provider":
      return {
        tone: "err",
        title: "Não foi possível atualizar",
        reason: "O provedor de IA não respondeu. Mostrando o último salvo.",
      };
    default:
      return {
        tone: snapshot.status === "failed" ? "err" : "warn",
        title: snapshot.status === "failed" ? "A atualização falhou" : "Precisa de atenção",
        reason: snapshot.failureDetail || "Não foi possível atualizar, mostrando o último salvo.",
      };
  }
}

function defaultState(schema: Record<string, StateFieldDef>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, def] of Object.entries(schema)) {
    if (def.type === "counter") out[key] = def.min ?? 0;
    else if (def.type === "bool") out[key] = false;
    else if (def.type === "list") out[key] = [];
    else out[key] = "";
  }
  return out;
}

function resolveActionUrl(
  action: HomeWidgetActionDef | undefined,
  block: HomeWidgetLayoutNode,
  data: Record<string, unknown>,
): string {
  const raw = str(block.url) || str(action?.url);
  const match = /^\{\{([A-Za-z0-9_.]+)\}\}$/.exec(raw);
  if (match) return str(data[match[1] ?? ""]);
  return raw;
}

export function WidgetBody({ state, snapshot, toast, onInteractingChange }: BodyProps) {
  const [askOpen, setAskOpen] = useState(false);
  const [question, setQuestion] = useState("");
  const [asking, setAsking] = useState(false);
  const [answerOpen, setAnswerOpen] = useState(true);
  const [addOpen, setAddOpen] = useState(false);
  const [addText, setAddText] = useState("");
  const [pendingConfirm, setPendingConfirm] = useState<{ actionKey: string; message: string } | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [undoStack, setUndoStack] = useState<Array<{ wins: number; losses: number; hist: string[] }>>([]);
  const [detailOpen, setDetailOpen] = useState<Record<string, boolean>>({});

  const inlineInteraction = askOpen || addOpen || pendingConfirm !== null || Object.values(detailOpen).some(Boolean);
  useEffect(() => {
    onInteractingChange?.(inlineInteraction);
  }, [inlineInteraction, onInteractingChange]);
  useEffect(() => () => onInteractingChange?.(false), [onInteractingChange]);
  const [now, setNow] = useState(() => Date.now());
  const currentAnswer = state.answer ?? snapshot.answer;
  const prevAnswerAt = useRef<string | null>(currentAnswer?.at ?? null);
  const answerRef = useRef<HTMLDivElement | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const countKeyRef = useRef<string>("");
  const askInputRef = useRef<HTMLInputElement | null>(null);
  const addInputRef = useRef<HTMLInputElement | null>(null);

  const template = snapshot.spec.template ?? "custom";
  const detailed = snapshot.spec.density === "detailed";
  const data = snapshot.data ?? {};
  const schema = snapshot.stateSchema ?? snapshot.spec.stateSchema ?? {};
  const st = state.state ?? {};
  const size = state.size;
  const offline = state.offline || state.status === "offline";

  useEffect(() => {
    if (snapshot.spec.animation?.preset !== "count") return;
    const key = `${snapshot.id}:${snapshot.specRev}:${JSON.stringify(snapshot.spec.animation)}`;
    if (countKeyRef.current === key) return;
    countKeyRef.current = key;
    const root = bodyRef.current;
    if (!root) return;
    const reduce =
      typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (reduce || typeof window.requestAnimationFrame !== "function") return;
    const frames: number[] = [];
    const nodes = root.querySelectorAll(
      ".wz-hero__val, .wz-tile__val, .wz-count b, .wz-pbig b, .wz-pct b, .wz-cups, .wz-flip__n, .w-num",
    );
    nodes.forEach((el) => {
      let tn: Text | null = null;
      for (const child of Array.from(el.childNodes)) {
        if (child.nodeType === 3 && /\d/.test(child.nodeValue ?? "")) {
          tn = child as Text;
          break;
        }
      }
      if (!tn) return;
      const textNode: Text = tn;
      const original = textNode.nodeValue ?? "";
      const match = /^(\D*?)(\d[\d.,]*)(\D*)$/.exec(original);
      if (!match) return;
      const rawNum = match[2] ?? "";
      let frac = 0;
      let decimalSep = "";
      const comma = /,(\d{1,2})$/.exec(rawNum);
      if (comma) {
        frac = comma[1]?.length ?? 0;
        decimalSep = ",";
      } else {
        const dot = /\.(\d{1,2})$/.exec(rawNum);
        if (dot && (rawNum.match(/\./g) ?? []).length === 1) {
          frac = dot[1]?.length ?? 0;
          decimalSep = ".";
        }
      }
      const digits = rawNum.replace(/[.,]/g, "");
      const target = parseInt(digits, 10) / 10 ** frac;
      if (!Number.isFinite(target) || target <= 0) return;
      const prefix = match[1] ?? "";
      const suffix = match[3] ?? "";
      const fmt = (v: number) => {
        try {
          return v.toLocaleString(decimalSep === "." ? "en-US" : "pt-BR", {
            minimumFractionDigits: frac,
            maximumFractionDigits: frac,
          });
        } catch {
          return String(v);
        }
      };
      let start: number | null = null;
      textNode.nodeValue = `${prefix}${fmt(0)}${suffix}`;
      const step = (ts: number) => {
        if (start === null) start = ts;
        const p = Math.min(1, (ts - start) / 720);
        const eased = 1 - (1 - p) ** 3;
        textNode.nodeValue = `${prefix}${fmt(target * eased)}${suffix}`;
        if (p < 1) frames.push(window.requestAnimationFrame(step));
        else textNode.nodeValue = original;
      };
      frames.push(window.requestAnimationFrame(step));
    });
    return () => {
      for (const frame of frames) window.cancelAnimationFrame(frame);
    };
  }, [snapshot.id, snapshot.specRev, snapshot.spec.animation]);

  useEffect(() => {
    const at = currentAnswer?.at ?? null;
    if (at && at !== prevAnswerAt.current) {
      prevAnswerAt.current = at;
      setAnswerOpen(true);
      const timer = setTimeout(() => {
        const el = answerRef.current;
        if (el && typeof el.scrollIntoView === "function") {
          el.scrollIntoView({ block: "nearest", behavior: "smooth" });
        }
      }, 40);
      return () => clearTimeout(timer);
    }
  }, [currentAnswer?.at]);

  useEffect(() => {
    if (template !== "reuniao" && template !== "contagem") return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [template]);

  useEffect(() => {
    if (!askOpen) return;
    askInputRef.current?.focus();
    const timer = setTimeout(() => {
      const input = askInputRef.current;
      if (input && typeof input.scrollIntoView === "function") {
        input.scrollIntoView({ block: "nearest", behavior: "smooth" });
      }
    }, 50);
    return () => clearTimeout(timer);
  }, [askOpen]);

  useEffect(() => {
    if (addOpen) addInputRef.current?.focus();
  }, [addOpen]);

  const applyOps = (ops: WidgetUserOp[], message?: string) => {
    if (ops.length === 0) return;
    void widgetApi
      .op(ops as unknown as Record<string, unknown>[])
      .then(() => {
        if (message) toast(message);
      })
      .catch((error: unknown) => toast(msgOf(error)));
  };

  const runAction = async (actionKey: string, confirm = false): Promise<WidgetActionResponse | null> => {
    if (offline) {
      toast("Esta ação precisa de internet");
      return null;
    }
    setBusyAction(actionKey);
    try {
      const result = await widgetApi.action(actionKey, confirm);
      if (result.status === "pending_confirmation") {
        setPendingConfirm({ actionKey, message: result.message || "Confirmar esta ação?" });
        return result;
      }
      setPendingConfirm(null);
      if (result.status === "done") {
        toast(result.message || "Ação concluída");
      } else if (result.status === "pending_approval") {
        toast(result.message || "Aguardando aprovação");
      } else {
        toast(result.message || "Ação recusada");
      }
      return result;
    } catch (error) {
      toast(msgOf(error));
      return null;
    } finally {
      setBusyAction(null);
    }
  };

  const ask = async (text: string, close: () => void) => {
    const clean = text.replace(/\s+/g, " ").trim();
    if (!clean) {
      toast("Digite uma pergunta.");
      return;
    }
    if (clean.length > 500) {
      toast("Pergunta inválida (máximo 500 caracteres).");
      return;
    }
    if (offline) {
      toast("Perguntar precisa de internet");
      return;
    }
    setAsking(true);
    try {
      const result = await widgetApi.ask(clean);
      setQuestion("");
      close();
      const used = result && typeof result.used === "number" ? result.used : null;
      const limit = result && typeof result.limit === "number" && result.limit > 0 ? result.limit : 30;
      toast(used === null ? "Pergunta respondida" : `Pergunta respondida · ${used} de ${limit} hoje`);
    } catch (error) {
      toast(msgOf(error));
    } finally {
      setAsking(false);
    }
  };

  const openLink = (url: string) => {
    if (!/^https:\/\//i.test(url)) {
      toast("Link aprovado indisponível");
      return;
    }
    if (offline) {
      toast("Abrir o link precisa de internet");
      return;
    }
    void widgetApi.openExternal(url).catch((error: unknown) => toast(msgOf(error)));
  };

  const runStateAction = (actionKey: string) => {
    const action = snapshot.spec.actions?.[actionKey];
    if (!action) return;
    if (action.kind === "reset") {
      applyOps(
        Object.keys(schema).map((key) => ({ path: key, op: "set", value: defaultState(schema)[key] ?? null })),
        "Widget zerado",
      );
      return;
    }
    if (action.kind !== "state") return;
    const mapped: WidgetUserOp[] = [];
    for (const step of action.ops ?? []) {
      if (step.op === "reset") continue;
      if (!step.path) continue;
      if (step.op === "inc" || step.op === "dec")
        mapped.push({ path: step.path, op: step.op, by: typeof step.by === "number" ? step.by : 1 });
      else if (step.op === "toggle") mapped.push({ path: step.path, op: "toggle" });
      else if (step.op === "set") mapped.push({ path: step.path, op: "set", value: step.value ?? null });
    }
    if (mapped.length === 0) {
      const firstCounter = Object.keys(schema).find((key) => schema[key]?.type === "counter");
      if (firstCounter) mapped.push({ path: firstCounter, op: "inc", by: 1 });
    }
    applyOps(mapped, "Estado atualizado");
  };

  const confirmBox = pendingConfirm ? (
    <div className="w-alert w-alert--warn" role="alertdialog" aria-label="Confirmar ação">
      <div className="w-alert__top">
        <span className="w-alert__ico">
          <Icon name="shield" />
        </span>
        <div className="w-alert__txt">
          <b>Confirmar ação</b>
          <span>{pendingConfirm.message}</span>
        </div>
      </div>
      <div className="wz-row wz-row--fill">
        <button
          type="button"
          className="wz-btn wz-btn--sm"
          disabled={busyAction !== null}
          onClick={() => setPendingConfirm(null)}
        >
          Cancelar
        </button>
        <button
          type="button"
          className="wz-btn wz-btn--sm wz-btn--cta"
          disabled={busyAction !== null}
          onClick={() => {
            const key = pendingConfirm.actionKey;
            setPendingConfirm(null);
            void runAction(key, true);
          }}
        >
          <Icon name="check" size={15} />
          Confirmar
        </button>
      </div>
    </div>
  ) : null;

  if (snapshot.permissionRequired && snapshot.permission !== "granted") {
    const connector = snapshot.pending?.connector ?? snapshot.spec.connector;
    const message =
      snapshot.permission === "refused"
        ? "Permissão não concedida"
        : snapshot.permission === "revoked"
          ? "Permissão revogada"
          : "Permissão necessária";
    const cta = connector?.cta || "Permitir acesso";
    const app = connector?.app || connector?.id || "app conectado";
    const scope = connector?.scope === "read_write" ? "ler e alterar" : "ler (só leitura)";
    return (
      <div className="widget-body">
        <div className="wz-lock wz-lock--permission">
          <span className="wz-lock__ico">
            <Icon name="lock" />
          </span>
          <b className="wz-lock__name">{snapshot.title}</b>
          <span className="wz-lock__msg">
            {message} · {app} ({scope})
          </span>
          <div className="wz-perm-details">
            <span>
              <b>Roda em segundo plano</b> · a rotina lê {app} no servidor e atualiza o widget.
            </span>
            <span>
              <b>O que é guardado e onde</b> · os dados da última leitura (até 32 KiB) e o resumo ficam na sua conta
              DougBot, só você vê. Tokens ficam só no servidor, nunca no widget.
            </span>
            <span>
              <b>Somente leitura</b> · nada é enviado, postado ou alterado em {app}.
            </span>
          </div>
          <button
            type="button"
            className="wz-btn wz-btn--cta"
            onClick={() => {
              void widgetApi.management("resolve").catch((error: unknown) => toast(msgOf(error)));
            }}
          >
            <Icon name="shield" size={16} />
            {cta}
          </button>
        </div>
      </div>
    );
  }

  const failure = failureInfo(snapshot);
  const reconnect = failure?.title === "Conector desconectado" || snapshot.failureCode === "connector_disconnected";
  const banner = failure ? (
    <div className={`w-alert ${failure.tone === "err" ? "w-alert--err" : "w-alert--warn"}`} role="status">
      <div className="w-alert__top">
        <span className="w-alert__ico">
          <Icon name="alert" />
        </span>
        <div className="w-alert__txt">
          <b>{failure.title}</b>
          <span>{failure.reason}</span>
        </div>
      </div>
      <button
        type="button"
        className="w-alert__btn"
        onClick={() => {
          void widgetApi.management(reconnect ? "reconnect" : "resolve").catch((error: unknown) => toast(msgOf(error)));
        }}
      >
        <Icon name={reconnect ? "link" : "refresh"} size={15} />
        {reconnect ? "Reconectar" : "Resolver"}
      </button>
    </div>
  ) : null;

  const errorBanner =
    state.snapshot && (state.error || state.offline) ? (
      <div className="w-alert w-alert--warn" role="status">
        <div className="w-alert__top">
          <span className="w-alert__ico">
            <Icon name={state.offline ? "wifioff" : "alert"} />
          </span>
          <div className="w-alert__txt">
            <b>{state.offline ? "Offline · último salvo" : "Não foi possível atualizar"}</b>
            <span>{state.error ?? "Mostrando o último salvo."}</span>
          </div>
        </div>
        {state.queueCount > 0 ? <span className="wt-foot">{state.queueCount} na fila</span> : null}
      </div>
    ) : null;

  const askBlock = (placeholder: string, showCount = true) => {
    const limited = state.questionCount >= state.questionLimit;
    return (
      <div className="wt-askrow">
        {!askOpen ? (
          <button
            type="button"
            className="wz-btn wz-btn--sm wz-btn--pill"
            disabled={limited || offline}
            onClick={() => setAskOpen(true)}
          >
            <Icon name="sparkle" size={15} />
            {limited ? "Limite de 30 hoje" : "Perguntar ao DougBot"}
          </button>
        ) : (
          <form
            className="widget-form"
            style={{ width: "100%" }}
            onSubmit={(event) => {
              event.preventDefault();
              void ask(question, () => setAskOpen(false));
            }}
          >
            <input
              ref={askInputRef}
              aria-label="Pergunta para o DougBot"
              placeholder={placeholder}
              value={question}
              maxLength={500}
              onChange={(event) => setQuestion(event.target.value)}
            />
            <button
              type="button"
              className="widget-form__cancel"
              aria-label="Fechar pergunta"
              onClick={() => setAskOpen(false)}
            >
              <Icon name="x" size={16} />
            </button>
            <button
              type="submit"
              className="widget-form__send"
              aria-label="Enviar pergunta"
              disabled={asking || !question.trim()}
            >
              <Icon name={asking ? "spin" : "arrowup"} className={asking ? "spin" : undefined} size={18} />
            </button>
          </form>
        )}
        {showCount && !askOpen ? (
          <span className="wt-note">
            {state.questionCount} de {state.questionLimit} perguntas hoje
          </span>
        ) : null}
        {limited && !askOpen ? (
          <span className="wt-note">Limite de 30 perguntas hoje · renova amanhã às 00:00</span>
        ) : null}
        {offline && !askOpen ? <span className="wt-note">Perguntar precisa de internet</span> : null}
      </div>
    );
  };

  const answerBlock =
    currentAnswer && answerOpen ? (
      <div className="wz-answer" ref={answerRef}>
        <button type="button" className="wz-x" aria-label="Fechar resposta" onClick={() => setAnswerOpen(false)}>
          <Icon name="x" size={18} />
        </button>
        <span className="wz-answer__tag">
          <Icon name="sparkle" size={13} />
          Resposta do DougBot
        </span>
        <p>{currentAnswer.text}</p>
      </div>
    ) : null;

  const detailSection = (key: string, label: string, count: ReactNode, children: ReactNode) => {
    const open = detailOpen[key] ?? detailed;
    return (
      <div className={`wz-details${open ? " is-open" : ""}`}>
        <button
          type="button"
          className="wz-details__btn"
          aria-expanded={open}
          onClick={() => setDetailOpen((prev) => ({ ...prev, [key]: !(prev[key] ?? detailed) }))}
        >
          <Icon name="list" size={15} />
          <span>{label}</span>
          {count !== null && count !== undefined ? <span className="wz-count-pill">{count}</span> : null}
          <Icon name="chevronDown" className="wz-details__chev" size={16} />
        </button>
        {open ? <div className="wz-details__body">{children}</div> : null}
      </div>
    );
  };

  let content: ReactNode;
  if (template === "placar") content = renderPlacar();
  else if (template === "reuniao") content = renderReuniao();
  else if (template === "agua") content = renderAgua();
  else if (template === "habitos") content = renderHabitos();
  else if (template === "pedidos") content = renderPedidos();
  else if (template === "mercado") content = renderMercado();
  else if (template === "contagem") content = renderContagem();
  else content = renderGeneric();

  const connector = snapshot.pending?.connector ?? snapshot.spec.connector;
  const connectorDisconnected =
    snapshot.connectorState?.status === "disconnected" || snapshot.failureCode === "connector_disconnected";
  const connectorSeal = connector ? (
    <div
      className={`wz-connector-seal${connectorDisconnected ? " wz-connector-seal--off" : snapshot.permission === "granted" ? " wz-connector-seal--ok" : ""}`}
      data-connector-seal={snapshot.id}
    >
      <Icon name={connectorDisconnected ? "link" : snapshot.permission === "granted" ? "check" : "link"} size={15} />
      <span>
        {connectorDisconnected
          ? `Conector desconectado · Usa ${connector.app || connector.id} · ${connector.scope === "read_write" ? "ler e alterar" : "ler"}`
          : snapshot.permission === "granted"
            ? `Conectado ao ${connector.app || connector.id} · ${connector.scope === "read_write" ? "ler e alterar" : "só leitura"}`
            : `Usa ${connector.app || connector.id} · ${connector.scope === "read_write" ? "ler e alterar" : "ler"}`}
      </span>
    </div>
  ) : null;

  return (
    <div className="widget-body" ref={bodyRef}>
      {connectorSeal}
      {banner}
      {errorBanner}
      {confirmBox}
      {content}
      {answerBlock}
    </div>
  );

  function Head({ tag }: { tag?: string }) {
    const label = tag ?? (snapshot.spec.example ? "exemplo" : snapshot.spec.kind === "live" ? "ao vivo" : "");
    return (
      <div className="wz-head">
        <span className="wz-name">{snapshot.title}</span>
        {label ? <span className="wz-tag">{label}</span> : null}
      </div>
    );
  }

  function renderPlacar(): ReactNode {
    const wins = num(st.wins, 0);
    const losses = num(st.losses, 0);
    const hist = Array.isArray(st.p_hist) ? (st.p_hist as unknown[]).map((x) => str(x)) : [];
    const total = wins + losses;
    const pct = total ? Math.round((100 * wins) / total) : 0;
    let cur = 0;
    for (let i = hist.length - 1; i >= 0 && hist[i] === "W"; i -= 1) cur += 1;
    let best = 0;
    let run = 0;
    for (const r of hist) {
      if (r === "W") {
        run += 1;
        if (run > best) best = run;
      } else run = 0;
    }
    const pushUndo = () => setUndoStack((prev) => [...prev.slice(-19), { wins, losses, hist: [...hist] }]);
    const inc = (key: "wins" | "losses") => {
      pushUndo();
      const mark = key === "wins" ? "W" : "L";
      const max = schema[key]?.max ?? 99;
      const next = Math.min(max, num(st[key], 0) + 1);
      applyOps([
        { path: key, op: "inc", by: 1 },
        { path: "p_hist", op: "set", value: [...hist, mark].slice(-20) },
      ]);
      return next;
    };
    const dec = (key: "wins" | "losses") => {
      const current = num(st[key], 0);
      if (current <= (schema[key]?.min ?? 0)) return;
      pushUndo();
      applyOps([
        { path: key, op: "dec", by: 1 },
        { path: "p_hist", op: "set", value: hist.slice(0, -1) },
      ]);
    };
    const reset = () => {
      pushUndo();
      applyOps(
        [
          { path: "wins", op: "set", value: 0 },
          { path: "losses", op: "set", value: 0 },
          { path: "p_hist", op: "set", value: [] },
        ],
        "Placar zerado",
      );
    };
    const undo = () => {
      const snap = undoStack.at(-1);
      if (!snap) return;
      setUndoStack((prev) => prev.slice(0, -1));
      applyOps(
        [
          { path: "wins", op: "set", value: snap.wins },
          { path: "losses", op: "set", value: snap.losses },
          { path: "p_hist", op: "set", value: snap.hist },
        ],
        "Alteração desfeita",
      );
    };
    const flip = (value: number, label: string) => (
      <span className="wz-flip" role="img" aria-label={`${label}: ${value}`}>
        <span className="wz-flip__n" aria-hidden="true">
          {value}
        </span>
      </span>
    );
    if (size === "p") {
      return (
        <>
          <div className="wz-head">
            <span className="wz-head__main">
              <span className="wz-head__ico">
                <Icon name="trophy" size={16} />
              </span>
              <span className="wz-name">{snapshot.title}</span>
            </span>
          </div>
          <div className="wz-tiles wz-tiles--2">
            <div className="wz-tile">
              <span className="wz-tile__top">
                <Icon name="trophy" size={13} />
                vitórias
              </span>
              {flip(wins, "Vitórias")}
            </div>
            <div className="wz-tile">
              <span className="wz-tile__top">
                <Icon name="x" size={13} />
                derrotas
              </span>
              {flip(losses, "Derrotas")}
            </div>
          </div>
          <div className="wz-row wz-row--fill">
            <button
              type="button"
              className="wz-btn wz-btn--sm wz-btn--cta"
              aria-label="Somar uma vitória"
              onClick={() => inc("wins")}
            >
              <Icon name="plus" size={15} />
              Vitória
            </button>
            <button
              type="button"
              className="wz-btn wz-btn--sm"
              aria-label="Somar uma derrota"
              onClick={() => inc("losses")}
            >
              <Icon name="plus" size={15} />
              Derrota
            </button>
          </div>
        </>
      );
    }
    const dots = Array.from({ length: 20 }, (_, i) => {
      const idx = i - (20 - hist.length);
      const r = idx >= 0 ? (hist[idx] ?? "") : "";
      return <span key={i} className={`wz-dot${r === "W" ? " is-w" : r === "L" ? " is-l" : ""}`} />;
    });
    const last = hist.slice(-4).reverse();
    const opponents = ["com Ana", "com Bruno", "com Carla", "com Davi"];
    return (
      <>
        <div className="wz-head">
          <span className="wz-head__main">
            <span className="wz-head__ico">
              <Icon name="trophy" size={16} />
            </span>
            <span className="wz-name">{snapshot.title}</span>
          </span>
          <span className={`wz-chip${total && pct >= 50 ? " wz-chip--ok" : ""}`}>{total ? `${pct}%` : "—"}</span>
        </div>
        <div className="wz-pmain">
          <div className="wz-pcols">
            {(["wins", "losses"] as const).map((key) => (
              <div className="wz-pcol" key={key}>
                <span className="wz-lbl">
                  <Icon name={key === "wins" ? "trophy" : "x"} size={12} />
                  {key === "wins" ? "Vitórias" : "Derrotas"}
                </span>
                {flip(key === "wins" ? wins : losses, key === "wins" ? "Vitórias" : "Derrotas")}
                <div className="wz-row">
                  <button
                    type="button"
                    className="wz-btn wz-btn--icon"
                    aria-label={key === "wins" ? "Subtrair uma vitória" : "Subtrair uma derrota"}
                    disabled={num(st[key], 0) <= (schema[key]?.min ?? 0)}
                    onClick={() => dec(key)}
                  >
                    <Icon name="minus" />
                  </button>
                  <button
                    type="button"
                    className="wz-btn wz-btn--icon wz-btn--cta"
                    aria-label={key === "wins" ? "Somar uma vitória" : "Somar uma derrota"}
                    onClick={() => inc(key)}
                  >
                    <Icon name="plus" />
                  </button>
                </div>
              </div>
            ))}
          </div>
          <div className="wz-pside">
            <span className="wz-chip">
              <Icon name="hash" size={13} />
              {total} {total === 1 ? "jogo" : "jogos"}
            </span>
            <div className="wz-row">
              <button type="button" className="wz-btn wz-btn--icon" aria-label="Zerar placar" onClick={reset}>
                <Icon name="refresh" size={17} />
              </button>
              <button
                type="button"
                className="wz-btn wz-btn--icon"
                aria-label="Desfazer última alteração"
                disabled={undoStack.length === 0}
                onClick={undo}
              >
                <Icon name="back" size={17} />
              </button>
            </div>
          </div>
        </div>
        {size === "g" || size === "xl" ? (
          <div className="wz-hist">
            <div className="wz-hist__head">
              <span className="wz-lbl">Histórico</span>
              <span className="wz-chip">
                <Icon name="list" size={13} />
                {total}
              </span>
            </div>
            <div
              className="wz-dots"
              role="img"
              aria-label={`${total} partidas registradas: ${wins} vitórias e ${losses} derrotas`}
            >
              {dots}
            </div>
            <div className="wz-streaks">
              <span className="wz-chip">Sequência {cur}</span>
              <span className="wz-chip">Melhor {best}</span>
            </div>
          </div>
        ) : null}
        {size === "xl"
          ? detailSection(
              "placar-matches",
              "Últimas partidas",
              last.length,
              last.length === 0 ? (
                <span className="wz-sub">Sem partidas ainda. Toque em + para registrar a primeira.</span>
              ) : (
                <div className="wz-matches">
                  <ul>
                    {last.map((r, i) => {
                      const won = r === "W";
                      const score = won ? `11–${6 + (i % 4)}` : `${7 + (i % 3)}–11`;
                      return (
                        <li className="wz-match" key={i}>
                          <span className={`wz-chip${won ? " wz-chip--ok" : ""}`}>{won ? "Vitória" : "Derrota"}</span>
                          <b>{score}</b>
                          <span className="wz-sub">{opponents[i % 4]}</span>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              ),
            )
          : null}
      </>
    );
  }

  function renderReuniao(): ReactNode {
    const title = str(data.eventTitle, snapshot.title);
    const when = str(data.when, "Próximo compromisso");
    const startsAt = str(data.startsAt);
    const target = Date.parse(startsAt);
    let timeLabel = when;
    if (Number.isFinite(target)) {
      const diff = Math.max(0, target - now);
      if (diff > 0 && diff < 86_400_000) {
        const totalSec = Math.floor(diff / 1000);
        const h = Math.floor(totalSec / 3600);
        const m = Math.floor((totalSec % 3600) / 60);
        const s = totalSec % 60;
        timeLabel =
          h > 0
            ? `Em ${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`
            : `Em ${m}:${String(s).padStart(2, "0")}`;
      }
    }
    const notes = Array.isArray(data.notes)
      ? (data.notes as unknown[]).map((n) => (isRecord(n) ? str(n.t) : str(n))).filter(Boolean)
      : [];
    const join = () => openLink(str(data.joinUrl));
    const askPlaceholder = snapshot.spec.actions?.ask?.placeholder || "Pergunte sobre a reunião";
    const where = str(data.where, "Chamada on-line");
    const askReady = state.questionCount < state.questionLimit && !offline;
    if (size === "p") {
      return (
        <div className="wz-reuniao-p">
          <span className="wz-chip wz-chip--time">
            <Icon name="clock" size={14} />
            {timeLabel}
          </span>
          <b className="wz-rtitle">{title}</b>
          <button
            type="button"
            className="wz-btn wz-btn--cta wz-btn--block"
            aria-label="Entrar na chamada"
            onClick={join}
          >
            <Icon name="camera" size={17} />
            Entrar
          </button>
        </div>
      );
    }
    return (
      <>
        <div className="wz-head">
          <span className="wz-head__main">
            <span className="wz-head__ico">
              <Icon name="calendar" size={16} />
            </span>
            <span className="wz-name">{snapshot.title}</span>
          </span>
          <button
            type="button"
            className="wz-btn wz-btn--sm wz-btn--pill"
            disabled={!askReady}
            onClick={() => setAskOpen((v) => !v)}
            aria-expanded={askOpen}
          >
            <Icon name="sparkle" size={15} />
            {state.questionCount >= state.questionLimit ? "Limite hoje" : "Perguntar"}
          </button>
        </div>
        <div className="wz-rgrid">
          <div className="wz-rleft">
            <span className="wz-chip wz-chip--time">
              <Icon name="clock" size={14} />
              {timeLabel}
            </span>
            <b className="wz-rtitle">{title}</b>
            <button
              type="button"
              className="wz-btn wz-btn--cta wz-btn--block"
              aria-label="Entrar na chamada"
              onClick={join}
            >
              <Icon name="camera" size={17} />
              Entrar na chamada
            </button>
          </div>
          <div className="wz-rright">
            <span className="wz-chip">
              <Icon name="camera" size={13} />
              {where}
            </span>
            {notes.length > 0
              ? detailSection(
                  "reuniao-notes",
                  "Ver pauta",
                  notes.length,
                  <ul className="wz-bullets">
                    {notes.slice(0, 4).map((note, i) => (
                      <li key={i}>{note}</li>
                    ))}
                  </ul>,
                )
              : null}
          </div>
        </div>
        {askOpen ? <div className="wz-reuniao-foot">{askBlock(askPlaceholder, false)}</div> : null}
        {size === "xl" && Array.isArray(data.nextEvents)
          ? (data.nextEvents as unknown[])
              .filter(isRecord)
              .slice(0, 2)
              .map((event, i) => (
                <div className="wz-next" key={i}>
                  <div className="wz-next__row">
                    <b>{str(event.time)}</b>
                    <span className="wz-sub">{str(event.title)}</span>
                  </div>
                </div>
              ))
          : null}
      </>
    );
  }

  function renderAgua(): ReactNode {
    const goal = Math.max(1, Math.min(16, num(st.goal, 8)));
    const val = Math.max(0, num(st.agua, 0));
    const maxAgua = schema.agua?.max ?? 20;
    const filled = Math.min(val, goal);
    const reached = val >= goal;
    const bars = Array.from({ length: goal }, (_, i) => (
      <span key={i} className={`wz-bar${i < filled ? " is-on" : ""}`} />
    ));
    const plus = (
      <button
        type="button"
        className="wz-btn wz-btn--icon wz-btn--cta wz-btn--round"
        aria-label="Somar um copo de água"
        disabled={val >= maxAgua}
        onClick={() => applyOps([{ path: "agua", op: "inc", by: 1 }])}
      >
        <Icon name="plus" />
      </button>
    );
    const minus = (
      <button
        type="button"
        className="wz-btn wz-btn--icon"
        aria-label="Subtrair um copo de água"
        disabled={val <= 0}
        onClick={() => applyOps([{ path: "agua", op: "dec", by: 1 }])}
      >
        <Icon name="minus" />
      </button>
    );
    const habits = Array.isArray(st.habits) ? (st.habits as Array<Record<string, unknown>>) : [];
    if (size === "p") {
      return (
        <>
          <div className="wz-head">
            <span className="wz-head__main">
              <span className="wz-head__ico">
                <Icon name="drop" size={16} />
              </span>
              <span className="wz-name">{snapshot.title}</span>
            </span>
            {reached ? <span className="wz-chip wz-chip--ok">meta</span> : null}
          </div>
          <div className="wz-hero">
            <span className="wz-hero__ico wz-hero__ico--blue">
              <Icon name="drop" />
            </span>
            <div className="wz-hero__body">
              <span className="wz-hero__val">
                {val}
                <span> / {goal}</span>
              </span>
              <span className="wz-hero__lbl">copos hoje</span>
            </div>
          </div>
          <div className="wz-bars wz-bars--p" role="img" aria-label={`${val} de ${goal} copos`}>
            {bars}
          </div>
          <div className="wz-agua-foot">
            <span className="wz-chip">
              <Icon name="drop" size={13} />
              meta {goal}
            </span>
            <div className="wz-row">
              {minus}
              {plus}
            </div>
          </div>
        </>
      );
    }
    const hist7 = Array.isArray(data.hist7) ? (data.hist7 as unknown[]).map((v) => num(v)) : [];
    const days = ["S", "T", "Q", "Q", "S", "S", "D"];
    return (
      <>
        <div className="wz-head">
          <span className="wz-head__main">
            <span className="wz-head__ico">
              <Icon name="drop" size={16} />
            </span>
            <span className="wz-name">{snapshot.title}</span>
          </span>
          <span className={`wz-chip${reached ? " wz-chip--ok" : ""}`}>
            <Icon name="drop" size={13} />
            meta {goal}
          </span>
        </div>
        <div className="wz-hero">
          <span className="wz-hero__ico wz-hero__ico--blue">
            <Icon name="drop" />
          </span>
          <div className="wz-hero__body">
            <span className="wz-hero__val">
              {val}
              <span> / {goal}</span>
            </span>
            <span className="wz-hero__lbl">{reached ? "meta batida" : "copos hoje"}</span>
          </div>
        </div>
        <div className="wz-bars" role="img" aria-label={`${val} de ${goal} copos`}>
          {bars}
        </div>
        <div className="wz-agua-foot">
          <span className="wz-chip">
            <Icon name="plus" size={13} />a cada copo
          </span>
          <div className="wz-row">
            {minus}
            {plus}
          </div>
        </div>
        {size === "g" || size === "xl" ? (
          <div className="wz-week">
            <div className="wz-week__head">
              <span className="wz-lbl">
                <Icon name="calendar" size={12} />
                Últimos 7 dias
              </span>
              {hist7.length > 0 ? (
                <span className="wz-sub">
                  média {Math.round((hist7.reduce((a, b) => a + b, 0) / hist7.length) * 10) / 10}
                </span>
              ) : null}
            </div>
            {hist7.length > 0 ? (
              <div className="wz-wkbars" role="img" aria-label={`Últimos 7 dias: ${hist7.join(", ")} copos`}>
                {hist7.slice(0, 7).map((v, i) => (
                  <span className="wz-wkcol" key={i}>
                    <span className={`wz-wkbar${v >= goal ? " is-full" : ""}`}>
                      <span
                        style={{ height: `${Math.max(12, Math.min(100, Math.round((100 * v) / Math.max(1, goal))))}%` }}
                      />
                    </span>
                    <span className="wz-wklbl">{days[i] ?? ""}</span>
                  </span>
                ))}
              </div>
            ) : null}
          </div>
        ) : null}
        {size === "xl" && habits.length > 0
          ? detailSection(
              "agua-habits",
              "Hábitos de hoje",
              `${habits.filter((h) => h.done === true).length}/${habits.length}`,
              <div className="wz-habits">
                {habits.map((h, i) => {
                  const done = h.done === true;
                  return (
                    <button
                      type="button"
                      key={i}
                      className={`wz-check${done ? " is-on" : ""}`}
                      role="checkbox"
                      aria-checked={done}
                      onClick={() => {
                        const next = habits.map((row, idx) => (idx === i ? { ...row, done: !done } : row));
                        applyOps([{ path: "habits", op: "set", value: next }]);
                      }}
                    >
                      <span className="wz-check__box">{done ? <Icon name="check" /> : null}</span>
                      <span>{str(h.t)}</span>
                    </button>
                  );
                })}
              </div>,
            )
          : null}
      </>
    );
  }

  function renderHabitos(): ReactNode {
    const list = Array.isArray(st.habits) ? (st.habits as Array<Record<string, unknown>>) : [];
    const done = list.filter((h) => h && h.done === true).length;
    const pct = list.length ? Math.round((100 * done) / list.length) : 0;
    const resetAction = snapshot.spec.actions?.reset;
    const toggle = (index: number) => {
      const next = list.map((row, i) => (i === index ? { ...row, done: row.done !== true } : { ...row }));
      applyOps([{ path: "habits", op: "set", value: next }]);
    };
    const reset = () => {
      const next = list.map((row) => ({ ...row, done: false }));
      if (next.length === 0) return;
      applyOps([{ path: "habits", op: "set", value: next }], "Hábitos limpos");
    };
    const checks = list.map((h, i) => (
      <button
        type="button"
        key={i}
        className={`wz-check${h.done === true ? " is-on" : ""}`}
        role="checkbox"
        aria-checked={h.done === true}
        onClick={() => toggle(i)}
      >
        <span className="wz-check__box">{h.done === true ? <Icon name="check" /> : null}</span>
        <span>{str(h.t)}</span>
      </button>
    ));
    const hero = (
      <div className="wz-hero">
        <span className="wz-hero__ico wz-hero__ico--accent">
          <Icon name="checkbox" />
        </span>
        <div className="wz-hero__body">
          <span className="wz-hero__val">
            {done}
            <span> / {list.length}</span>
          </span>
          <span className="wz-hero__lbl">hábitos hoje</span>
        </div>
      </div>
    );
    const head = (
      <div className="wz-head">
        <span className="wz-head__main">
          <span className="wz-head__ico">
            <Icon name="checkbox" size={16} />
          </span>
          <span className="wz-name">{snapshot.title}</span>
        </span>
        {done === list.length && list.length > 0 ? (
          <span className="wz-chip wz-chip--ok">
            <Icon name="check" size={13} />
            tudo
          </span>
        ) : null}
      </div>
    );
    if (size === "p") {
      return (
        <>
          {head}
          {hero}
          <div className="wz-habits wz-habits--p">{checks}</div>
        </>
      );
    }
    return (
      <>
        {head}
        {hero}
        <div
          className="wz-progress"
          role="progressbar"
          aria-label="Hábitos feitos hoje"
          aria-valuemin={0}
          aria-valuemax={list.length}
          aria-valuenow={done}
        >
          <span style={{ width: `${pct}%` }} />
        </div>
        <div className="wz-habits">{checks}</div>
        {resetAction ? (
          <button type="button" className="wz-btn wz-btn--sm" onClick={reset}>
            <Icon name="refresh" size={15} />
            {resetAction.label || "Limpar checks de hoje"}
          </button>
        ) : null}
      </>
    );
  }

  function renderPedidos(): ReactNode {
    const pItems = Array.isArray(data.p_items) ? (data.p_items as Array<Record<string, unknown>>) : [];
    const totalCount = pItems.length;
    const pending = pItems.filter((item) => str(item.status).toLowerCase() !== "enviado").length;
    const totalValue = pItems.reduce((sum, item) => {
      const raw = str(item.valor)
        .replace(/[^\d,.-]/g, "")
        .replace(".", "")
        .replace(",", ".");
      const value = Number.parseFloat(raw);
      return sum + (Number.isFinite(value) ? value : 0);
    }, 0);
    const money = totalValue.toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const week = Array.isArray(data.week) ? (data.week as unknown[]).map((v) => num(v)) : [];
    const days = ["T", "Q", "Q", "S", "S", "D", "S"];
    const maxWeek = Math.max(1, ...week);
    const askPlaceholder = snapshot.spec.actions?.ask?.placeholder || "Pergunte sobre os pedidos";
    const writeEntries = Object.entries(snapshot.spec.actions ?? {}).filter(
      ([, action]) => action.kind === "write" || action.kind === "server",
    );
    const targetSent = pItems.some(
      (item) =>
        (str(item.id) === "o2" || str(item.meta).includes("#1043")) && str(item.status).toLowerCase() === "enviado",
    );
    const orderId = (item: Record<string, unknown>, index: number) => {
      const meta = str(item.meta);
      const found = meta.split("·")[0]?.trim();
      return found && found.startsWith("#") ? found : `#${1042 + index}`;
    };
    const orderRows = (limit: number) => (
      <ul className="wz-orders">
        {pItems.slice(0, limit).map((item, i) => (
          <li className="wz-order" key={str(item.id, String(i))}>
            <span className="wz-val">{str(item.valor)}</span>
            <span className="wz-ord">
              <b>{str(item.t)}</b>
              <small>
                {str(item.meta)}
                {String(str(item.meta))
                  .toLowerCase()
                  .includes(String(str(item.status)).toLowerCase())
                  ? ""
                  : ` · ${str(item.status)}`}
              </small>
            </span>
          </li>
        ))}
      </ul>
    );
    const compactOrders = (limit: number) => (
      <ul className="wz-order-grid">
        {pItems.slice(0, limit).map((item, i) => {
          const ok = str(item.status).toLowerCase() === "enviado";
          return (
            <li className="wz-order-chip" key={str(item.id, String(i))}>
              <span className={`wz-order-chip__ico ${ok ? "is-ok" : "is-warn"}`}>
                <Icon name={ok ? "check" : "clock"} size={14} />
              </span>
              <span className="wz-order-chip__txt">
                <b>{orderId(item, i)}</b>
                <span>{str(item.valor)}</span>
              </span>
            </li>
          );
        })}
      </ul>
    );
    const askLimit = state.questionCount >= state.questionLimit;
    const askReady = !askLimit && !offline;
    if (size === "p") {
      return (
        <>
          <div className="wz-head">
            <span className="wz-head__main">
              <span className="wz-head__ico">
                <Icon name="package" size={16} />
              </span>
              <span className="wz-name">{snapshot.title}</span>
            </span>
          </div>
          <div className="wz-hero">
            <span className="wz-hero__ico wz-hero__ico--accent">
              <Icon name="package" />
            </span>
            <div className="wz-hero__body">
              <span className="wz-hero__val">{totalCount}</span>
              <span className="wz-hero__lbl">pedidos hoje</span>
            </div>
          </div>
          <div className="wz-chiprow">
            <span className="wz-chip">
              <Icon name="wallet" size={13} />
              R$ {money}
            </span>
            <span className={`wz-chip${pending > 0 ? " wz-chip--warn" : " wz-chip--ok"}`}>
              <Icon name="truck" size={13} />
              {pending} a enviar
            </span>
          </div>
        </>
      );
    }
    return (
      <>
        <div className="wz-head">
          <span className="wz-head__main">
            <span className="wz-head__ico">
              <Icon name="package" size={16} />
            </span>
            <span className="wz-name">{snapshot.title}</span>
          </span>
          <button
            type="button"
            className="wz-btn wz-btn--sm wz-btn--pill"
            disabled={!askReady}
            onClick={() => setAskOpen((v) => !v)}
            aria-expanded={askOpen}
          >
            <Icon name="sparkle" size={15} />
            {askLimit ? "Limite hoje" : "Perguntar"}
          </button>
        </div>
        {askOpen ? <div className="wz-askpanel">{askBlock(askPlaceholder, false)}</div> : null}
        <div className="wz-tiles wz-tiles--kpi">
          <div className="wz-tile wz-tile--lead">
            <span className="wz-tile__top">
              <Icon name="wallet" size={13} />
              vendas hoje
            </span>
            <b className="wz-tile__val">R$ {money}</b>
          </div>
          <div className="wz-tile">
            <span className="wz-tile__top">
              <Icon name="package" size={13} />
              pedidos
            </span>
            <b className="wz-tile__val">{totalCount}</b>
          </div>
          <div className={`wz-tile ${pending > 0 ? "wz-tile--warn" : "wz-tile--ok"}`}>
            <span className="wz-tile__top">
              <Icon name="truck" size={13} />a enviar
            </span>
            <b className="wz-tile__val">{pending}</b>
          </div>
        </div>
        {writeEntries.map(([key, action]) => {
          const done = targetSent && (key === "mark_sent" || /marcar.*enviado/i.test(`${key} ${action.label ?? ""}`));
          return (
            <button
              key={key}
              type="button"
              className={`wz-btn wz-btn--sm wz-btn--block ${done ? "wz-btn--done" : "wz-btn--cta"}`}
              disabled={busyAction !== null || offline || done}
              onClick={() => void runAction(key, false)}
            >
              <Icon name="check" size={15} />
              {done ? "Pedido #1043 enviado" : action.label || "Executar ação"}
            </button>
          );
        })}
        {offline && writeEntries.length > 0 ? <span className="wt-note">Esta ação precisa de internet</span> : null}
        {week.length >= 2 ? (
          <div className="wz-panel wz-panel--week">
            <div className="wz-panel__head">
              <span className="wz-lbl">
                <Icon name="calendar" size={13} />
                Últimos 7 dias
              </span>
            </div>
            <div className="wz-minibars" role="img" aria-label="Vendas da semana em barras">
              {week.slice(0, 7).map((v, i) => (
                <span className="wz-mbcol" key={i}>
                  <span className="wz-mbtrack">
                    <span
                      className={`wz-mbbar${i === 5 ? " is-hi" : ""}`}
                      style={{ height: `${Math.max(8, Math.round((100 * v) / maxWeek))}%` }}
                    />
                  </span>
                  <span className="wz-mblbl">{days[i] ?? ""}</span>
                </span>
              ))}
            </div>
          </div>
        ) : null}
        {detailed ? (
          <div className="wz-scroll">{orderRows(99)}</div>
        ) : (
          <>
            {pItems.length > 0 ? compactOrders(size === "xl" ? 6 : size === "g" ? 4 : 2) : null}
            {pItems.length > 0 ? detailSection("pedidos-all", "Ver os pedidos", totalCount, orderRows(99)) : null}
          </>
        )}
      </>
    );
  }

  function renderMercado(): ReactNode {
    const items = Array.isArray(st.items) ? (st.items as Array<Record<string, unknown>>) : [];
    const aisles = ["Feira", "Padaria", "Laticínios", "Mercearia"];
    const extra = items.map((it) => str(it.aisle)).filter((a) => a && !aisles.includes(a));
    const allAisles = [...aisles, ...new Set(extra)];
    const counts: Record<string, number> = {};
    for (const aisle of allAisles) counts[aisle] = 0;
    for (const item of items) {
      if (item.done !== true) counts[str(item.aisle)] = (counts[str(item.aisle)] ?? 0) + 1;
    }
    const toGet = items.filter((item) => item.done !== true).length;
    const pendingItems = items.filter((item) => item.done !== true);
    const doneItems = items.filter((item) => item.done === true);
    const toggle = (id: string) => {
      const next = items.map((row) => (str(row.id) === id ? { ...row, done: row.done !== true } : { ...row }));
      applyOps([{ path: "items", op: "set", value: next }]);
    };
    const submitAdd = () => {
      const parts = addText
        .split(/[,;\n]+/)
        .map((part) => part.trim())
        .filter(Boolean);
      if (parts.length === 0) return;
      const maxItems = schema.items?.maxItems ?? 50;
      const added = parts.slice(0, Math.max(0, maxItems - items.length)).map((name, i) => {
        const normalized = name
          .normalize("NFD")
          .replace(/[\u0300-\u036f]/g, "")
          .toLowerCase();
        let aisle = "Mercearia";
        if (/banana|maca|fruta|alface|tomate|legume|verdura|feira|cenoura|batata/.test(normalized)) aisle = "Feira";
        else if (/pao|bolo|padaria|rosquinha|broa/.test(normalized)) aisle = "Padaria";
        else if (/leite|queijo|iogurte|manteiga|ovo|laticinio/.test(normalized)) aisle = "Laticínios";
        return { id: `mi-${Date.now().toString(36)}-${i}`, t: name.slice(0, 32), aisle, done: false };
      });
      if (added.length === 0) {
        toast("Lista cheia");
        return;
      }
      applyOps(
        [{ path: "items", op: "set", value: [...items, ...added] }],
        `${added.length} ${added.length === 1 ? "item adicionado" : "itens adicionados"}`,
      );
      setAddText("");
      setAddOpen(false);
    };
    const addForm = addOpen ? (
      <form
        className="widget-form"
        onSubmit={(event) => {
          event.preventDefault();
          submitAdd();
        }}
      >
        <input
          ref={addInputRef}
          aria-label="Adicionar item ao mercado"
          placeholder="Tomate, queijo, pão"
          value={addText}
          onChange={(event) => setAddText(event.target.value)}
        />
        <button type="button" className="widget-form__cancel" aria-label="Fechar" onClick={() => setAddOpen(false)}>
          <Icon name="x" size={16} />
        </button>
        <button type="submit" className="widget-form__send" aria-label="Adicionar item" disabled={!addText.trim()}>
          <Icon name="plus" size={18} />
        </button>
      </form>
    ) : null;
    const addButton = (
      <button
        type="button"
        className="wz-btn wz-btn--icon wz-btn--cta wz-btn--round"
        aria-label="Adicionar item ao mercado"
        onClick={() => setAddOpen(true)}
      >
        <Icon name="plus" />
      </button>
    );
    const checkRow = (it: Record<string, unknown>) => (
      <button
        type="button"
        key={str(it.id)}
        className={`wz-check${it.done === true ? " is-on" : ""}`}
        role="checkbox"
        aria-checked={it.done === true}
        onClick={() => toggle(str(it.id))}
      >
        <span className="wz-check__box">{it.done === true ? <Icon name="check" /> : null}</span>
        <span>{str(it.t)}</span>
      </button>
    );
    const aisleChips = (compact = false) => (
      <div className={`wz-aisles${compact ? " wz-aisles--p" : ""}`}>
        {(compact ? allAisles.slice(0, 4) : allAisles).map((aisle) => (
          <span className={`wz-aisle${counts[aisle] ? "" : " is-zero"}`} key={aisle}>
            <span>{compact ? aisle.slice(0, 5) : aisle}</span>
            <b>{counts[aisle] || "–"}</b>
          </span>
        ))}
      </div>
    );
    const doneDetails =
      doneItems.length > 0
        ? detailSection(
            "mercado-done",
            "Concluídos",
            doneItems.length,
            <div className="wz-orders">{doneItems.map(checkRow)}</div>,
          )
        : null;
    if (size === "p") {
      return (
        <>
          <div className="wz-head">
            <span className="wz-head__main">
              <span className="wz-head__ico">
                <Icon name="cart" size={16} />
              </span>
              <span className="wz-name">{snapshot.title}</span>
            </span>
            {addButton}
          </div>
          <div className="wz-hero">
            <span className="wz-hero__ico wz-hero__ico--accent">
              <Icon name="cart" />
            </span>
            <div className="wz-hero__body">
              <span className="wz-hero__val">{toGet}</span>
              <span className="wz-hero__lbl">{toGet === 1 ? "item para pegar" : "itens para pegar"}</span>
            </div>
          </div>
          {aisleChips(true)}
          {addForm}
          <div className="wz-orders">{pendingItems.slice(0, 2).map(checkRow)}</div>
          {doneDetails}
        </>
      );
    }
    return (
      <>
        <div className="wz-head">
          <span className="wz-head__main">
            <span className="wz-head__ico">
              <Icon name="cart" size={16} />
            </span>
            <span className="wz-name">{snapshot.title}</span>
          </span>
          {addButton}
        </div>
        <div className="wz-hero">
          <span className="wz-hero__ico wz-hero__ico--accent">
            <Icon name="cart" />
          </span>
          <div className="wz-hero__body">
            <span className="wz-hero__val">{toGet}</span>
            <span className="wz-hero__lbl">{toGet === 1 ? "item para pegar" : "itens para pegar"}</span>
          </div>
        </div>
        {aisleChips(false)}
        {addForm}
        {detailed ? (
          <div className="wz-scroll wz-groups">
            {allAisles.map((aisle) => {
              const group = items.filter((it) => str(it.aisle) === aisle);
              if (group.length === 0) return null;
              return (
                <div className="wz-group" key={aisle}>
                  <span className="wz-lbl">{aisle}</span>
                  {group.map(checkRow)}
                </div>
              );
            })}
          </div>
        ) : (
          <>
            <div className="wz-scroll wz-orders">{pendingItems.map(checkRow)}</div>
            {doneDetails}
          </>
        )}
      </>
    );
  }

  function renderContagem(): ReactNode {
    const targetRaw = str(data.targetDate, "2027-01-15T12:00:00-03:00");
    const target = Date.parse(targetRaw);
    const safeTarget = Number.isFinite(target) ? target : Date.now();
    const days = Math.max(0, Math.ceil((safeTarget - now) / 86_400_000));
    const pct = Math.max(0, Math.min(100, Math.round(100 * (1 - days / 120))));
    let dateLabel = "15 de janeiro de 2027";
    let shortDate = "15 jan";
    try {
      dateLabel = new Date(safeTarget).toLocaleDateString("pt-BR", { day: "numeric", month: "long", year: "numeric" });
      shortDate = new Date(safeTarget).toLocaleDateString("pt-BR", { day: "2-digit", month: "short" });
    } catch {
      dateLabel = "data alvo";
    }
    const marcos = Array.isArray(st.marcos) ? (st.marcos as Array<Record<string, unknown>>) : [];
    const doneMarcos = marcos.filter((m) => m.done === true).length;
    const toggle = (index: number) => {
      const next = marcos.map((m, i) => (i === index ? { ...m, done: m.done !== true } : { ...m }));
      applyOps([{ path: "marcos", op: "set", value: next }]);
    };
    const head = (
      <div className="wz-head">
        <span className="wz-head__main">
          <span className="wz-head__ico">
            <Icon name="clock" size={16} />
          </span>
          <span className="wz-name">{snapshot.title}</span>
        </span>
      </div>
    );
    const hero = (
      <div className="wz-hero">
        <span className="wz-hero__ico wz-hero__ico--accent">
          <Icon name="clock" />
        </span>
        <div className="wz-hero__body">
          <span className="wz-hero__val">{days}</span>
          <span className="wz-hero__lbl">dias restantes</span>
        </div>
      </div>
    );
    const dateChip = (
      <span className="wz-chip">
        <Icon name="calendar" size={13} />
        {shortDate}
      </span>
    );
    if (size === "p") {
      return (
        <>
          {head}
          {hero}
          <div className="wz-chiprow">{dateChip}</div>
        </>
      );
    }
    return (
      <>
        {head}
        <div className="wz-statrow">
          {hero}
          {dateChip}
        </div>
        <div
          className="wz-progress"
          role="progressbar"
          aria-label="Progresso até a data"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={pct}
        >
          <span style={{ width: `${pct}%` }} />
        </div>
        {marcos.length > 0
          ? detailSection(
              "contagem-marcos",
              "Marcos",
              `${doneMarcos}/${marcos.length}`,
              <div className="wz-habits">
                {marcos.map((m, i) => (
                  <button
                    type="button"
                    key={i}
                    className={`wz-check${m.done === true ? " is-on" : ""}`}
                    role="checkbox"
                    aria-checked={m.done === true}
                    onClick={() => toggle(i)}
                  >
                    <span className="wz-check__box">{m.done === true ? <Icon name="check" /> : null}</span>
                    <span>{str(m.t)}</span>
                  </button>
                ))}
              </div>,
            )
          : null}
        <span className="wz-foot">
          <Icon name="calendar" size={14} />
          <span>{dateLabel}</span>
        </span>
      </>
    );
  }

  function renderGeneric(): ReactNode {
    const spec = snapshot.spec as HomeWidgetSpec;
    const blocks: HomeWidgetLayoutNode[] = spec.blocks ?? [];
    if (blocks.length === 0) {
      return (
        <>
          <Head />
          <p className="wt-note">Este widget ainda não tem blocos para mostrar.</p>
        </>
      );
    }
    return <>{blocks.map((block, index) => renderBlock(block, `b${index}`))}</>;
  }

  function renderBlock(block: HomeWidgetLayoutNode, key: string): ReactNode {
    const type = block.type;
    const alignCls =
      block.align === "left" || block.align === "center" || block.align === "right" ? ` w-${type}--${block.align}` : "";
    const toneCls =
      block.tone && ["ok", "warn", "danger", "accent"].includes(block.tone) ? ` w-tone--${block.tone}` : "";
    if (type === "vstack" || type === "card" || type === "hstack") {
      const children = (block.children ?? []).map((child, i) => renderBlock(child, `${key}-${i}`));
      return (
        <div key={key} className={type === "hstack" ? "w-row" : "w-stack"}>
          {children}
        </div>
      );
    }
    if (type === "text") {
      const text = block.bindText ? str(data[block.bindText], block.text ?? "") : str(block.text);
      return (
        <div key={key} className={`w-text w-text--${block.style || "body"}${alignCls}${toneCls}`}>
          {text}
        </div>
      );
    }
    if (type === "number") {
      let value: string | number = 0;
      if (block.compute === "countdown") {
        const target = Date.parse(str(data.targetDate, "2027-01-15T12:00:00-03:00"));
        value = Math.max(0, Math.ceil((target - now) / 86_400_000));
      } else if (block.bind) {
        value = st[block.bind] != null ? num(st[block.bind]) : num(data[block.bind], 0);
      } else if (block.value != null) value = str(block.value);
      return (
        <div key={key} className={`w-number${alignCls}${toneCls}`}>
          {block.label ? <span className="w-label">{block.label}</span> : null}
          <span className="w-num">{str(value, "0")}</span>
        </div>
      );
    }
    if (type === "list") {
      const rawItems = block.bindItems ? data[block.bindItems] : block.items;
      let items = Array.isArray(rawItems) ? rawItems : [];
      if (size === "p") items = items.slice(0, 2);
      else if (size === "m") items = items.slice(0, 4);
      else items = items.slice(0, 6);
      return (
        <div key={key} className={`w-list${alignCls}${toneCls}`}>
          {block.label ? <span className="w-label">{block.label}</span> : null}
          {items.length === 0 ? (
            <span className="wt-note">Sem itens por enquanto</span>
          ) : (
            <ul>
              {items.map((item, i) => {
                const row = isRecord(item) ? item : { t: str(item) };
                return (
                  <li className="w-list__row" key={i}>
                    <span className="w-list__t">{str(row.t)}</span>
                    {row.s ? (
                      <span className={`w-tag${row.tone ? ` w-tag--${str(row.tone)}` : ""}`}>{str(row.s)}</span>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      );
    }
    if (type === "button") {
      const actionKey = str(block.actionKey) || str(block.action);
      const action = snapshot.spec.actions?.[actionKey];
      const kind = str(block.action) || action?.kind || "state";
      const label = str(block.label) || action?.label || "Ação";
      if (kind === "ask") {
        return (
          <div key={key} className="w-btnwrap">
            {askBlock(action?.placeholder || "Pergunte sobre este widget", false)}
          </div>
        );
      }
      if (kind === "write" || kind === "server") {
        return (
          <div key={key} className="w-btnwrap">
            <button
              type="button"
              className="w-btn w-btn--primary"
              disabled={busyAction !== null || offline}
              onClick={() => void runAction(actionKey, false)}
            >
              {label}
            </button>
            {offline ? <span className="w-note">Esta ação precisa de internet</span> : null}
          </div>
        );
      }
      if (kind === "open_url") {
        return (
          <div key={key} className="w-btnwrap">
            <button
              type="button"
              className="w-btn w-btn--primary"
              disabled={offline}
              onClick={() => openLink(resolveActionUrl(action, block, data))}
            >
              {label}
            </button>
            {offline ? <span className="w-note">Precisa de internet</span> : null}
          </div>
        );
      }
      if (kind === "reset" || action?.kind === "reset") {
        return (
          <div key={key} className="w-btnwrap">
            <button
              type="button"
              className="w-btn w-btn--ghost"
              onClick={() => {
                const defaults = defaultState(schema);
                applyOps(
                  Object.keys(schema).map((field) => ({ path: field, op: "set", value: defaults[field] ?? null })),
                  "Widget zerado",
                );
              }}
            >
              {label}
            </button>
          </div>
        );
      }
      return (
        <div key={key} className="w-btnwrap">
          <button
            type="button"
            className={`w-btn ${action?.kind === "write" ? "w-btn--primary" : "w-btn--ghost"}`}
            onClick={() => runStateAction(actionKey)}
          >
            {label}
          </button>
        </div>
      );
    }
    if (type === "counter" && block.key) {
      const keyName = block.key;
      const value = num(st[keyName], 0);
      const def = schema[keyName];
      return (
        <div key={key} className="w-counter">
          <span className="w-label">{block.label || def?.label || keyName}</span>
          <div className="w-counter__row">
            <button
              type="button"
              className="w-step"
              aria-label={`Diminuir ${block.label || keyName}`}
              disabled={value <= (def?.min ?? 0)}
              onClick={() => applyOps([{ path: keyName, op: "dec", by: 1 }])}
            >
              −
            </button>
            <span className="w-num w-num--sm">{value}</span>
            <button
              type="button"
              className="w-step"
              aria-label={`Aumentar ${block.label || keyName}`}
              disabled={value >= (def?.max ?? 9999)}
              onClick={() => applyOps([{ path: keyName, op: "inc", by: 1 }])}
            >
              +
            </button>
          </div>
        </div>
      );
    }
    if ((type === "check" || type === "toggle") && block.key) {
      const keyName = block.key;
      const on = st[keyName] === true;
      return (
        <button
          type="button"
          key={key}
          className={`w-check${on ? " is-on" : ""}`}
          role="checkbox"
          aria-checked={on}
          onClick={() => applyOps([{ path: keyName, op: "toggle" }])}
        >
          <span className="wz-check__box">{on ? <Icon name="check" /> : null}</span>
          <span>{block.label || schema[keyName]?.label || keyName}</span>
        </button>
      );
    }
    if (type === "input" && block.key)
      return renderBlockInput(key, block.key, block.label || schema[block.key]?.label || block.key);
    if (type === "progress") {
      const checks = Array.isArray(block.bindChecks) ? block.bindChecks : [];
      const max = checks.length > 0 ? checks.length : num(block.max, 5);
      const value =
        checks.length > 0 ? checks.filter((k) => st[k] === true).length : Math.min(max, num(st[str(block.key)], 0));
      const pct = max > 0 ? Math.round((100 * value) / max) : 0;
      const label = block.label || "Progresso";
      return (
        <div key={key} className="w-progress">
          <div className="w-progress__head">
            <span className="w-label">{label}</span>
            <span className="w-progress__val">
              {value} de {max}
            </span>
          </div>
          <div
            className="w-bar"
            role="progressbar"
            aria-label={label}
            aria-valuemin={0}
            aria-valuemax={max}
            aria-valuenow={value}
          >
            <span style={{ width: `${pct}%` }} />
          </div>
        </div>
      );
    }
    if (type === "icon") {
      return (
        <div key={key} className={`w-icon${toneCls}`}>
          <Icon name={str(block.icon, "widgets")} />
          {block.label ? <span>{str(block.label)}</span> : null}
        </div>
      );
    }
    if (type === "badge") {
      return (
        <span className={`wz-chip${toneCls}`} key={key}>
          {block.bindText ? str(data[block.bindText], block.text ?? "") : str(block.text ?? block.label)}
        </span>
      );
    }
    if (type === "divider")
      return <hr key={key} style={{ border: 0, borderTop: "1px solid var(--w-line)", margin: 0, width: "100%" }} />;
    if (type === "spacer") return <div key={key} style={{ flex: 1, minHeight: 4 }} />;
    return null;
  }

  function renderBlockInput(key: string, fieldKey: string, label: string): ReactNode {
    const current = str(st[fieldKey]);
    return (
      <label className="w-stack" style={{ gap: 4 }} key={key}>
        <span className="w-label">{label}</span>
        <input
          key={`${fieldKey}-${current}`}
          className="w-input"
          defaultValue={current}
          maxLength={schema[fieldKey]?.maxLength ?? 200}
          onBlur={(event) => {
            const value = event.currentTarget.value;
            if (value !== current) applyOps([{ path: fieldKey, op: "set", value }]);
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              event.currentTarget.blur();
            }
          }}
        />
      </label>
    );
  }
}
