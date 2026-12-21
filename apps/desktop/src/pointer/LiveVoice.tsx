import { MAC_DESKTOP, requestedMacDestination } from "@dougbot/adapters/requested-site";
import { AgentCall, type AgentCallState } from "@dougbot/client/browser/voice/agent-call";
import { Button, DougFace, DougVoiceHalo, Icon, Spinner } from "@dougbot/ui";
import {
  type ButtonHTMLAttributes,
  memo,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { pointedText } from "../../electron/shared/pointed-text";
import { useHost } from "../app";
import type { ScreenHitTarget } from "../host/types";
import { prefersReducedMotion } from "../notch/spring-motion";
import { readPref } from "../preferences";
import { BrandFace } from "../ui/bits";
import type { Pin } from "./selection";
import { useDictation } from "./use-dictation";
import { replyThreshold, voiceActivity, voiceContour } from "./voice-contour";

type Target = { server: string; orgId: string; agentId: string };
type Current = { call: AgentCall; target: Target; unsubscribe(): void; timer: ReturnType<typeof setTimeout> };

export function canFocusApp(selectedApp: string | undefined): selectedApp is string {
  return (
    !!selectedApp &&
    selectedApp.length <= 64 &&
    !/\.(?:$|[. ])/u.test(selectedApp) &&
    !/^(?:Screen|Desktop|Window|DougBot|agentes\.chat)$/iu.test(selectedApp) &&
    /^[\p{L}\p{N}][\p{L}\p{M}\p{N}._+-]*(?: [\p{L}\p{N}][\p{L}\p{M}\p{N}._+-]*){0,3}$/u.test(selectedApp)
  );
}

export function useLiveVoice(
  pt: boolean,
  onError: (message: string | null) => void,
  onChannel: (id: string) => void,
  onPointChange: () => void,
  releasePins: (selection: Pin[]) => void,
) {
  const host = useHost();
  const current = useRef<Current | null>(null);
  const [state, setState] = useState<AgentCallState | null>(null);
  const [shared, setShared] = useState<Pin[]>([]);
  const [focusApp, setFocusApp] = useState<string>();
  const [updating, setUpdating] = useState(false);
  const automatic = useRef<string | undefined>(undefined);
  const armed = useRef(false);
  const machineId = useRef<string | undefined>(undefined);
  const followDesktop = useRef<(call: AgentCall, app: string) => void>(() => {});
  const [autoApp, setAutoApp] = useState<string>();
  const [ready, setReady] = useState<string>();
  const cancel = useCallback(() => {
    armed.current = false;
    setReady(undefined);
    if (automatic.current) void host.pointerCancelDecision().catch(() => {});
  }, [host]);
  const automate = useCallback(
    (app?: string) => {
      cancel();
      const call = current.current?.call;
      if (host.platform === "mac") call?.pointerBrowser(app, machineId.current);
      const local = call?.localMicrophone;
      local?.stop();
      if (app && (host.platform !== "mac" || app === MAC_DESKTOP) && call?.getState().micOn)
        local?.start(
          app,
          host.pointerLocalInput,
          () => {
            if (current.current?.call !== call) return;
            if (call?.localOnly) {
              onError(
                pt
                  ? "A voz local parou. Reative o microfone ou digite o comando."
                  : "Local voice stopped. Turn the microphone back on or type your command.",
              );
              if (call.getState().micOn) call.toggleMic();
              return;
            }
            if (host.platform === "mac") return;
            cancel();
            automatic.current = undefined;
            setAutoApp(undefined);
          },
          app === MAC_DESKTOP,
        );
      automatic.current = app;
      setAutoApp(app);
    },
    [cancel, host, onError, pt],
  );
  const dispose = useCallback(() => {
    const active = current.current;
    current.current = null;
    if (!active) return;
    cancel();
    automatic.current = undefined;
    active.unsubscribe();
    clearTimeout(active.timer);
    void active.call.stop().catch(() => {});
  }, [cancel]);
  useEffect(() => dispose, [dispose]);

  const stop = () => {
    dispose();
    setAutoApp(undefined);
    setShared([]);
    setFocusApp(undefined);
    setUpdating(false);
    setState(null);
  };

  const start = (target: Target, control?: { deviceOnly: boolean; unhandled: (text: string) => void }) => {
    if (current.current) return;
    onError(null);
    const { server, orgId, agentId } = target;
    const language = pt ? "pt-BR" : "en";
    machineId.current = undefined;
    const call = new AgentCall({
      orgId,
      agentId,
      language,
      relayOrigin: server,
      prioritizeMic: true,
      controlOnly: !!control,
      device: control?.deviceOnly
        ? {
            start: async () => {
              if (!host.pointerLocalStart) throw new Error("No local microphone");
              return host.pointerLocalStart({
                ...target,
                language: readPref<string>("pointer.commandLanguage", "pt-BR") === "en" ? "en" : "pt-BR",
              });
            },
            unhandled: control.unhandled,
            handled: () => onError(null),
          }
        : undefined,
      onConnectionLost: () =>
        onError(pt ? "A conexão caiu. Inicie a voz novamente." : "Connection lost. Start voice again."),
      onSpokenCancel: () => {
        if (current.current?.call === call) cancel();
      },
      onSpokenSite: (text, app) => {
        if (
          host.platform !== "mac" ||
          current.current?.call !== call ||
          !armed.current ||
          automatic.current !== app ||
          !call.sessionId
        )
          return;
        armed.current = false;
        void host
          .pointerOpenSite(text, { sessionId: call.sessionId, app })
          .then((opened) => {
            if (opened) followDesktop.current(call, app);
          })
          .catch(() => {
            if (current.current?.call === call)
              onError(pt ? "Não consegui abrir no Mac." : "Couldn’t open on this Mac.");
          });
      },
      onSpokenAction: (action) => {
        if (current.current?.call !== call || !automatic.current || call.localMicrophone?.routing) return;
        if (!action) {
          cancel();
          armed.current = call.getState().micOn;
        } else if (armed.current && automatic.current === action.app) {
          armed.current = false;
          setReady(action.approvalId);
        }
      },
      onPointChange: () => {
        if (current.current?.call === call) onPointChange();
      },
      workletUrl: window.location.protocol === "dougbot-desktop:" ? "/voice-capture.js" : undefined,
      api: {
        liveVoice: {
          startVoice: async (_orgId, input) => {
            const result = await host.pointerLiveStart({ ...target, language, sdp: input.sdp });
            if (current.current?.call === call && result.session.transport !== "offer") {
              machineId.current = result.machineId;
              onChannel(result.channelId);
            }
            return result.session;
          },
          endSession: (_orgId, sessionId) => host.pointerLiveEnd({ server, orgId, sessionId }),
        },
      },
    });
    const fail = (error?: unknown) => {
      if (current.current?.call !== call) return;
      stop();
      const denied = error instanceof Error && ["NotAllowedError", "NotFoundError"].includes(error.name);
      onError(
        denied
          ? pt
            ? "Confira o microfone e a permissão de áudio."
            : "Check your microphone and audio permission."
          : pt
            ? "Não consegui ligar. Confira a conexão e a voz do workspace."
            : "Couldn’t call. Check the connection and workspace voice settings.",
      );
    };
    const timer = setTimeout(fail, 24_000);
    let activeMic = true;
    const unsubscribe = call.subscribe(() => {
      if (current.current?.call !== call) return;
      const next = call.getState();
      if (next.phase === "failed") return fail(next.error);
      if (next.phase === "ended") return stop();
      if (!next.micOn && armed.current) cancel();
      if (next.micOn && automatic.current === MAC_DESKTOP && !call.localMicrophone?.routing && activeMic === false) {
        queueMicrotask(() => {
          if (current.current?.call === call && automatic.current === MAC_DESKTOP && call.getState().micOn)
            automate(MAC_DESKTOP);
        });
      }
      activeMic = next.micOn;
      if (next.phase === "live") clearTimeout(timer);
      setState(next);
    });
    current.current = { call, target, timer, unsubscribe };
    setState(call.getState());
    void call.start().catch(fail);
    return call;
  };

  const share = async (pins: Pin[], app?: string, auto = false) => {
    const active = current.current;
    const sessionId = active?.call.sessionId;
    if (!active || !sessionId || updating || state?.phase !== "live") return;
    const { server, orgId } = active.target;
    automate();
    setUpdating(true);
    onError(null);
    try {
      await host.pointerLiveScreen(
        {
          server,
          orgId,
          sessionId,
          ...(app ? { focusApp: app } : {}),
          ...(auto && !app && host.platform === "mac" ? { macControl: true } : {}),
        },
        app ? [] : pins.map(({ hit }) => hit),
      );
      if (active === current.current) {
        active.call.dismissCommandHint();
        setFocusApp(app);
        if (auto && (app || host.platform === "mac")) automate(app ?? MAC_DESKTOP);
        setShared(app ? [] : pins);
        if (app) releasePins(pins);
        else if (shared.length) releasePins(shared.filter((pin) => !pins.includes(pin)));
      }
    } catch {
      if (active !== current.current) return;
      stop();
      onError(
        auto && host.platform === "mac"
          ? pt
            ? "Controle do Mac indisponível. Nenhum comando foi enviado."
            : "Mac control unavailable. No command was sent."
          : pt
            ? "Não consegui compartilhar a seleção. Tente enviar o recorte."
            : "Couldn’t share the selection. Try sending a crop.",
      );
    } finally {
      if (active === current.current) setUpdating(false);
    }
  };
  useLayoutEffect(() => {
    followDesktop.current = (call, app) => {
      if (
        host.platform === "mac" &&
        app !== MAC_DESKTOP &&
        current.current?.call === call &&
        automatic.current === app
      ) {
        void share([], undefined, true);
      }
    };
  });
  return {
    followDesktop,
    state,
    call: current.current?.call,
    target: current.current?.target,
    start,
    stop,
    share,
    shared,
    updating,
    focusApp,
    autoApp,
    automate,
    cancel,
    ready,
    consume: () => setReady(undefined),
  };
}

const stillContour = voiceContour().initial;

const Wave = memo(function Wave({ path }: { path: RefObject<SVGPathElement | null> }) {
  return (
    <svg className="pt-wave" viewBox="-54 -54 108 108" aria-hidden="true" focusable="false">
      <defs>
        <linearGradient id="pt-spectrum" x1="0" x2="0.76" y1="0" y2="1">
          <stop stopColor="#efffa8" />
          <stop offset=".44" stopColor="var(--pt-lime)" />
          <stop offset="1" stopColor="var(--pt-mint)" />
        </linearGradient>
      </defs>
      <path ref={path} d={stillContour} />
    </svg>
  );
});

export function VoiceFace({
  call,
  stream,
  muted,
  speaking,
  thinking,
  onSpeaking,
  history = false,
  commandWave,
}: {
  call?: AgentCall;
  stream?: MediaStream;
  muted?: boolean;
  speaking?: boolean;
  thinking?: boolean;
  onSpeaking?: (active: boolean) => void;
  history?: boolean;
  commandWave?: RefObject<HTMLCanvasElement | null>;
}) {
  const [level, setLevel] = useState(0);
  const path = useRef<SVGPathElement>(null);
  const waveform = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const reduced = prefersReducedMotion();
    if (reduced && !call) return;
    let context: AudioContext | undefined;
    let analyser: AnalyserNode | undefined;
    const samples = new Float32Array(512);
    const canvas = reduced ? null : history ? waveform.current : commandWave?.current;
    const paint = canvas?.getContext("2d");
    const ring = !reduced && call ? voiceContour() : undefined;
    path.current?.setAttribute("d", stillContour);
    const peaks = new Float32Array(72);
    if (stream && typeof AudioContext !== "undefined") {
      context = new AudioContext();
      analyser = context.createAnalyser();
      analyser.fftSize = samples.length;
      context.createMediaStreamSource(stream).connect(analyser);
      void context.resume().catch(() => {});
    }
    if (!call && !analyser) return;
    let frame = 0;
    let last = 0;
    let power = 0;
    const activity = voiceActivity();
    let wasSpeaking: boolean | undefined;
    const sample = (now: number) => {
      if (now - last >= (reduced ? 100 : 32)) {
        last = now;
        const output = call?.loudness() ?? 0;
        const input = call && output <= replyThreshold ? call.microphoneLevel() : 0;
        const sound = activity(now, output, input, !!call && !call.getState().micOn);
        if (sound.speaking !== wasSpeaking) {
          wasSpeaking = sound.speaking;
          onSpeaking?.(sound.speaking);
        }
        let next = sound.level;
        if (analyser) {
          analyser.getFloatTimeDomainData(samples);
          let sum = 0;
          for (const value of samples) sum += value * value;
          next = Math.min(1, Math.max(0, Math.sqrt(sum / samples.length) - 0.005) * 9);
          if (canvas && paint) {
            peaks.copyWithin(0, 1);
            peaks[peaks.length - 1] = Math.sqrt(next);
            const count = Math.min(peaks.length, Math.max(1, Math.floor(canvas.clientWidth / 5)));
            paint.clearRect(0, 0, canvas.width, canvas.height);
            paint.fillStyle = getComputedStyle(canvas).color;
            const step = canvas.width / count;
            for (let index = 0; index < count; index++) {
              const height = 5 + (peaks[peaks.length - count + index] ?? 0) * 53;
              paint.globalAlpha = 0.26 + (0.74 * index) / count;
              paint.beginPath();
              paint.roundRect(index * step, (canvas.height - height) / 2, step * 0.54, height, 5);
              paint.fill();
            }
          }
        }
        const clear = sound.clear && !analyser;
        const outline = clear ? ring?.clear() : ring?.push(next);
        if (outline) path.current?.setAttribute("d", outline);
        power = clear ? 0 : Math.max(next, power * 0.82);
        if (!reduced) setLevel(Math.round(power * 64) / 64);
      }
      frame = requestAnimationFrame(sample);
    };
    frame = requestAnimationFrame(sample);
    return () => {
      cancelAnimationFrame(frame);
      void context?.close().catch(() => {});
    };
  }, [call, stream, onSpeaking, history, commandWave]);
  return (
    <>
      <DougVoiceHalo active={!!call || !!stream} level={level}>
        {call && <Wave path={path} />}
        {call ? (
          <DougFace
            size={52}
            art="logo"
            face={speaking ? "happy" : muted ? "sleeping" : thinking ? "thinking" : "idle"}
          />
        ) : (
          <BrandFace size={history ? "md" : "sm"} />
        )}
      </DougVoiceHalo>
      {history && <canvas ref={waveform} className="pt-dictation-wave" width={720} height={64} />}
    </>
  );
}

