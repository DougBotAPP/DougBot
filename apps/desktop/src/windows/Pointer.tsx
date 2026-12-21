import { MAC_DESKTOP, requestedMacDestination } from "@dougbot/adapters/requested-site";
import { navigationButton } from "@dougbot/adapters/voice-navigation";
import { shownName } from "@dougbot/client/lib/shown-name";
import { Button, DougFace, Icon, type IconName, matchesWords, SearchSelect, Spinner, Tip } from "@dougbot/ui";
import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useHost } from "../app";
import { usePref } from "../hooks";
import type {
  PointerMessage,
  PointerOpenPayload,
  PointerPollResult,
  PointerTargets,
  ScreenHitTarget,
} from "../host/types";
import { Conversation, PointDestination, type SentTurn } from "../pointer/Conversation";
import { CallBar, type ControlNotice, canFocusApp, useLiveVoice, VoiceFace } from "../pointer/LiveVoice";
import { dismiss, usePanelMotion } from "../pointer/motion";
import { Review, useReview } from "../pointer/Review";
import { MAX_PINS, type Pin } from "../pointer/selection";

import { Face, PinnedFrames, sameHit, Targeting } from "../pointer/Targeting";
import { useDictation } from "../pointer/use-dictation";
import { BrandFace } from "../ui/bits";
import "../pointer/pointer.css";

const MAX_LENGTH = 4000;
const QUICK_CARD_CHECK_MS = 150;
const READY_READ_GRACE_MS = 80;
const MODES: [IconName, string, string][] = [
  ["pointerTool", "OLHA ISSO", "LOOK AT THIS"],
  ["play", "CONTROLE", "CONTROL"],
];
const QUICK = [
  ["list", "desktop.pointer.quick.summarize"],
  ["question", "desktop.pointer.quick.explain"],
  ["clock", "desktop.pointer.quick.changed"],
  ["reply", "desktop.pointer.quick.reply"],
] as const satisfies readonly (readonly [IconName, string])[];
const MULTI = [
  ["swap", "desktop.pointer.quick.compare"],
  ["list", "desktop.pointer.quick.summarizeAll"],
  ["merge", "desktop.pointer.quick.crossCheck"],
] as const satisfies readonly (readonly [IconName, string])[];

function Pins({ pins, remove }: { pins: Pin[]; remove: (pin: Pin) => void }) {
  const { t } = useTranslation();
  return (
    <div className="pt-pins" data-multi={pins.length > 1 || undefined}>
      {pins.map((pin, index) => {
        const { selection, label, text, windowTitle } = pin.hit;
        const app = pin.hit.app;
        const content = (selection || label || text || windowTitle || "").trim();
        const detail = content.split("\n", 1)[0]?.trim();
        const description = detail && detail !== app ? `${app}: ${content.slice(0, 140).replace(/\s+/g, " ")}` : app;
        const sameApp = pins.some((other) => other !== pin && other.hit.app === app);
        return (
          <Tip button key={pin.id} tip={description} look="ac-tip--title" align="center">
            <Button
              size="sm"
              variant="ghost"
              className="pt-pin"
              onClick={() => remove(pin)}
              aria-label={t("desktop.pointer.pin.remove", { number: index + 1, what: description })}
            >
              {pins.length > 1 ? <span className="pt-number">{index + 1}</span> : <Icon name="pointer" size={16} />}
              <span className="pt-pin__app">{sameApp && detail ? detail : app}</span>
              {pins.length === 1 && detail && detail !== app && <span className="pt-pin__detail">{detail}</span>}
              <Icon name="close" size={14} />
            </Button>
          </Tip>
        );
      })}
    </div>
  );
}

export function Pointer() {
  const host = useHost();
  const [session, setSession] = useState<{
    id: number;
    mode: PointerOpenPayload["mode"];
    cursor: PointerOpenPayload["cursor"];
  } | null>(host.fake ? { id: 0, mode: "pointing", cursor: { x: 120, y: 80 } } : null);
  const sequence = useRef(0);
  useLayoutEffect(() => {
    const unsubscribe = host.onPointerOpen(({ mode, cursor }) => setSession({ id: ++sequence.current, mode, cursor }));
    const hidden = async () => {
      if (!document.hidden || host.fake) return;
      const current = sequence.current;
      if (host.platform === "linux" && (await host.pointerVisible().catch(() => false))) return;
      if (current === sequence.current && document.hidden) setSession(null);
    };
    document.addEventListener("visibilitychange", hidden);
    return () => {
      unsubscribe();
      document.removeEventListener("visibilitychange", hidden);
    };
  }, [host]);

  if (!session) return null;
  return (
    <PointerSession
      key={session.id}
      mode={session.mode}
      cursor={session.cursor}
      onClose={() => {
        if (session.id !== sequence.current) return;
        if (host.fake) setSession({ id: ++sequence.current, mode: "pointing", cursor: session.cursor });
        else {
          setSession(null);
          void host.pointerHide().catch(() => {});
        }
      }}
    />
  );
}

