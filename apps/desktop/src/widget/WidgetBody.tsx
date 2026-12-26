// biome-ignore-all lint/suspicious/noArrayIndexKey: widget rows are fixed-order lists from the snapshot; the index is their position in this render
// biome-ignore-all lint/a11y/useSemanticElements: checklist rows are full-width buttons with a custom check box, matching the web widget
import type {
  HomeWidgetActionDef,
  HomeWidgetLayoutNode,
  HomeWidgetSpec,
  StateFieldDef,
} from "@dougbot/ui/home-widgets";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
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
}

const DAY_MS = 86_400_000;
// Safe cap below JS 32-bit signed setTimeout limit (2_147_483_647 ms).
const MAX_TIMEOUT_MS = 2_147_000_000;
const DATE_LONG_PT_BR = new Intl.DateTimeFormat("pt-BR", { day: "numeric", month: "long", year: "numeric" });
const DATE_SHORT_PT_BR = new Intl.DateTimeFormat("pt-BR", { day: "2-digit", month: "short" });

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
      return {
        tone: "err",
        title: "Conector desconectado",
        reason: "Reconecte o app conectado para atualizar. Os dados mostrados estão desatualizados.",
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

export function WidgetBody({ state, snapshot, toast }: BodyProps) {
  const [askOpen, setAskOpen] = useState(false);
  const [question, setQuestion] = useState("");
  const [asking, setAsking] = useState(false);
  const [answerOpen, setAnswerOpen] = useState(true);
  const [addOpen, setAddOpen] = useState(false);
  const [addText, setAddText] = useState("");
  const [pendingConfirm, setPendingConfirm] = useState<{ actionKey: string; message: string } | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [localMessage, setLocalMessage] = useState<string | null>(null);
  const [undoStack, setUndoStack] = useState<Array<{ wins: number; losses: number; hist: string[] }>>([]);
  const [now, setNow] = useState(() => Date.now());
  const currentAnswer = state.answer ?? snapshot.answer;
  const prevAnswerAt = useRef<string | null>(currentAnswer?.at ?? null);
  const askInputRef = useRef<HTMLInputElement | null>(null);
  const addInputRef = useRef<HTMLInputElement | null>(null);

  const template = snapshot.spec.template ?? "custom";
  const data = snapshot.data ?? {};
  const schema = snapshot.stateSchema ?? snapshot.spec.stateSchema ?? {};
  const st = state.state ?? {};
  const size = state.size;
  const offline = state.offline || state.status === "offline";

  useEffect(() => {
    const at = currentAnswer?.at ?? null;
    if (at && at !== prevAnswerAt.current) {
      prevAnswerAt.current = at;
      setAnswerOpen(true);
    }
  }, [currentAnswer?.at]);

  const reuniaoTarget = template === "reuniao" ? Date.parse(str(data.startsAt)) : Number.NaN;
  const contagemParsed =
    template === "contagem" ? Date.parse(str(data.targetDate, "2027-01-15T12:00:00-03:00")) : Number.NaN;
  const contagemSafeTarget = Number.isFinite(contagemParsed) ? contagemParsed : now;
  const contagemDates = useMemo(() => {
    if (template !== "contagem") return { long: "", short: "" };
    const date = new Date(contagemSafeTarget);
    let long = "15 de janeiro de 2027";
    let short = "";
    try {
      long = DATE_LONG_PT_BR.format(date);
    } catch {
      long = "data alvo";
    }
    try {
      short = DATE_SHORT_PT_BR.format(date);
    } catch {
      short = "";
    }
    return { long, short };
  }, [template, contagemSafeTarget]);

  useEffect(() => {
    if (template !== "reuniao" && template !== "contagem") return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const clear = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    };
    const arm = () => {
      clear();
      const current = Date.now();
      if (template === "contagem") {
        if (!Number.isFinite(contagemParsed)) return;
        const remaining = contagemParsed - current;
        if (remaining <= 0) return;
        const untilRollover = remaining % DAY_MS || DAY_MS;
        timer = setTimeout(
          () => {
            setNow(Date.now());
            arm();
          },
          Math.min(MAX_TIMEOUT_MS, untilRollover + 50),
        );
        return;
      }
      if (!Number.isFinite(reuniaoTarget)) return;
      const remaining = reuniaoTarget - current;
      if (remaining <= 0) return;
      if (remaining >= DAY_MS) {
        timer = setTimeout(
          () => {
            setNow(Date.now());
            arm();
          },
          Math.min(MAX_TIMEOUT_MS, remaining - DAY_MS + 50),
        );
        return;
      }
      const untilSec = remaining % 1000 || 1000;
      timer = setTimeout(() => {
        setNow(Date.now());
        arm();
      }, Math.min(1000, untilSec) + 10);
    };
    setNow(Date.now());
    arm();
    const onVisibility = () => {
      if (typeof document !== "undefined" && document.visibilityState === "visible") {
        setNow(Date.now());
        arm();
      }
    };
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibility);
    }
    return () => {
      clear();
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibility);
      }
    };
  }, [template, contagemParsed, reuniaoTarget]);

  useEffect(() => {
    if (askOpen) askInputRef.current?.focus();
  }, [askOpen]);

  useEffect(() => {
    if (addOpen) addInputRef.current?.focus();
  }, [addOpen]);

  const applyOps = (ops: WidgetUserOp[], message?: string) => {
    if (ops.length === 0) return;
    void widgetApi
      .op(ops as unknown as Record<string, unknown>[])
      .then(() => {
        if (message) setLocalMessage(message);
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
        const msg = result.message || "Ação concluída";
        setLocalMessage(msg);
        toast(msg);
      } else if (result.status === "pending_approval") {
        setLocalMessage(result.message);
        toast(result.message);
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
      setLocalMessage(null);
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
    const connector = snapshot.spec.connector;
    const message =
      snapshot.permission === "refused"
        ? "Permissão não concedida"
        : snapshot.permission === "revoked"
          ? "Permissão revogada"
          : "Permissão necessária";
    const cta = connector?.cta || "Permitir acesso";
    return (
      <div className="widget-body">
        <div className="wz-lock">
          <span className="wz-lock__ico">
            <Icon name="lock" />
          </span>
          <b className="wz-lock__name">{snapshot.title}</b>
          <span className="wz-lock__msg">
            {message}
            {connector?.app ? ` · ${connector.app}` : ""}
            {connector?.scope ? ` (${connector.scope === "read_write" ? "ler e alterar" : "ler"})` : ""}
          </span>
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
          void widgetApi.management("resolve").catch((error: unknown) => toast(msgOf(error)));
        }}
      >
        <Icon name="refresh" size={15} />
        Resolver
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
      <div className="wz-answer">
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

  const clearLocalMessage = () => setLocalMessage(null);

  let content: ReactNode;
  if (template === "placar") content = renderPlacar();
  else if (template === "reuniao") content = renderReuniao();
  else if (template === "agua") content = renderAgua();
  else if (template === "habitos") content = renderHabitos();
  else if (template === "pedidos") content = renderPedidos();
  else if (template === "mercado") content = renderMercado();
  else if (template === "contagem") content = renderContagem();
  else content = renderGeneric();

  return (
    <div className="widget-body">
      {banner}
      {errorBanner}
      {confirmBox}
      {localMessage ? (
        <button
          type="button"
          className="wt-note"
          style={{ border: 0, background: "transparent", textAlign: "left", padding: 0, cursor: "pointer" }}
          onClick={clearLocalMessage}
        >
          {localMessage} · toque para fechar
        </button>
      ) : null}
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
          <Head />
          <div className="wz-cols">
            <div className="wz-col">
              <span className="wz-lbl">Vitórias</span>
              {flip(wins, "Vitórias")}
            </div>
            <div className="wz-col">
              <span className="wz-lbl">Derrotas</span>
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
              + Vitória
            </button>
            <button
              type="button"
              className="wz-btn wz-btn--sm"
              aria-label="Somar uma derrota"
              onClick={() => inc("losses")}
            >
              + Derrota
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
        <Head />
        <div className="wz-pmain">
          <div className="wz-pcols">
            {(["wins", "losses"] as const).map((key) => (
              <div className="wz-pcol" key={key}>
                <span className="wz-lbl">{key === "wins" ? "Vitórias" : "Derrotas"}</span>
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
            <div className="wz-pct">
              <b>{total ? `${pct}%` : "—"}</b>
              <span>de vitórias</span>
            </div>
            <span className="wz-sub">
              {total} {total === 1 ? "jogo" : "jogos"} · {wins}V · {losses}D
            </span>
            <div className="wz-row wz-row--stack">
              <button type="button" className="wz-btn wz-btn--sm" aria-label="Zerar placar" onClick={reset}>
                Zerar
              </button>
              <button
                type="button"
                className="wz-btn wz-btn--sm"
                aria-label="Desfazer última alteração"
                disabled={undoStack.length === 0}
                onClick={undo}
              >
                Desfazer
              </button>
            </div>
          </div>
        </div>
        {size === "g" || size === "xl" ? (
          <div className="wz-hist">
            <div className="wz-hist__head">
              <span>Histórico · 20 partidas</span>
              <span>
                {total} {total === 1 ? "registro" : "registros"}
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
              <span>
                Sequência atual <b>{cur}</b>
              </span>
              <span>
                Melhor sequência <b>{best}</b>
              </span>
            </div>
          </div>
        ) : null}
        {size === "xl" ? (
          <div className="wz-matches">
            <span className="wz-lbl">Últimas partidas</span>
            <ul>
              {last.length === 0 ? (
                <li className="wz-sub">Sem partidas ainda. Toque em + para registrar a primeira.</li>
              ) : (
                last.map((r, i) => {
                  const won = r === "W";
                  const score = won ? `11–${6 + (i % 4)}` : `${7 + (i % 3)}–11`;
                  return (
                    <li className="wz-match" key={i}>
                      <span className={`wz-chip${won ? " wz-chip--good" : ""}`}>{won ? "Vitória" : "Derrota"}</span>
                      <b>{score}</b>
                      <span className="wz-sub">{opponents[i % 4]}</span>
                    </li>
                  );
                })
              )}
            </ul>
          </div>
        ) : null}
      </>
    );
  }

  function renderReuniao(): ReactNode {
    const title = str(data.eventTitle, snapshot.title);
    const when = str(data.when, "Próximo compromisso");
    let timeLabel = when;
    if (Number.isFinite(reuniaoTarget)) {
      const diff = Math.max(0, reuniaoTarget - now);
      if (diff > 0 && diff < DAY_MS) {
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
    if (size === "p") {
      return (
        <div className="wz-reuniao-p">
          <span className="wz-time">{timeLabel}</span>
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
        <div className="wz-rgrid">
          <div className="wz-rleft">
            <span className="wz-chip wz-chip--time">{timeLabel}</span>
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
            {notes.length > 0 ? (
              <ul className="wz-bullets">
                {notes.slice(0, 4).map((note, i) => (
                  <li key={i}>{note}</li>
                ))}
              </ul>
            ) : null}
            <p className="wz-loc">
              <Icon name="camera" size={15} />
              <span>{str(data.where, "Chamada on-line")}</span>
            </p>
          </div>
        </div>
        <div className="wz-reuniao-foot">{askBlock(askPlaceholder)}</div>
        {size === "xl" && Array.isArray(data.nextEvents)
          ? (data.nextEvents as unknown[])
              .filter(isRecord)
              .slice(0, 2)
              .map((event, i) => (
                <div className="wz-next" key={i}>
                  <span className="wz-lbl">Depois desta</span>
                  <div className="wz-next__row">
                    <b>{str(event.time)}</b>
                    <span>{str(event.title)}</span>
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
    if (size === "p") {
      return (
        <>
          <div className="wz-head">
            <span className="wz-name">{snapshot.title}</span>
          </div>
          <div className="wz-agua-top">
            <b className="wz-cups">
              {val}
              <span> / {goal}</span>
            </b>
            {reached ? <span className="wz-chip wz-chip--good">Meta</span> : null}
          </div>
          <div className="wz-bars wz-bars--p" role="img" aria-label={`${val} de ${goal} copos`}>
            {bars}
          </div>
          <div className="wz-agua-foot">
            <span className="wz-sub">Meta {goal}</span>
            <div className="wz-row">
              {minus}
              {plus}
            </div>
          </div>
        </>
      );
    }
    const hist7 = Array.isArray(data.hist7) ? (data.hist7 as unknown[]).map((v) => num(v)) : [5, 7, 8, 6, 8, 5, 4];
    const days = ["S", "T", "Q", "Q", "S", "S", "D"];
    const habits = Array.isArray(st.habits) ? (st.habits as Array<Record<string, unknown>>) : [];
    return (
      <>
        <Head />
        <div className="wz-agua-top">
          <b className="wz-cups">
            {val}
            <span> / {goal}</span>
          </b>
          <span className="wz-cups__lbl">copos hoje · meta {goal}</span>
          {reached ? <span className="wz-chip wz-chip--good">Meta batida</span> : null}
        </div>
        <div className="wz-bars" role="img" aria-label={`${val} de ${goal} copos`}>
          {bars}
        </div>
        <div className="wz-agua-foot">
          <span className="wz-sub">Toque em + a cada copo</span>
          <div className="wz-row">
            {minus}
            {plus}
          </div>
        </div>
        {size === "g" || size === "xl" ? (
          <div className="wz-week">
            <div className="wz-week__head">
              <span className="wz-lbl">Últimos 7 dias</span>
              <span className="wz-sub">
                exemplo · média {Math.round((hist7.reduce((a, b) => a + b, 0) / Math.max(1, hist7.length)) * 10) / 10}
              </span>
            </div>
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
          </div>
        ) : null}
        {size === "xl" && habits.length > 0 ? (
          <div className="wz-habits">
            <span className="wz-lbl">Hábitos de hoje</span>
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
          </div>
        ) : null}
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
    if (size === "p") {
      return (
        <>
          <div className="wz-head">
            <span className="wz-name">{snapshot.title}</span>
            {snapshot.spec.example ? <span className="wz-tag">exemplo</span> : null}
          </div>
          <div className="wz-agua-top">
            <b className="wz-cups">
              {done}
              <span> / {list.length}</span>
            </b>
            {done === list.length && list.length > 0 ? <span className="wz-chip wz-chip--good">Feito</span> : null}
          </div>
          <div className="wz-habits wz-habits--p">
            {list.map((h, i) => (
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
            ))}
          </div>
        </>
      );
    }
    return (
      <>
        <Head />
        <div className="wz-agua-top">
          <b className="wz-cups">
            {done}
            <span> / {list.length}</span>
          </b>
          <span className="wz-cups__lbl">hábitos feitos hoje</span>
          {done === list.length && list.length > 0 ? <span className="wz-chip wz-chip--good">Tudo feito</span> : null}
        </div>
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
        <div className="wz-habits">
          <span className="wz-lbl">Hábitos de hoje</span>
          {list.map((h, i) => (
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
          ))}
        </div>
        {resetAction ? (
          <button type="button" className="wz-btn wz-btn--sm" onClick={reset}>
            <Icon name="refresh" size={15} />
            {resetAction.label || "Limpar checks de hoje"}
          </button>
        ) : null}
        {size === "xl" ? (
          <p className="wz-foot">
            <Icon name="check" size={14} />
            <span>Check por dia · estado local · funciona offline</span>
          </p>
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
    const statusText = `${totalCount} ${totalCount === 1 ? "pedido" : "pedidos"} hoje · R$ ${totalValue.toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} em vendas · ${pending} para enviar`;
    const week = Array.isArray(data.week) ? (data.week as unknown[]).map((v) => num(v)) : [5, 7, 6, 8, 9, 7, 4];
    const days = ["T", "Q", "Q", "S", "S", "D", "S"];
    const maxWeek = Math.max(1, ...week);
    const askPlaceholder = snapshot.spec.actions?.ask?.placeholder || "Pergunte sobre os pedidos";
    const writeEntries = Object.entries(snapshot.spec.actions ?? {}).filter(
      ([, action]) => action.kind === "write" || action.kind === "server",
    );
    const rows = (limit: number) =>
      pItems.slice(0, limit).map((item, i) => (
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
      ));
    if (size === "p") {
      return (
        <>
          <div className="wz-head">
            <span className="wz-name">Pedidos hoje</span>
            <span className="wz-tag">exemplo</span>
          </div>
          <div className="wz-pbig">
            <b>{totalCount}</b>
            <span className="wz-sub">
              pedidos
              <br />
              {pending} para enviar
            </span>
          </div>
          <span className="wz-chip">
            R$ {totalValue.toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} em vendas
          </span>
        </>
      );
    }
    return (
      <>
        <div className="wz-head">
          <span className="wz-name">Pedidos hoje</span>
          <button
            type="button"
            className="wz-btn wz-btn--sm wz-btn--pill"
            onClick={() => setAskOpen((v) => !v)}
            aria-expanded={askOpen}
          >
            <Icon name="sparkle" size={15} />
            Perguntar
          </button>
        </div>
        <div className="wz-pbig">
          <b>{totalCount}</b>
          <span className="wz-sub">{statusText}</span>
        </div>
        <div className="wz-minibars" role="img" aria-label="Vendas da semana em barras de exemplo">
          {week.slice(0, 7).map((v, i) => (
            <span className="wz-mbcol" key={i}>
              <span
                className={`wz-mbbar${i === 5 ? " is-hi" : ""}`}
                style={{ height: `${Math.round(18 + (82 * v) / maxWeek)}%` }}
              />
              <span className="wz-mblbl">{days[i] ?? ""}</span>
            </span>
          ))}
        </div>
        <ul className={`wz-orders${size === "g" || size === "xl" ? " wz-scroll" : ""}`}>
          {rows(size === "m" ? 3 : 99)}
        </ul>
        <div className="wz-reuniao-foot">{askBlock(askPlaceholder)}</div>
        {writeEntries.map(([key, action]) =>
          size === "g" || size === "xl" || size === "m" ? (
            <button
              key={key}
              type="button"
              className="wz-btn wz-btn--sm wz-btn--cta"
              disabled={busyAction !== null || offline}
              onClick={() => void runAction(key, false)}
            >
              <Icon name="check" size={15} />
              {action.label || "Executar ação"}
            </button>
          ) : null,
        )}
        {offline && writeEntries.length > 0 ? <span className="wt-note">Esta ação precisa de internet</span> : null}
        {size === "xl" ? (
          <p className="wz-foot">
            <Icon name="table" size={14} />
            <span>{snapshot.spec.connector?.hosts?.[0] ?? "planilha.exemplo.com"} · atualiza a cada 1 h</span>
          </p>
        ) : null}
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
    if (size === "p") {
      return (
        <>
          <div className="wz-head">
            <div>
              <span className="wz-name">Mercado</span>
              <div className="wz-mtop">
                <b>{toGet}</b>
                <span className="wz-sub">{toGet === 1 ? "item para pegar" : "itens para pegar"}</span>
              </div>
            </div>
            {addButton}
          </div>
          {addForm}
          <div className="wz-orders">
            {items.slice(0, 2).map((it) => (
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
            ))}
          </div>
        </>
      );
    }
    const chips = (
      <div className="wz-aisles">
        {allAisles.map((aisle) => (
          <span className={`wz-aisle${counts[aisle] ? "" : " is-zero"}`} key={aisle}>
            <span>{aisle}</span>
            <b>{counts[aisle] || "–"}</b>
          </span>
        ))}
      </div>
    );
    if (size === "m") {
      return (
        <>
          <div className="wz-head">
            <span className="wz-titlewrap">
              <span className="wz-name">Mercado por corredor</span>
              <span className="wz-sub">
                {toGet} {toGet === 1 ? "item para pegar" : "itens para pegar"}
              </span>
            </span>
            {addButton}
          </div>
          {chips}
          {addForm}
          <div className="wz-scroll wz-orders">
            {items.map((it) => (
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
            ))}
          </div>
        </>
      );
    }
    return (
      <>
        <div className="wz-head">
          <span className="wz-titlewrap">
            <span className="wz-name">Mercado por corredor</span>
            <span className="wz-sub">
              {toGet} {toGet === 1 ? "item para pegar" : "itens para pegar"}
            </span>
          </span>
          {addButton}
        </div>
        {chips}
        {addForm}
        <div className="wz-scroll wz-groups">
          {allAisles.map((aisle) => {
            const group = items.filter((it) => str(it.aisle) === aisle);
            if (group.length === 0) return null;
            return (
              <div className="wz-group" key={aisle}>
                <span className="wz-lbl">{aisle}</span>
                {group.map((it) => (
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
                ))}
              </div>
            );
          })}
        </div>
        {size === "xl" ? (
          <p className="wz-foot">
            <Icon name="pencil" size={14} />
            <span>Toque em + para digitar um item. O texto fica na sua conta DougBot.</span>
          </p>
        ) : null}
      </>
    );
  }

  function renderContagem(): ReactNode {
    const days = Math.max(0, Math.ceil((contagemSafeTarget - now) / DAY_MS));
    const pct = Math.max(0, Math.min(100, Math.round(100 * (1 - days / 120))));
    const dateLabel = contagemDates.long;
    const marcos = Array.isArray(st.marcos) ? (st.marcos as Array<Record<string, unknown>>) : [];
    const toggle = (index: number) => {
      const next = marcos.map((m, i) => (i === index ? { ...m, done: m.done !== true } : { ...m }));
      applyOps([{ path: "marcos", op: "set", value: next }]);
    };
    if (size === "p") {
      return (
        <>
          <div className="wz-head">
            <span className="wz-name">Contagem regressiva</span>
          </div>
          <div className="wz-count">
            <b>{days}</b>
            <span>dias · {contagemDates.short}</span>
          </div>
        </>
      );
    }
    return (
      <>
        <Head />
        <div className="wz-count wz-count--m">
          <b>{days}</b>
          <span>
            dias
            <br />
            para {dateLabel}
          </span>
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
        {size === "g" || size === "xl" ? (
          <div className="wz-habits">
            <span className="wz-lbl">Marcos</span>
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
          </div>
        ) : null}
        {size === "xl" ? (
          <p className="wz-foot">
            <Icon name="clock" size={14} />
            <span>
              Faltam {Math.ceil(days / 7)} semanas. Contagem local: calculada sozinha, sem gastar atualização.
            </span>
          </p>
        ) : null}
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
        <div key={key} className={`w-text w-text--${block.style || "body"}`}>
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
        <div key={key} className="w-number">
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
        <div key={key} className="w-list">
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
    if (type === "badge") {
      return (
        <span className="wz-chip" key={key}>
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