function voiceText(hit: ScreenHitTarget) {
  const { selection, text, label } = pointedText(hit);
  return {
    detail: selection?.trim() || text?.trim() || (hit.role === "region" ? undefined : label?.trim()),
    label: label?.trim(),
  };
}

const commandStarts = (pt: boolean) =>
  [
    { icon: "fullscreen", label: pt ? "Apontar" : "Point", prefix: pt ? "Aponte para " : "Point to " },
    { icon: "pointerTool", label: pt ? "Clicar" : "Click", prefix: pt ? "Clique em " : "Click " },
  ] as const;

function QuickCommand({
  onOpen,
  initialText,
  onPrepared,
  pointer,
  call,
  target,
  app,
  pt,
  close,
  hangUp,
  onStream,
  commandWave,
}: {
  onOpen(): void;
  initialText?: string;
  pointer?: { id: number; started: number };
  onPrepared(notice: ControlNotice): void;
  call: AgentCall;
  target: Target;
  app: string;
  pt: boolean;
  close(): void;
  hangUp(): void;
  commandWave: RefObject<HTMLCanvasElement | null>;
  onStream(stream?: MediaStream): void;
}) {
  const host = useHost();
  const [text, setText] = useState(initialText ?? "");
  const starts = app === MAC_DESKTOP ? [] : commandStarts(pt);
  const empty = !text.trim();
  const incomplete = empty || starts.some(({ prefix }) => prefix.trim() === text.trim());
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const field = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const input = field.current;
    if (!input || !initialText || initialText !== input.value) return;
    const prefix = commandStarts(pt).find(({ prefix }) => initialText.startsWith(prefix))?.prefix;
    if (!prefix) return;
    const name = initialText.slice(prefix.length).replace(/\.$/u, "");
    if (/^[\p{L}\p{N}_-]+$/u.test(name)) {
      input.focus();
      input.setSelectionRange(prefix.length, prefix.length + name.length);
    }
  }, [pt, initialText]);
  const pending = useRef(false);
  const request = useRef<{ text: string; id: string } | null>(null);
  const dictation = useDictation(target, setText, setError);
  const [pressing, setPressing] = useState(pointer !== undefined);
  const startHold = useEffectEvent((stream?: MediaStream) => {
    if (dictation.state === "idle") void dictation.toggle(stream);
    else for (const track of stream?.getTracks() ?? []) track.stop();
  });
  const endHold = useEffectEvent((cancelled: boolean, held: boolean) => {
    setPressing(false);
    if (cancelled) {
      dictation.cancel();
      close();
    } else if (held && dictation.state === "recording") void dictation.toggle();
    else dictation.cancel();
  });
  useLayoutEffect(() => {
    const restore = call.getState().micOn;
    const stream = pointer !== undefined && !host.fake ? call.cloneLiveInput() : undefined;
    if (restore) call.toggleMic();
    const resume = () => {
      if (restore && call.getState().phase === "live" && !call.getState().micOn) call.toggleMic();
    };
    if (pointer === undefined) return resume;
    const timer = stream ? undefined : setTimeout(startHold, 280);
    if (stream) startHold(stream);
    const listeners = new AbortController();
    const finish = (event: Event) => {
      if ("pointerId" in event && event.pointerId !== pointer.id) return;
      listeners.abort();
      clearTimeout(timer);
      endHold(event.type !== "pointerup", event.timeStamp - pointer.started >= 280);
    };
    for (const type of ["pointerup", "pointercancel", "lostpointercapture", "blur"])
      window.addEventListener(type, finish, { signal: listeners.signal });
    return () => {
      clearTimeout(timer);
      listeners.abort();
      resume();
    };
  }, [pointer, call, host.fake]);
  const busy = dictation.state !== "idle";
  const recording = dictation.state === "recording";
  const label = recording ? (pt ? "Concluir ditado" : "Finish dictation") : pt ? "Ditar comando" : "Dictate command";
  const dismiss = pt ? "Cancelar comando" : "Cancel command";
  useEffect(() => {
    onStream(dictation.stream);
    return () => onStream(undefined);
  }, [dictation.stream, onStream]);
  useEffect(() => {
    if (!pressing && !busy && !sending) field.current?.focus();
  }, [pressing, busy, sending]);
  useLayoutEffect(() => {
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (!pending.current) close();
    };
    const blur = () => {
      if (busy) dictation.cancel();
    };
    window.addEventListener("keydown", handleEscape, true);
    window.addEventListener("blur", blur);
    return () => {
      window.removeEventListener("keydown", handleEscape, true);
      window.removeEventListener("blur", blur);
    };
  }, [busy, close, dictation.cancel]);
  const prepare = async () => {
    const sessionId = call.sessionId;
    const command = text.trim();
    if (!sessionId || incomplete || busy || pending.current || command.length > 200) return;
    pending.current = true;
    setSending(true);
    setError(null);
    if (request.current?.text !== command) request.current = { text: command, id: crypto.randomUUID() };
    try {
      if (host.platform === "mac" && requestedMacDestination(command)) {
        if (await host.pointerOpenSite(command, { sessionId, app })) {
          close();
          onOpen();
        }
        return;
      }
      if (
        app === MAC_DESKTOP &&
        /^(?:clique|clica|click)(?: (?:no|o|the|on the))? (?:botão|button)[.!]?$/iu.test(command)
      ) {
        setError(pt ? "Qual botão? Escreva o nome dele." : "Which button? Type its name.");
        return;
      }
      const ok = await host.pointerLiveCommand({
        server: target.server,
        orgId: target.orgId,
        sessionId,
        focusApp: app,
        requestId: request.current.id,
        text: command,
      });
      if (ok) {
        if (app !== MAC_DESKTOP)
          onPrepared({
            session: sessionId,
            token: request.current.id,
            status: "finding",
            draft: { app, text: command },
          });
        close();
      } else setError(pt ? "Nenhuma ação solicitada. Revise o comando." : "No action requested. Review your command.");
    } catch {
      setError(
        pt ? "Sem confirmação. Confira a chamada e tente de novo." : "No confirmation. Check the call and retry.",
      );
    } finally {
      pending.current = false;
      setSending(false);
    }
  };
  return (
    <form
      className="pt-live__tools pt-command"
      onSubmit={(event) => {
        event.preventDefault();
        void prepare();
      }}
      {...dictation.capture}
    >
      <header>
        <div>
          <bdi>{app === MAC_DESKTOP ? "Mac" : app}</bdi>
          <span role="status" data-recording={recording || undefined}>
            {recording ? (
              <>
                <Icon name="mic" size={14} />
                {pressing || dictation.held
                  ? pt
                    ? "Solte para revisar"
                    : "Release to review"
                  : pt
                    ? "Gravando comando"
                    : "Recording command"}
              </>
            ) : (
              <>
                <Icon name="micOff" size={14} />
                {pt ? "Chamada em mudo" : "Call microphone muted"}
              </>
            )}
          </span>
        </div>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          icon="hangUp"
          aria-label={pt ? "Encerrar chamada" : "End call"}
          onClick={hangUp}
        />
      </header>
      <Button
        type="button"
        size="sm"
        variant="ghost"
        icon={recording ? "stop" : "mic"}
        data-no-tip=""
        aria-label={label}
        aria-description={pt ? "Segure para ditar ou clique para gravar" : "Hold to dictate or click to record"}
        aria-pressed={recording}
        disabled={pressing || sending || (busy && !recording)}
        onPointerDown={dictation.pressMic}
        onClick={() => void dictation.toggle()}
      />
      {recording ? (
        <div className="pt-command__audio">
          <canvas className="pt-dictation-wave" ref={commandWave} width={720} height={64} />
          <span>{dictation.time}</span>
        </div>
      ) : busy ? (
        <div role="status" className="pt-command__audio">
          <Spinner size={14} />
          {dictation.state === "starting"
            ? pt
              ? "Abrindo microfone…"
              : "Opening microphone…"
            : pt
              ? "Transcrevendo…"
              : "Transcribing…"}
        </div>
      ) : (
        <>
          <textarea
            rows={1}
            onKeyDown={(event) => {
              if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
              event.preventDefault();
              if (!event.repeat) void prepare();
            }}
            ref={field}
            aria-label={pt ? "Comando" : "Command"}
            readOnly={pressing || busy || sending}
            maxLength={200}
            value={text}
            onChange={(event) => {
              setText(event.target.value);
              setError(null);
            }}
            placeholder={
              app === MAC_DESKTOP
                ? pt
                  ? "Abra o YouTube"
                  : "Open YouTube"
                : pt
                  ? "Aponte para Aplicar"
                  : "Point to Apply"
            }
          />
          <Button
            type="submit"
            size="sm"
            variant="ghost"
            icon="send"
            disabled={busy || sending || incomplete || text.length > 200}
            loading={sending}
            title={pt ? "Preparar" : "Prepare"}
            aria-label={pt ? "Preparar" : "Prepare"}
          />
        </>
      )}
      <Button
        type="button"
        size="sm"
        variant="ghost"
        icon="close"
        disabled={sending}
        onClick={close}
        title={dismiss}
        aria-label={dismiss}
      />
      {starts.length > 0 && incomplete && !pressing && !busy && !sending && (
        <fieldset className="pt-command__starts" aria-label={pt ? "Começar comando" : "Start a command"}>
          {starts.map(({ label, icon, prefix }) => (
            <Button
              key={prefix}
              variant="ghost"
              size="sm"
              type="button"
              icon={icon}
              aria-label={pt ? `Escrever “${prefix.trim()}”` : `Insert “${prefix.trim()}”`}
              onClick={() => {
                setText(prefix);
                setError(null);
                field.current?.focus();
              }}
            >
              {label}
            </Button>
          ))}
        </fieldset>
      )}
      {(error || text.length > 200) && (
        <span role="alert">{error ?? (pt ? "Reduza para 200 caracteres." : "Shorten to 200 characters.")}</span>
      )}
    </form>
  );
}