function PointerSession({
  mode,
  cursor,
  onClose,
}: Pick<PointerOpenPayload, "mode" | "cursor"> & { onClose: () => void }) {
  const host = useHost();
  const { t, i18n } = useTranslation();
  const pt = i18n.language.startsWith("pt");
  const mac = host.platform === "mac";
  const [compact, setCompact] = useState(mode === "floating");
  const [pointing, setPointing] = useState(mode === "pointing");
  const [origin, setOrigin] = useState(cursor);
  const [hover, setHover] = useState<ScreenHitTarget | null>(null);
  const onHover = useCallback(
    (next: ScreenHitTarget | null) => setHover((previous) => (sameHit(previous, next) ? previous : next)),
    [],
  );
  const [pins, setPins] = useState<Pin[]>([]);
  const [visual, setVisual] = useState(false);
  const previewPending = useRef(false);
  const resumeVoice = useRef(false);
  const prior = useRef<Pin[] | null>(null);
  const sequence = useRef(0);
  const [targets, setTargets] = useState<PointerTargets | null>(null);
  const [chosen, setChosen] = useState<string>();
  const [preview, setPreview] = useState<string>();
  const [draft, setDraft] = useState("");
  const [expandedPin, setExpandedPin] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [channel, setChannel] = useState<string | null>(null);
  const [since, setSince] = useState<string>();
  const [messages, setMessages] = useState<PointerMessage[]>([]);
  const [reviewSession, setReviewSession] = useState<string>();
  const [pointCard, setPointCard] = useState<PointerPollResult["point"]>();
  const [decidingPoint, setDecidingPoint] = useState(false);
  const [notice, setNotice] = useState<ControlNotice>();
  const [working, setWorking] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const turns = useRef(new Map<string, SentTurn>());
  const input = useRef<HTMLTextAreaElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const chat = messages.length > 0;
  const refreshPoint = useRef<((source: "push" | "fallback", approvalId?: string) => void) | null>(null);
  const live = useLiveVoice(
    pt,
    setError,
    (id) => {
      setChannel(id);
      setSince((date) => date ?? new Date().toISOString());
    },
    () => refreshPoint.current?.("push"),
    (selection) => setPins((items) => items.filter((pin) => !selection.includes(pin))),
  );
  const calling = !!live.state;
  const waitingForAction = notice?.status === "waiting" && notice.session === live.call?.sessionId;

  useEffect(() => {
    if (!calling || pointCard || notice?.status !== "finding" || notice.session !== live.call?.sessionId) return;
    // One early authenticated read if the relay notification is lost. Never resubmit the command.
    const timer = setTimeout(() => refreshPoint.current?.("fallback"), QUICK_CARD_CHECK_MS);
    return () => clearTimeout(timer);
  }, [calling, pointCard, notice, live.call]);

  useEffect(() => {
    if (!notice) return;
    if (!calling || notice.session !== live.call?.sessionId || pointCard) {
      setNotice(undefined);
      return;
    }
    if (notice.draft && (notice.draft.app !== live.focusApp || notice.status === "unconfirmed")) {
      setNotice({ ...notice, draft: undefined });
      return;
    }
    const finding = notice.status === "finding";
    if (finding && live.state?.unavailableCommand === notice.token) {
      setNotice({ ...notice, status: "unavailable" });
      return;
    }
    const timer = setTimeout(
      () => {
        setNotice((current) =>
          current !== notice ? current : waitingForAction || finding ? { ...notice, status: "unconfirmed" } : undefined,
        );
      },
      waitingForAction || finding
        ? 8000
        : notice.status === "unconfirmed" || notice.status === "unavailable"
          ? 5500
          : 2600,
    );
    return () => clearTimeout(timer);
  }, [notice, calling, live.call, live.focusApp, live.state?.unavailableCommand, pointCard, waitingForAction]);

  useEffect(() => {
    if (targets || compact) return;
    let active = true;
    void host
      .pointerTargets(mode === "automatic")
      .then((result) => {
        if (active) setTargets(result);
      })
      .catch(() => {
        if (active) setTargets({ workspaces: [], defaultServer: null, defaultOrgId: null, defaultAgentId: null });
      });
    return () => {
      active = false;
    };
  }, [host, targets, mode, compact]);

  const options = useMemo(
    () =>
      targets?.workspaces.flatMap((workspace) =>
        workspace.agents.map((agent) => ({
          workspace,
          agent,
          value: JSON.stringify([workspace.server, workspace.orgId, agent.id]),
          label: shownName(agent.name),
          description: `@${agent.handle}`,
          group: targets.workspaces.some((other) => other !== workspace && other.orgName === workspace.orgName)
            ? `${workspace.orgName} · ${workspace.server.replace(/^https?:\/\//, "")}`
            : workspace.orgName,
          leading: <Face agent={agent} />,
        })),
      ) ?? [],
    [targets],
  );
  const initial = options.find(
    ({ workspace, agent }) =>
      workspace.server === targets?.defaultServer && workspace.orgId === targets.defaultOrgId && agent.isRightHand,
  );
  const selected = options.find((option) => option.value === chosen) ?? initial;
  const current = options.find((option) => option.value === preview) ?? selected;
  const name = current?.label ?? (targets && options.length ? (pt ? "Escolher agente" : "Choose agent") : "Doug");
  const destination = current
    ? { server: current.workspace.server, orgId: current.workspace.orgId, agentId: current.agent.id }
    : null;
  const review = useReview(pt, pins, destination, setError);
  const launched = useRef(false);
  // Restore the full picker after a hands-free call without changing the
  // conversation if the chosen agent vanished while the call was open.
  useEffect(() => {
    if (!targets?.partial || calling || !launched.current) return;
    let active = true;
    void host
      .pointerTargets()
      .then((all) => {
        if (
          active &&
          all.workspaces.some((w) => w.agents.some((a) => JSON.stringify([w.server, w.orgId, a.id]) === chosen))
        )
          setTargets(all);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [host, targets, calling, chosen]);
  const [launch, setLaunch] = useState<{ call: NonNullable<typeof live.call>; app: string }>();
  const onUnsupported = () =>
    setError(
      pt
        ? "Neste Mac, posso abrir sites e apps. Para mostrar algo, segure Option e selecione a área."
        : "I can open sites and apps on this Mac. Hold Option to select an area.",
    );
  const startControl = (option: NonNullable<typeof initial>) => {
    const { workspace, agent, value } = option;
    const call = live.start(
      { server: workspace.server, orgId: workspace.orgId, agentId: agent.id },
      mac
        ? {
            deviceOnly: !!workspace.localControlOnly,
            unhandled: () => {
              onUnsupported();
            },
          }
        : undefined,
    );
    if (!call) return;
    liveCall.current = call;
    setChosen(value);
    const selected = pins[0]?.hit;
    if (selected && !workspace.localControlOnly) {
      review.clear();
      setPins([]);
      setLaunch({ call, app: (selected.controlApp ?? selected.app ?? "").trim() });
      return;
    }
    if (host.platform === "mac") {
      setLaunch({ call, app: "" });
      return;
    }
    void host
      .pointerHit(cursor.x, cursor.y, true)
      .catch(() => null)
      .then((hit) => {
        if (liveCall.current === call) setLaunch({ call, app: (hit?.controlApp ?? hit?.app ?? "").trim() });
      });
  };
  const liveCall = useRef(live.call);
  useLayoutEffect(() => {
    liveCall.current = live.call;
  }, [live.call]);
  const launchShortcut = useEffectEvent(startControl);
  useEffect(() => {
    if (mode !== "automatic" || !initial || launched.current) return;
    launched.current = true;
    launchShortcut(initial);
  }, [mode, initial]);
  useEffect(() => {
    if (!launch) return;
    if (launch.call !== live.call) return setLaunch(undefined);
    if (live.state?.phase !== "live" || !live.call.sessionId) return;
    setLaunch(undefined);
    if (live.focusApp || !live.state.micOn || live.updating || (pins.length && !live.call.localOnly) || pointing)
      return;
    if (canFocusApp(launch.app)) void live.share([], launch.app, true);
    else if (host.platform === "mac") void live.share([], undefined, true);
    else setError(pt ? "Aponte para um app para ativar o automático." : "Point at an app to enable automatic control.");
  }, [launch, live, pins.length, pointing, pt, host.platform]);
  const [docked, setDocked] = usePref("pointer.sidebar", false);
  const [room, setRoom] = useState(() => window.innerWidth >= 600 && window.innerHeight >= 480);
  useLayoutEffect(() => {
    const resize = () => setRoom(window.innerWidth >= 600 && window.innerHeight >= 480);
    window.addEventListener("resize", resize);
    return () => window.removeEventListener("resize", resize);
  }, []);
  const sidebar = room && docked === true && !calling && !compact;
  const layoutLabel = sidebar
    ? pt
      ? "Voltar ao painel flutuante"
      : "Float chat"
    : targets?.wayland
      ? pt
        ? "Abrir conversa lateral"
        : "Open side panel"
      : pt
        ? "Fixar conversa à direita"
        : "Dock chat on the right";
  const { panel, grip, cancelMove, dragged } = usePanelMotion(
    pointing,
    pins,
    mac || sidebar || calling || chat || review.current ? host.pointerPanel : undefined,
    sidebar,
    compact,
    mac,
  );
  const focus = () => input.current?.focus({ preventScroll: true });
  const dictated = useRef(false);
  const voice = useDictation(
    destination && { ...destination, channelId: channel },
    (text, channelId) => {
      if (channelId) {
        setChosen(current?.value);
        setChannel(channelId);
      }
      dictated.current = true;
      setDraft((value) => [value.trim(), text].filter(Boolean).join(" "));
    },
    setError,
  );
  const dictating = voice.state !== "idle";
  const recording = voice.state === "recording";
  const quickDictation = !!(
    !sidebar &&
    dictating &&
    !pointCard &&
    !chat &&
    !pins.length &&
    !error &&
    current?.agent.isRightHand
  );
  const busy = sending || dictating || calling || review.capturing;
  const needsReview = (review.required || (visual && pins.length > 0)) && !review.current;
  const captureSelection = useEffectEvent(() => {
    previewPending.current = false;
    void review.capture();
    if (resumeVoice.current) {
      resumeVoice.current = false;
      void voice.toggle();
    }
  });
  useEffect(() => {
    if (visual && !pointing && !compact && pins.length && current && previewPending.current && !review.capturing)
      captureSelection();
  }, [visual, pointing, compact, pins, current, review.capturing]);
  const aim = useEffectEvent((point: PointerOpenPayload["cursor"]) => {
    if (!mac || compact || pointing || sending || dictating || review.capturing || !current || pins.length >= MAX_PINS)
      return;
    prior.current = pins;
    resumeVoice.current = !!live.state?.micOn;
    if (calling) live.stop();
    setError(null);
    setOrigin(point);
    setPointing(true);
    void host.pointerFocus().catch(() => {});
  });
  useEffect(() => {
    if (!mac || compact || pointing) return;
    return host.onPointerAim?.((point) => aim(point));
  }, [host, mac, compact, pointing]);

  const tooLong = draft.length > MAX_LENGTH && Array.from(draft.trim()).length > MAX_LENGTH;
  const disconnected = targets && !options.length;

  useLayoutEffect(() => {
    if (compact || pointing || busy || !input.current) return;
    input.current.focus({ preventScroll: true });
    if (dictated.current) {
      dictated.current = false;
      const end = input.current.value.length;
      input.current.setSelectionRange(end, end);
    }
  }, [pointing, busy, compact]);

  const stillReady = useEffectEvent((approvalId: string) => live.ready === approvalId);
  useEffect(() => {
    if (!channel || !since || !selected || sending || decidingPoint) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    let attempts = 0;
    let revision = 0;
    let refreshStarted: number | undefined;
    let refreshRequested = false;
    let expectedCard: string | undefined;
    const poll = async (source: "push" | "fallback" | "background" = "background", approvalId?: string) => {
      if (refreshStarted !== undefined) {
        if (source === "push") refreshRequested = true;
        if (approvalId) {
          expectedCard = approvalId;
          // Give a healthy in-flight read time to return the card. If it
          // stalls, supersede it once, without retrying the decision.
          const elapsed = performance.now() - refreshStarted;
          clearTimeout(timer);
          timer = setTimeout(
            () => {
              if (!active || expectedCard !== approvalId || !stillReady(approvalId)) return;
              refreshStarted = undefined;
              refreshRequested = false;
              expectedCard = undefined;
              void poll("push");
            },
            Math.max(0, READY_READ_GRACE_MS - elapsed),
          );
        }
        return;
      }
      const currentPoll = ++revision;
      refreshStarted = source === "push" ? performance.now() : undefined;
      clearTimeout(timer);
      const { workspace, agent } = selected;
      const result = await host
        .pointerPoll(
          workspace.server,
          workspace.orgId,
          channel,
          agent.id,
          since,
          calling ? (source !== "background" || waitingForAction ? "point" : "voice") : undefined,
        )
        .catch(() => null);
      if (!active || currentPoll !== revision) return;
      clearTimeout(timer);
      refreshStarted = undefined;
      // Ready may have raced an older push. Only repeat the read if it missed
      // that card or another change invalidated the response in flight.
      const missed = expectedCard && stillReady(expectedCard) && result?.point?.approvalId !== expectedCard;
      expectedCard = undefined;
      if (refreshRequested || missed) {
        refreshRequested = false;
        void poll("push");
        return;
      }
      setReviewSession(result?.macReview ? (live.call?.sessionId ?? undefined) : undefined);
      setPointCard((previous) => (previous?.token === result?.point?.token ? previous : result?.point));
      const outcome = result?.outcome;
      if (outcome && waitingForAction)
        setNotice((current) =>
          current?.token === outcome.token && current.status === "waiting"
            ? { ...current, status: outcome.status }
            : current,
        );
      if (result?.messages.length) {
        setMessages(result.messages);
        setWorking(result.working);
        setStatus(result.statusText);
      }
      attempts++;
      timer = setTimeout(poll, attempts < 3 && result ? 300 : result?.working ? 650 : calling && result ? 950 : 2000);
    };
    refreshPoint.current = poll;
    void poll();
    return () => {
      active = false;
      refreshPoint.current = null;
      clearTimeout(timer);
    };
  }, [host, channel, since, selected, sending, calling, decidingPoint, waitingForAction, live.call]);

  // A ready signal can arrive without the channel refresh. Start an authenticated read
  // immediately, unless a push is already fetching the same card.
  const readReadyCard = useEffectEvent((approvalId: string) => {
    if (pointCard?.approvalId !== approvalId) refreshPoint.current?.("fallback", approvalId);
  });
  useEffect(() => {
    if (live.ready) readReadyCard(live.ready);
  }, [live.ready]);

  useEffect(() => {
    if (!pointCard) return;
    const expiry = setTimeout(() => setPointCard(undefined), Math.max(0, pointCard.until - Date.now()));
    return () => clearTimeout(expiry);
  }, [pointCard]);

  const decidePoint = async (decision: "approve" | "refuse") => {
    if (!pointCard || decidingPoint || pointCard.until <= Date.now()) return;
    setDecidingPoint(true);
    setError(null);
    const session = live.call?.sessionId;
    const target = pointCard.click?.button ?? /"([^"]+)"$/u.exec(pointCard.label)?.[1];
    const report = (status: ControlNotice["status"]) => {
      if (session) setNotice({ session, token: pointCard.token, click: !!pointCard.click, target, status });
    };
    try {
      if (pointCard.click) await host.pointerDecideClick(pointCard.token, decision);
      else await host.pointerDecidePoint(pointCard.token, decision);
      report(decision === "approve" ? "waiting" : "refused");
    } catch {
      if (session) report("unconfirmed");
      else
        setError(
          pt
            ? "Não consegui confirmar. Confira a conversa antes de tentar de novo."
            : "Couldn’t confirm. Check the conversation before trying again.",
        );
    } finally {
      setPointCard(undefined);
      setDecidingPoint(false);
    }
  };

  const automaticDecision = useEffectEvent(() => {
    if (!pointCard || pointCard.approvalId !== live.ready) return;
    live.consume();
    if (
      !live.autoApp ||
      live.autoApp !== live.focusApp ||
      (!pointCard.click && pointCard.label.split(" · ")[1] !== live.autoApp) ||
      !live.state?.micOn ||
      live.state.phase !== "live" ||
      live.updating ||
      pointing ||
      pins.length ||
      sending ||
      dictating
    )
      return;
    // A destructive or unknown button stays on the review card, even during hands-free navigation.
    if (pointCard.click && (pointCard.click.app !== live.autoApp || !navigationButton(pointCard.click.button))) return;
    void decidePoint("approve");
  });
  useEffect(() => {
    if (pointCard && live.ready && !decidingPoint) automaticDecision();
  }, [pointCard, live.ready, decidingPoint]);

  const choose = (value: string) => {
    setChosen(value);
    if (value !== selected?.value) {
      setPointCard(undefined);
      setError(null);
      setChannel(null);
      setSince(undefined);
      setMessages([]);
      setWorking(false);
      setStatus(null);
      turns.current.clear();
    }
    requestAnimationFrame(() => input.current?.focus({ preventScroll: true }));
  };
  const close = () => {
    if (calling) live.stop();
    if (dictating) voice.cancel();
    if (mac && !compact) {
      setError(null);
      setPointing(false);
      setCompact(true);
      return;
    }
    dismiss(root.current, onClose);
  };
  const handleEscape = useEffectEvent((event: KeyboardEvent) => {
    if (
      event.key !== "Escape" ||
      event.defaultPrevented ||
      event.isComposing ||
      panel.current?.querySelector('[aria-expanded="true"]')
    )
      return;
    event.preventDefault();
    if (cancelMove()) return;
    if (calling) live.stop();
    else if (dictating) voice.cancel();
    else close();
  });
  const outside = useEffectEvent((event: PointerEvent) => {
    if (mac || sidebar || calling || chat || review.current || review.capturing) return;
    if (event.button === 0 && event.target === root.current && !panel.current?.querySelector('[aria-expanded="true"]'))
      close();
  });
  useEffect(() => {
    if (pointing) return;
    window.addEventListener("keydown", handleEscape);
    window.addEventListener("pointerdown", outside, true);
    return () => {
      window.removeEventListener("keydown", handleEscape);
      window.removeEventListener("pointerdown", outside, true);
    };
  }, [pointing]);

  const finish = (pinned: Pin[], cancelled = false) => {
    if (preview && !cancelled) choose(preview);
    setPreview(undefined);
    if (
      !cancelled &&
      !calling &&
      mac &&
      !targets?.wayland &&
      pinned.length &&
      (prior.current !== null || current?.workspace.localControlOnly)
    ) {
      setVisual(true);
      previewPending.current = true;
    } else if (cancelled || !pinned.length) resumeVoice.current = false;
    prior.current = null;
    setPins(pinned);
    setHover(null);
    setPointing(false);
    void host.pointerLocked(true).catch(() => {});
  };
  const pick = (hit: ScreenHitTarget | null, more: boolean) => {
    const existing = hit && pins.find((pin) => sameHit(pin.hit, hit));
    if (existing) {
      if (more) setPins(pins.filter((pin) => pin !== existing));
      else finish(pins);
      return;
    }
    const selected = hit ? [...pins, { id: `pin-${++sequence.current}`, hit }] : pins;
    if (!more || selected.length >= MAX_PINS) finish(selected);
    else setPins(selected);
  };
  const cycle = (step: number) => {
    if (calling || !current || options.length < 2) return;
    const next = options[(options.indexOf(current) + step + options.length) % options.length];
    if (next) setPreview(next.value);
  };
  const submit = async (prompt = draft) => {
    const text = prompt.trim();
    if (!text || busy || !destination || !current || Array.from(text).length > MAX_LENGTH) return;
    if (host.platform === "mac" && requestedMacDestination(text)) {
      setSending(true);
      setError(null);
      try {
        if (await host.pointerOpenSite(text)) setDraft("");
      } catch {
        setError(pt ? "Não consegui abrir no Mac." : "Couldn’t open on this Mac.");
      } finally {
        setSending(false);
      }
      return;
    }
    if (needsReview) {
      setDraft(prompt);
      await review.capture();
      return;
    }
    const selection = pins.map((pin) => pin.hit);
    const screen = selection[0] ?? null;
    const key = `pending-${++sequence.current}`;
    const turn = { pins: selection, key };
    turns.current.set(key, turn);
    setPointCard(undefined);
    setChosen(current.value);
    setSending(true);
    setError(null);
    setDraft("");
    setStatus(null);
    setWorking(true);
    setMessages((items) => [
      ...items,
      {
        id: key,
        authorType: "person",
        authorId: "me",
        authorName: "",
        body: text,
        createdAt: new Date().toISOString(),
        screen,
      },
    ]);
    try {
      const result = await host.pointerAsk({
        ...destination,
        channelId: channel,
        text,
        screen,
        pins: selection.length > 1 ? selection : null,
        reviewId: review.current?.id ?? null,
      });
      turns.current.delete(key);
      turns.current.set(result.messageId, turn);
      setMessages((items) =>
        items.map((item) => (item.id === key ? { ...item, id: result.messageId, createdAt: result.createdAt } : item)),
      );
      setChannel(result.channelId);
      setSince((date) => date ?? result.createdAt);
      setPins([]);
    } catch {
      turns.current.delete(key);
      setMessages((items) => items.filter((item) => item.id !== key));
      setWorking(false);
      setDraft(prompt);
      setError(t("desktop.pointer.sendFailed"));
    } finally {
      setSending(false);
    }
  };
  const openChat = (path?: string) => {
    if (!destination) return;
    void host
      .pointerOpenChat(destination.server, destination.orgId, destination.agentId, channel, path)
      .catch(() => setError(t("desktop.pointer.openFailed")));
  };
  const handoff = async () => {
    if (!destination || !channel || !current) return;
    const latest = messages.findLast(
      (message) => message.authorType === "agent" && !message.control && message.body.trim(),
    );
    const context = messages.findLast((message) => message.screen);
    const result = await host
      .pointerHandoffNotch({
        ...destination,
        channelId: channel,
        agentName: name,
        orgName: current.workspace.orgName,
        agentLook: current.agent.look,
        text: (!working && latest?.body.trim()) || status || t("desktop.pointer.working", { name }),
        label: context?.screen?.app,
      })
      .catch(() => null);
    if (!result?.handedOff) setError(t("desktop.pointer.notchUnavailable"));
    else if (host.fake) close();
  };

  const placeholder = chat
    ? t("desktop.pointer.followUp")
    : pins.length > 1
      ? t("desktop.pointer.askItems", { n: pins.length })
      : pins.length
        ? t("desktop.pointer.askThis")
        : t("desktop.pointer.write");
  const addLabel = pins.length ? t("desktop.pointer.addSelection") : t("desktop.pointer.point");
  const micLabel = recording ? t("desktop.pointer.stopAndTranscribe") : t("desktop.pointer.dictate");
  const remove = (pin: Pin) => {
    if (live.updating || review.capturing || sending) return;
    if (live.shared.includes(pin)) void live.share([]);
    setPins((items) => items.filter((item) => item !== pin));
    focus();
  };

  const shrink = pt ? "Diminuir para a logo do Doug" : "Minimize to the Doug logo";
  const expand = pt ? "Abrir Doug" : "Open Doug";
  const mic = !!live.state?.micOn;
  const needsDecision = !!pointCard || !!(reviewSession && reviewSession === live.call?.sessionId);
  useEffect(() => {
    if (compact && (needsDecision || error)) setCompact(false);
  }, [compact, needsDecision, error]);
  if (compact)
    return (
      <div className="pt-root" ref={root}>
        <div className="pt-companion" ref={panel}>
          <button
            type="button"
            className="pt-companion__logo"
            {...grip}
            data-mic={mic || undefined}
            onContextMenu={(event) => {
              event.preventDefault();
              void host.pointerHide(true).catch(() => {});
            }}
            aria-label={mic ? (pt ? "Abrir Doug, microfone ligado" : "Open Doug, microphone on") : expand}
            title={
              pt
                ? "Doug por perto · Clique para abrir ou arraste para mover"
                : "Doug nearby · Click to open or drag to move"
            }
            onClick={(event) => {
              if (event.detail && dragged.current) return;
              setCompact(false);
              void host.pointerFocus().catch(() => {});
            }}
          >
            <DougFace size={36} art="logo" face={mic ? "happy" : calling ? "sleeping" : "idle"} />
            {mic && (
              <span className="pt-companion__mic">
                <Icon name="mic" size={14} />
              </span>
            )}
          </button>
        </div>
      </div>
    );
  const approvalTitle = pointCard?.click
    ? pt
      ? "Clicar neste botão?"
      : "Click this button?"
    : pt
      ? "Apontar sem clicar?"
      : "Point without clicking?";
  const approval = pointCard && !sending && !dictating && (
    <section
      key={pointCard.token}
      className="pt-confirm"
      data-click={pointCard.click ? true : undefined}
      aria-live="polite"
      aria-label={
        pointCard.click
          ? pt
            ? "Confirmar clique"
            : "Confirm click"
          : pt
            ? "Confirmar movimento"
            : "Confirm pointer movement"
      }
    >
      {!calling && (
        <strong>
          <Icon name={pointCard.click ? "pointerTool" : "fullscreen"} size={18} />
          {approvalTitle}
        </strong>
      )}
      <PointDestination card={pointCard} pt={pt} />
      <div>
        <Button size="sm" variant="ghost" disabled={decidingPoint} onClick={() => void decidePoint("refuse")}>
          {pt ? "Recusar" : "Refuse"}
        </Button>
        <Button size="sm" variant="primary" disabled={decidingPoint} onClick={() => void decidePoint("approve")}>
          {pointCard.click ? (pt ? "Clicar uma vez" : "Click once") : pt ? "Apontar uma vez" : "Point once"}
        </Button>
      </div>
    </section>
  );
  return (
    <div className="pt-root" ref={root} data-capturing={review.capturing || undefined}>
      {!sending && <PinnedFrames pins={pins} pointing={pointing} />}
      {pointing ? (
        <Targeting
          agent={current?.agent}
          name={name}
          pins={pins}
          initial={origin}
          hover={hover}
          onHover={onHover}
          onPick={pick}
          onCycle={cycle}
          onUndo={() => setPins((items) => items.slice(0, -1))}
          onCancel={() => (prior.current ? finish(prior.current, true) : close())}
        />
      ) : (
        <div
          className="pt-panel"
          ref={panel}
          role="dialog"
          aria-label={name}
          data-side={sidebar || undefined}
          data-chat={chat || undefined}
          data-live={calling || undefined}
          data-dictation={quickDictation || undefined}
          data-wayland={targets?.wayland || undefined}
          data-quick={
            quickDictation ||
            (!sidebar && !pointCard && !calling && !dictating && !chat && !pins.length && !error && !disconnected) ||
            undefined
          }
        >
          <div className="pt-glass" />
          {!calling && (
            <div className="pt-header" data-flow="head">
              <SearchSelect
                className="pt-agents"
                disabled={busy || options.length < (current ? 2 : 1)}
                value={current?.value}
                options={options}
                aria-label={t("desktop.pointer.switchAgent", { name })}
                labels={{
                  search: t("desktop.pointer.findAgent"),
                  searchPlaceholder: t("desktop.pointer.findAgentHint"),
                  list: t("desktop.pointer.agents"),
                  noResults: t("desktop.pointer.noAgents"),
                }}
                matches={(option, query) =>
                  matchesWords([option.label, option.description, option.group].join(" "), query)
                }
                renderValue={() => (
                  <span className="pt-identity" key={current?.value}>
                    {!chat && !pins.length && !dictating && current?.agent.isRightHand ? (
                      <BrandFace size="md" />
                    ) : (
                      (!dictating || !current?.agent.isRightHand) && <Face agent={current?.agent} />
                    )}
                    <b>{name}</b>
                  </span>
                )}
                onValueChange={choose}
              />
              {sidebar ? (
                targets?.wayland ? (
                  <span className="pt-grip" title={pt ? "Arraste para mover a conversa" : "Drag to move chat"} />
                ) : (
                  <span className="pt-spacer" />
                )
              ) : (
                <button type="button" className="pt-grip" aria-label={t("desktop.pointer.movePanel")} {...grip} />
              )}
              {room && !dictating && (
                <Tip button look="ac-tip--title" tip={layoutLabel}>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="pt-layout"
                    icon="sidebar"
                    aria-label={layoutLabel}
                    aria-pressed={sidebar}
                    onClick={() => {
                      setDocked(!sidebar);
                      focus();
                    }}
                  />
                </Tip>
              )}
              {!sidebar && !chat && pins.length === 1 && <Pins pins={pins} remove={remove} />}
              {!dictating && (
                <Tip button look="ac-tip--title" tip={pt ? "Conversar por voz" : "Talk live"}>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="pt-call"
                    icon="waveform"
                    aria-label={pt ? "Conversar por voz" : "Talk live"}
                    disabled={busy || !current}
                    onClick={() => {
                      if (!destination || !current) return;
                      if (mac && pins.length && (visual || current.workspace.localControlOnly)) {
                        void voice.toggle();
                        return;
                      }
                      if (mac && current.workspace.localControlOnly) {
                        startControl(current);
                        return;
                      }
                      review.clear();
                      setChosen(current.value);
                      live.start(destination);
                    }}
                  >
                    {!chat && !pins.length && (pt ? "Voz" : "Voice")}
                  </Button>
                </Tip>
              )}
              {chat && channel && (
                <>
                  {host.platform === "mac" && (
                    <Button
                      variant="ghost"
                      size="sm"
                      icon="shrink"
                      className="pt-notch"
                      title={t("desktop.pointer.toNotch")}
                      disabled={busy}
                      aria-label={t("desktop.pointer.toNotch")}
                      onClick={() => void handoff()}
                    >
                      {!sidebar && "Notch"}
                    </Button>
                  )}
                  <Button
                    variant="ghost"
                    size="sm"
                    icon="external"
                    disabled={busy}
                    aria-label={t("desktop.pointer.openInApp")}
                    onClick={() => openChat()}
                  />
                </>
              )}
              {!quickDictation && (
                <Button
                  className="pt-close"
                  variant="ghost"
                  size="sm"
                  icon={mac ? "shrink" : "close"}
                  title={mac ? shrink : undefined}
                  aria-label={mac ? shrink : t("desktop.pointer.close")}
                  onClick={close}
                />
              )}
            </div>
          )}
          {sidebar && !chat && !pointCard && !dictating && (
            <div className="pt-welcome">
              {current?.agent.isRightHand ? <BrandFace size="md" /> : <Face agent={current?.agent} />}
              <strong>{pt ? "No que posso ajudar?" : "How can I help?"}</strong>
              <span>{pt ? "Selecione algo na tela ou escreva aqui." : "Select something on screen or type here."}</span>
            </div>
          )}
          {!calling && chat && destination && (
            <Conversation
              {...destination}
              messages={messages}
              turns={turns.current}
              working={working}
              status={status}
              onOpen={openChat}
              onError={setError}
            />
          )}
          <div className="pt-foot" data-flow="dock">
            {!calling && !sending && (pins.length > 1 || ((sidebar || chat) && pins.length === 1)) && (
              <Pins pins={pins} remove={remove} />
            )}
            {!!pins.length && !calling && !dictating && !sending && (
              <Review pt={pt} pins={pins} review={review} enabled={!!current} />
            )}
            {(error || disconnected || tooLong) && (
              <div role="alert" className="pt-error">
                <Icon name="alert" size={16} />
                <span>
                  {disconnected ? t("desktop.pointer.signIn") : tooLong ? t("desktop.pointer.tooLong") : error}
                </span>
                {disconnected && (
                  <Button
                    size="sm"
                    variant="ghost"
                    icon="refresh"
                    aria-label={t("desktop.pointer.retry")}
                    onClick={() => setTargets(null)}
                  />
                )}
              </div>
            )}
            {calling ? (
              <CallBar
                notice={notice}
                onPrepared={setNotice}
                approval={
                  approval
                    ? { title: approvalTitle, body: approval }
                    : reviewSession && reviewSession === live.call?.sessionId && live.autoApp === MAC_DESKTOP
                      ? {
                          title: pt ? "Aguardando você" : "Waiting for you",
                          body: (
                            <Button size="sm" variant="primary" onClick={() => openChat()}>
                              {pt ? "Revisar ação no Doug" : "Review action in Doug"}
                            </Button>
                          ),
                        }
                      : undefined
                }
                voice={live}
                grip={
                  mac && !needsDecision
                    ? {
                        ...grip,
                        title: shrink,
                        onClick: (event) => {
                          if (!event.detail || !dragged.current) setCompact(true);
                        },
                      }
                    : grip
                }
                name={name}
                pt={pt}
                pins={live.call?.localOnly ? [] : pins}
                remove={remove}
                onPoint={() => {
                  prior.current = pins;
                  setPins([]);
                  setOrigin(cursor);
                  setError(null);
                  setPointing(true);
                }}
              />
            ) : (
              <div className="pt-dock" {...voice.capture}>
                {dictating ? (
                  <>
                    {quickDictation && (
                      <div className="pt-dictation-icon">
                        <Icon name="mic" size={16} />
                      </div>
                    )}
                    <Button
                      variant="ghost"
                      size="sm"
                      icon="close"
                      aria-label={t("desktop.pointer.cancelDictation")}
                      className={quickDictation ? "pt-close" : undefined}
                      onClick={voice.cancel}
                    />
                    <div className="pt-voice" role="status">
                      {recording ? (
                        <>
                          <VoiceFace stream={voice.stream} history={quickDictation} />
                          <span>
                            {voice.held
                              ? pt
                                ? "Solte para revisar"
                                : "Release to review"
                              : t("desktop.pointer.listening")}
                          </span>
                          <time>{voice.time}</time>
                        </>
                      ) : (
                        <>
                          {quickDictation ? <BrandFace size="md" /> : <Spinner size={14} />}
                          <span>
                            {voice.state === "starting"
                              ? t("desktop.pointer.startingMic")
                              : t("desktop.pointer.transcribing")}
                          </span>
                          {quickDictation && <Spinner size={14} />}
                        </>
                      )}
                    </div>
                  </>
                ) : (
                  <>
                    <Button
                      variant="ghost"
                      size="sm"
                      className="pt-add"
                      icon={pins.length ? "plus" : "crop"}
                      aria-label={addLabel}
                      disabled={busy || pins.length === MAX_PINS}
                      onClick={(event) => {
                        prior.current = pins;
                        setOrigin(event.detail ? { x: event.clientX, y: event.clientY } : cursor);
                        setError(null);
                        setPointing(true);
                      }}
                    />
                    <textarea
                      rows={1}
                      onPointerDown={(event) => {
                        if (sidebar && !targets?.wayland && host.platform === "linux" && event.button === 0)
                          void host.pointerFocus().catch(() => {});
                      }}
                      className="pt-input"
                      ref={input}
                      value={draft}
                      placeholder={placeholder}
                      readOnly={sending}
                      aria-label={t("desktop.pointer.message")}
                      onChange={(event) => setDraft(event.currentTarget.value)}
                      onKeyDown={(event) => {
                        if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
                        event.preventDefault();
                        void submit();
                      }}
                    />
                  </>
                )}
                {(!dictating || recording) && (
                  <Button
                    className="pt-mic"
                    variant={recording ? "primary" : "ghost"}
                    size="sm"
                    icon={recording ? "stop" : "mic"}
                    aria-label={micLabel}
                    title={
                      recording
                        ? micLabel
                        : pt
                          ? "Segure para ditar ou clique para gravar"
                          : "Hold to dictate or click to record"
                    }
                    onPointerDown={voice.pressMic}
                    disabled={sending || review.capturing || !current}
                    onClick={() => void voice.toggle()}
                  />
                )}
                {!dictating && (
                  <Button
                    className="pt-send"
                    size="sm"
                    variant="primary"
                    icon={needsReview ? "eye" : "send"}
                    aria-label={
                      needsReview
                        ? pt
                          ? "Revisar antes de enviar"
                          : "Review before sending"
                        : t("desktop.pointer.send")
                    }
                    loading={sending || !targets || review.capturing}
                    disabled={!current || !draft.trim() || tooLong || review.capturing}
                    onClick={() => void submit()}
                  />
                )}
              </div>
            )}
            {!calling && approval}
            {!pointCard && !chat && !draft.trim() && !busy && !disconnected && (
              <div className="pt-quick-row">
                {(pins.length > 1
                  ? MULTI
                  : [...MODES, ...(pins.length ? (expandedPin === pins[0]?.id ? QUICK : QUICK.slice(0, 1)) : [])]
                ).map((entry) => {
                  const [icon] = entry;
                  const prompt = entry.length === 2 ? t(entry[1]) : pt ? entry[1] : entry[2];
                  return (
                    <Button
                      key={icon}
                      variant="ghost"
                      size="sm"
                      icon={icon}
                      aria-label={prompt}
                      disabled={!current}
                      onClick={(event) => {
                        if (icon === "play") {
                          if (current) startControl(current);
                        } else if (icon === "pointerTool") {
                          prior.current = pins;
                          setOrigin(event.detail ? { x: event.clientX, y: event.clientY } : cursor);
                          setError(null);
                          setPointing(true);
                        } else void submit(prompt);
                      }}
                    >
                      {prompt}
                    </Button>
                  );
                })}
                {pins.length === 1 && (
                  <Button
                    variant="ghost"
                    size="sm"
                    icon={expandedPin === pins[0]?.id ? "close" : "more"}
                    aria-label={pt ? "Mais ações" : "More actions"}
                    aria-pressed={expandedPin === pins[0]?.id}
                    onClick={() => setExpandedPin(expandedPin === pins[0]?.id ? null : (pins[0]?.id ?? null))}
                  />
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