export interface ControlNotice {
  draft?: { app: string; text: string };
  session: string;
  token: string;
  click?: boolean;
  target?: string;
  status: "finding" | "unavailable" | "waiting" | "sent" | "refused" | "unconfirmed";
}

function ActionNotice({ notice, pt, edit }: { notice: ControlNotice; pt: boolean; edit?: () => void }) {
  const { status, click, target } = notice;
  const labels = {
    finding: pt ? "Localizando o controle…" : "Finding the control…",
    unavailable: pt ? "Confira o app e o nome do controle." : "Check the app and the control name.",
    waiting: pt ? "Aguardando o computador" : "Waiting for computer",
    sent: click ? (pt ? "Clique enviado" : "Click sent") : pt ? "Apontei sem clicar" : "Pointed without clicking",
    refused: pt ? "Pedido recusado" : "Request declined",
    unconfirmed: pt
      ? "Sem confirmação. Confira o app antes de repetir."
      : "No confirmation. Check the app before retrying.",
  };
  return (
    <div className="pt-action-notice" role="status" aria-atomic="true" data-status={status}>
      {status === "waiting" || status === "finding" ? (
        <Spinner size={15} />
      ) : (
        <Icon name={status === "sent" ? "check" : status === "refused" ? "close" : "info"} size={16} />
      )}
      <span>{edit ? (pt ? "Confira o nome" : "Check the name") : labels[status]}</span>
      {edit && (
        <Button variant="ghost" type="button" icon="edit" size="sm" onClick={edit}>
          {pt ? "Editar" : "Edit"}
        </Button>
      )}
      {target && status !== "unconfirmed" && status !== "waiting" && <bdi title={target}>{target}</bdi>}
    </div>
  );
}

function VoiceSelection({
  pins,
  remove,
  pt,
  updating,
}: {
  pins: Pin[];
  remove(pin: Pin): void;
  pt: boolean;
  updating: boolean;
}) {
  const [preview, setPreview] = useState<Pin>();
  return (
    <div className="pt-context__list">
      {pins.map((pin, index) => {
        const { hit } = pin;
        const app = hit.controlApp || hit.app;
        const { detail, label } = voiceText(hit);
        const expanded = preview === pin;
        const action = expanded ? (pt ? "Ocultar texto" : "Hide text") : pt ? "Conferir texto" : "Preview text";
        return (
          <div key={pin.id} className="pt-context__item">
            <button
              type="button"
              className="pt-context__preview"
              aria-label={`${action} ${index + 1} · ${app}`}
              disabled={!detail}
              aria-expanded={expanded}
              onClick={() => setPreview(expanded ? undefined : pin)}
            >
              {pins.length > 1 ? <span className="pt-number">{index + 1}</span> : <Icon name="pointer" size={16} />}
              <bdi>{app}</bdi>
              {expanded ? (
                <>
                  <Icon name="chevronRight" size={14} />
                  <bdi>{pt ? "Prévia do texto" : "Text preview"}</bdi>
                </>
              ) : (
                detail &&
                detail !== app && (
                  <>
                    <Icon name="chevronRight" size={14} />
                    <bdi>{detail}</bdi>
                  </>
                )
              )}
              {!!detail && <Icon name="chevronDown" size={14} />}
            </button>
            <Button
              size="sm"
              variant="ghost"
              icon="close"
              disabled={updating}
              aria-label={`${pt ? "Remover" : "Remove"} ${index + 1} · ${app}`}
              onClick={() => remove(pin)}
            />
            {expanded && (
              <div className="pt-context__text" dir="auto">
                {label && label !== detail && <strong>{label}</strong>}
                {detail}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

export function CallBar({
  approval,
  notice,
  onPrepared,
  voice,
  name,
  grip,
  remove,
  pt,
  pins,
  onPoint,
}: {
  voice: ReturnType<typeof useLiveVoice>;
  name: string;
  grip: ButtonHTMLAttributes<HTMLButtonElement>;
  approval?: { title: string; body: ReactNode };
  notice?: ControlNotice;
  onPrepared(notice: ControlNotice | undefined): void;
  remove(pin: Pin): void;
  pt: boolean;
  pins: Pin[];
  onPoint(): void;
}) {
  const { call, state, shared, updating, focusApp } = voice;
  const [reviewing, setReviewing] = useState(false);
  useEffect(() => {
    if (!shared.length || approval) setReviewing(false);
  }, [shared.length, approval]);
  const [playing, setSpeaking] = useState(false);
  const [draft, setDraft] = useState<{ app: string; text?: string; pointer?: { id: number; started: number } }>();
  const commandWave = useRef<HTMLCanvasElement>(null);
  const [stream, setStream] = useState<MediaStream>();
  const automatic = useHost().platform === "mac" && !!voice.autoApp;
  const desktop = voice.autoApp === MAC_DESKTOP;
  const commandApp = voice.autoApp ?? focusApp;
  const quick = !!commandApp && !updating && !pins.length && state?.phase === "live" && voice.target;
  const editing = quick && draft?.app === commandApp;
  useEffect(() => {
    if (state?.ambiguousCommand && (editing || approval)) call?.dismissCommandHint();
  }, [editing, approval, call, state?.ambiguousCommand]);
  const revision =
    quick && notice?.status === "unavailable" && notice.draft?.app === commandApp ? notice.draft : undefined;
  useEffect(() => {
    if (!editing) setDraft(undefined);
  }, [editing]);
  const speaking = playing && !state?.yielding;
  if (!state || !call) return null;
  const listening = state.phase === "live";
  const current = pins.length > 0 && pins.length === shared.length && pins.every((pin, index) => pin === shared[index]);
  const canShare = pins.length > 0 && pins.every((pin) => voiceText(pin.hit).detail);
  const selectedApp = pins.length === 1 ? (pins[0]?.hit.controlApp ?? pins[0]?.hit.app)?.trim() : "";
  const canFocus = canFocusApp(selectedApp);
  const clearText = focusApp ? (pt ? "Desafixar app" : "Unpin app") : pt ? "Retirar texto" : "Clear text";
  const reviewLabel = reviewing
    ? pt
      ? "Voltar à chamada"
      : "Back to call"
    : pt
      ? "Conferir texto em uso"
      : "Review shared text";
  const waiting = listening && !speaking && state.micOn && state.voiceWait;
  const stopLabel = pt ? "Parar automático" : "Stop automatic control";
  const endLabel = pt ? "Encerrar chamada" : "End call";
  const moveLabel = pt ? "Arraste ou use as setas para mover" : "Drag or use arrow keys to move";
  const suggested = state.ambiguousCommand?.button;
  const label =
    call.localOnly && state.micOn
      ? pt
        ? "Ouvindo neste Mac"
        : "Listening on this Mac"
      : automatic && waiting === "slow"
        ? pt
          ? "Aguardando…"
          : "Waiting…"
        : !listening
          ? pt
            ? "Conectando…"
            : "Connecting…"
          : speaking
            ? pt
              ? "Falando"
              : "Speaking"
            : waiting
              ? pt
                ? "Pensando"
                : "Thinking"
              : state.micOn
                ? pt
                  ? "Ouvindo"
                  : "Listening"
                : pt
                  ? "Mudo"
                  : "Mic off";
  return (
    <div
      className="pt-live"
      data-automatic={automatic || undefined}
      data-muted={(!stream && !speaking && !state.micOn) || undefined}
      data-speaking={speaking || undefined}
      data-wait={waiting || undefined}
    >
      <div className="pt-console" data-editing={editing || undefined}>
        <button
          type="button"
          className="pt-live__face"
          {...grip}
          title={grip.title ? [grip.title, moveLabel].join(" · ") : moveLabel}
          aria-description={moveLabel}
          aria-label={pt ? `Mover ${name}` : `Move ${name}`}
        >
          <VoiceFace
            call={call}
            commandWave={commandWave}
            stream={stream}
            muted={!state.micOn && !stream}
            speaking={speaking}
            thinking={!!waiting}
            onSpeaking={setSpeaking}
          />
        </button>
        {!editing && (
          <div className="pt-dock">
            <div
              className="pt-live__status"
              data-measure={`${name !== "Doug" ? `${name} · ` : ""}${pt ? "Pensando" : "Listening"}`}
            >
              {approval && <strong>{approval.title}</strong>}
              {automatic && !approval && (
                <div className="pt-live__lines" data-speaker={state.caption?.who} dir="auto">
                  <span>{state.caption?.text || focusApp || "Mac"}</span>
                </div>
              )}
              <div className="pt-live__words" role="status">
                {!listening && <Spinner size={12} />}
                <span>
                  {!automatic && name !== "Doug" ? `${name} · ` : ""}
                  {label}
                  {automatic && state.caption?.text && (
                    <bdi> · {state.caption.who === "agent" ? name : focusApp || "Mac"}</bdi>
                  )}
                </span>
              </div>
              {focusApp && !automatic && !approval && (
                <button
                  type="button"
                  className="pt-live__focus"
                  aria-label={clearText}
                  title={pt ? `${focusApp} · Clique para desafixar` : `${focusApp} · Click to unpin`}
                  disabled={updating}
                  onClick={() => void voice.share([])}
                >
                  <Icon name="pin" size={14} />
                  <bdi>{focusApp}</bdi>
                  <Icon name="close" size={14} />
                </button>
              )}
              {!!shared.length && !focusApp && !approval && (
                <div className="pt-live__shared">
                  <button
                    type="button"
                    className="pt-live__focus"
                    data-shared=""
                    title={reviewLabel}
                    aria-label={reviewLabel}
                    aria-expanded={reviewing}
                    disabled={updating}
                    onClick={() => setReviewing(!reviewing)}
                  >
                    {updating && <Spinner size={12} />}
                    <bdi>
                      {shared.length > 1
                        ? pt
                          ? `${shared.length} trechos`
                          : `${shared.length} excerpts`
                        : pt
                          ? "Texto em uso"
                          : "Text shared"}
                    </bdi>
                    {!updating && <Icon name="chevronDown" size={14} />}
                  </button>
                  <button
                    className="pt-live__clear"
                    type="button"
                    aria-label={clearText}
                    title={clearText}
                    disabled={updating}
                    onClick={() => void voice.share([])}
                  >
                    <Icon name="close" size={14} />
                  </button>
                </div>
              )}
            </div>
            {quick && commandApp && !approval && (
              <Button
                size="sm"
                variant="ghost"
                icon={automatic ? "edit" : "bolt"}
                disabled={notice?.status === "finding" || notice?.status === "waiting"}
                title={pt ? "Clique para escrever ou segure para ditar" : "Click to type or hold to dictate"}
                aria-label={pt ? "Comando rápido" : "Quick command"}
                aria-description={pt ? "Segure para ditar" : "Hold to dictate"}
                onPointerDown={(event) => {
                  if (event.button !== 0 || !event.isPrimary) return;
                  const panel = event.currentTarget.closest(".pt-console");
                  if (!panel?.setPointerCapture) return;
                  panel.setPointerCapture(event.pointerId);
                  if (automatic) voice.cancel();
                  setDraft({ app: commandApp, pointer: { id: event.pointerId, started: event.timeStamp } });
                }}
                onClick={() => {
                  if (automatic) voice.cancel();
                  setDraft({ app: commandApp });
                }}
              />
            )}
            {!approval && !automatic && (
              <Button
                title={pt ? "Apontar na tela" : "Point at screen"}
                variant="ghost"
                size="sm"
                icon="pointerTool"
                aria-label={pt ? "Apontar" : "Point"}
                disabled={updating}
                onClick={() => {
                  setReviewing(false);
                  onPoint();
                }}
              />
            )}
            <Button
              size="sm"
              variant="ghost"
              icon={state.micOn ? "mic" : "micOff"}
              aria-pressed={!state.micOn}
              aria-label={
                state.micOn
                  ? pt
                    ? "Desligar microfone"
                    : "Mute microphone"
                  : pt
                    ? "Ligar microfone"
                    : "Unmute microphone"
              }
              onClick={() => {
                if (automatic) voice.cancel();
                else voice.automate();
                call.toggleMic();
              }}
            />
            {automatic && (
              <div className="pt-automatic">
                <Button
                  size="sm"
                  variant={desktop ? "danger" : "ghost"}
                  icon={desktop ? "stop" : "pause"}
                  title={desktop ? endLabel : stopLabel}
                  aria-label={desktop ? endLabel : stopLabel}
                  aria-pressed={desktop ? undefined : true}
                  onClick={() => (desktop ? voice.stop() : voice.automate())}
                >
                  <span className="ac-visually-hidden">{stopLabel}</span>
                </Button>
              </div>
            )}
            {!desktop && <Button size="sm" variant="danger" icon="hangUp" aria-label={endLabel} onClick={voice.stop} />}
          </div>
        )}
        {editing && commandApp && quick && (
          <QuickCommand
            onOpen={() => voice.followDesktop.current(call, commandApp)}
            onPrepared={onPrepared}
            initialText={draft?.text}
            pointer={draft?.pointer}
            hangUp={voice.stop}
            key={call.sessionId}
            call={call}
            app={commandApp}
            target={quick}
            pt={pt}
            close={() => setDraft(undefined)}
            commandWave={commandWave}
            onStream={setStream}
          />
        )}
        {!editing && !automatic && quick && focusApp && (!approval || voice.autoApp) && (
          <div className="pt-automatic">
            <Button
              size="sm"
              variant={voice.autoApp ? "primary" : "ghost"}
              aria-pressed={!!voice.autoApp}
              disabled={!state.micOn}
              onClick={() => voice.automate(voice.autoApp ? undefined : focusApp)}
            >
              {voice.autoApp ? stopLabel : pt ? "Automático" : "Automatic"}
            </Button>
            <span>{pt ? "Navegar por voz" : "Voice navigation"}</span>
          </div>
        )}
        {!editing && approval?.body}
        {!editing &&
          !approval &&
          notice &&
          notice.session === call.sessionId &&
          (!reviewing ||
            notice.status === "waiting" ||
            notice.status === "finding" ||
            notice.status === "unconfirmed") && (
            <ActionNotice
              notice={notice}
              pt={pt}
              edit={
                revision
                  ? () => {
                      onPrepared(undefined);
                      setDraft(revision);
                    }
                  : undefined
              }
            />
          )}
        {!approval && reviewing && !!shared.length && (
          <div className="pt-live__tools pt-context pt-context--shared">
            <div className="pt-context__header">
              <span>{pt ? "Em uso nesta chamada" : "Shared on this call"}</span>
              <Button size="sm" variant="ghost" onClick={() => setReviewing(false)}>
                {pt ? "Voltar" : "Back"}
              </Button>
            </div>
            <VoiceSelection
              pins={shared}
              remove={(removed) => void voice.share(shared.filter((pin) => pin !== removed))}
              pt={pt}
              updating={updating}
            />
          </div>
        )}
        {!approval && !reviewing && !current && pins.length > 0 && (
          <div className="pt-live__tools pt-context">
            <VoiceSelection pins={pins} remove={remove} pt={pt} updating={updating} />
            {canFocus && selectedApp !== focusApp && (
              <Button
                variant="ghost"
                size="sm"
                disabled={!listening || updating}
                aria-label={pt ? `Fixar ${selectedApp}` : `Pin ${selectedApp}`}
                icon="pin"
                title={
                  pt ? "Usar apenas o nome do app, sem enviar o texto" : "Use only the app name without sending text"
                }
                onClick={() => void voice.share(pins, selectedApp)}
              >
                {pt ? "Fixar app" : "Pin app"}
              </Button>
            )}
            {canShare && (
              <Button
                variant="ghost"
                size="sm"
                icon="send"
                title={pt ? "Compartilhar o texto selecionado na chamada" : "Share the selected text on this call"}
                disabled={!listening || updating}
                onClick={() => void voice.share(pins)}
              >
                {shared.length && !focusApp ? (pt ? "Atualizar texto" : "Update text") : pt ? "Usar texto" : "Use text"}
              </Button>
            )}
            {updating && !shared.length && <Spinner size={14} />}
            {!canShare && pins.length > 0 && (
              <span>{pt ? "Sem texto. Envie o recorte no chat." : "No text. Send the crop in chat."}</span>
            )}
          </div>
        )}
      </div>
      {quick && focusApp && state.ambiguousCommand && !editing && !approval && !notice && (
        <div className="pt-live__caption pt-live__delay" data-suggestion={suggested ? true : undefined}>
          <span role="status">
            {suggested ? (
              <>
                {pt ? "Botão" : "Button"} <bdi>{suggested}</bdi>?
              </>
            ) : pt ? (
              "Não entendi"
            ) : (
              "I didn’t catch that"
            )}
          </span>
          {!suggested && (
            <Button size="sm" variant="ghost" onClick={() => setDraft({ app: focusApp })}>
              {pt ? "Corrigir" : "Edit"}
            </Button>
          )}
          <Button
            size="sm"
            variant="ghost"
            icon="close"
            aria-label={pt ? "Dispensar" : "Dismiss"}
            onClick={() => call.dismissCommandHint()}
          />
          {suggested && (
            <fieldset className="pt-command__starts">
              <legend>{pt ? "Escolha para revisar" : "Choose to review"}</legend>
              {commandStarts(pt).map(({ label, prefix, icon }) => (
                <Button
                  type="button"
                  key={prefix}
                  variant="ghost"
                  size="sm"
                  icon={icon}
                  onClick={() => setDraft({ app: focusApp, text: prefix + suggested })}
                >
                  {label}
                </Button>
              ))}
            </fieldset>
          )}
        </div>
      )}
      {!automatic && waiting === "slow" && !editing && !approval && !state.caption?.text && !state.ambiguousCommand && (
        <div className="pt-live__caption pt-live__delay">
          <span role="status">{pt ? "A voz está demorando" : "Voice is taking longer"}</span>
          {quick && focusApp && notice?.status !== "finding" && notice?.status !== "waiting" && (
            <Button size="sm" variant="ghost" onClick={() => setDraft({ app: focusApp })}>
              {pt ? "Digitar" : "Type"}
            </Button>
          )}
        </div>
      )}
      {state.caption?.text && (!automatic || !!approval) && (
        <div className="pt-live__caption" data-speaker={state.caption.who}>
          <strong>
            {state.caption.who === "agent" ? (
              <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
                <path
                  d="M1 6v2m3-4v6m3-9v12m3-9v6m3-4v2"
                  stroke="currentColor"
                  strokeWidth="1.6"
                  strokeLinecap="round"
                />
              </svg>
            ) : (
              <Icon name="mic" size={14} />
            )}
            <bdi>{state.caption.who === "agent" ? name : pt ? "Você" : "You"}</bdi>
          </strong>
          <div className="pt-live__lines">
            <span dir="auto">{state.caption.text}</span>
          </div>
        </div>
      )}
    </div>
  );
}
