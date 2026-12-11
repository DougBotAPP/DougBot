import { DougLogoImage } from "@dougbot/ui";
import { type MouseEvent, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useHost } from "../app";
import type {
  PointerAgent,
  PointerMessage,
  PointerOpenPayload,
  PointerTargets,
  PointerWorkspace,
  ScreenHitRect,
  ScreenHitTarget,
} from "../host/types";
import "../pointer/pointer.css";

type Phase = "pointing" | "composer" | "chat";

const CARD_WIDTH = 460;
const PILL_WIDTH = 470;
const PILL_HEIGHT = 48;
const CARD_HEIGHT = 430;
const MARGIN = 14;

/** Deterministic accent color for any app badge (Calendar, Slack, Safari, Notion, etc.). */
function appBadgeColor(app: string): string {
  const lower = app.toLowerCase();
  if (lower.includes("calendar") || lower.includes("calend")) return "#ef4444";
  if (lower.includes("slack")) return "#611f69";
  if (lower.includes("safari") || lower.includes("chrome") || lower.includes("arc") || lower.includes("browser"))
    return "#2563eb";
  if (lower.includes("message") || lower.includes("whatsapp")) return "#16a34a";
  if (lower.includes("notion")) return "#18181b";
  if (lower.includes("code") || lower.includes("cursor")) return "#0284c7";
  if (lower.includes("figma")) return "#a855f7";
  if (lower.includes("mail")) return "#3b82f6";
  let hash = 0;
  for (let i = 0; i < app.length; i += 1) hash = (hash * 31 + app.charCodeAt(i)) | 0;
  const palette = ["#16a34a", "#0891b2", "#7c3aed", "#db2777", "#ea580c", "#2563eb"];
  return palette[Math.abs(hash) % palette.length] ?? "#16a34a";
}

function appInitial(app: string): string {
  return (app.trim()[0] ?? "A").toUpperCase();
}

function snippetOf(hit: ScreenHitTarget, max = 46): string {
  const raw = hit.selection || hit.label || hit.text || hit.windowTitle || "";
  const flat = raw.replace(/\s+/g, " ").trim();
  if (!flat) return "";
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function clamp(v: number, low: number, high: number): number {
  return Math.max(low, Math.min(v, Math.max(low, high)));
}

/** Places the floating pill or card cleanly under (or above) the pointed element, clamped to viewport. */
function anchorPosition(
  rect: ScreenHitRect | null,
  vw: number,
  vh: number,
  width: number,
  height: number,
): { left: number; top: number } {
  if (!rect) {
    return {
      left: Math.round(clamp((vw - width) / 2, MARGIN, vw - width - MARGIN)),
      top: Math.round(clamp(vh * 0.22, MARGIN, vh - height - MARGIN)),
    };
  }
  const preferredLeft = rect.x + rect.width / 2 - width / 2;
  const left = Math.round(clamp(preferredLeft, MARGIN, vw - width - MARGIN));
  const belowTop = rect.y + rect.height + 12;
  if (belowTop + height <= vh - MARGIN) {
    return { left, top: Math.round(belowTop) };
  }
  const aboveTop = rect.y - height - 12;
  if (aboveTop >= MARGIN) {
    return { left, top: Math.round(aboveTop) };
  }
  return { left, top: Math.round(clamp(vh - height - MARGIN, MARGIN, vh - height - MARGIN)) };
}

/** Lightweight inline markdown renderer for agent replies in the floating card. */
function renderReplyMarkdown(text: string): ReactNode {
  const lines = text.split("\n");
  const blocks: ReactNode[] = [];
  let listItems: string[] = [];

  const renderInline = (line: string, keyPrefix: string): ReactNode[] => {
    const parts = line.split(/(\*\*[^*]+\*\*|`[^`]+`)/g);
    let offset = 0;
    return parts.map((part) => {
      const k = `${keyPrefix}-${offset}`;
      offset += part.length;
      if (part.startsWith("**") && part.endsWith("**") && part.length > 4) {
        return <strong key={`${k}-b`}>{part.slice(2, -2)}</strong>;
      }
      if (part.startsWith("`") && part.endsWith("`") && part.length > 2) {
        return <code key={`${k}-c`}>{part.slice(1, -1)}</code>;
      }
      return part;
    });
  };

  const flushList = (key: string) => {
    if (listItems.length === 0) return;
    let itemOffset = 0;
    blocks.push(
      <ul key={key}>
        {listItems.map((item) => {
          const itemKey = `${key}-${itemOffset}`;
          itemOffset += item.length + 1;
          return <li key={itemKey}>{renderInline(item, itemKey)}</li>;
        })}
      </ul>,
    );
    listItems = [];
  };

  let lineOffset = 0;
  for (const raw of lines) {
    const k = `l-${lineOffset}`;
    lineOffset += raw.length + 1;
    const line = raw.trimEnd();
    const bullet = line.match(/^\s*[-•*]\s+(.+)$/);
    if (bullet?.[1]) {
      listItems.push(bullet[1]);
      continue;
    }
    flushList(`ul-${k}`);
    if (line.trim() === "") continue;
    blocks.push(<p key={`p-${k}`}>{renderInline(line, `p-${k}`)}</p>);
  }
  flushList("ul-end");
  return blocks;
}

/** Simulated desktop elements when previewing `?window=pointer` in the browser dev harness. */
const DEMO_ELEMENTS: Array<{ id: string; hit: ScreenHitTarget }> = [
  {
    id: "calendar",
    hit: {
      app: "Calendar",
      windowTitle: "December 2026",
      role: "AXGroup",
      label: "Launch review",
      text: "Launch review — 11 AM to 12 PM (Wed 9)",
      rect: { x: 28, y: 28, width: 320, height: 112 },
    },
  },
  {
    id: "slack",
    hit: {
      app: "Slack",
      windowTitle: "#support · Acme Labs",
      role: "AXStaticText",
      label: "Jenny 9:21 AM",
      text: "I'll write back to all three. where does this actually stand?",
      rect: { x: 368, y: 28, width: 320, height: 112 },
    },
  },
  {
    id: "safari",
    hit: {
      app: "Safari",
      windowTitle: "Information Bandwidth — Google Sheets",
      role: "AXCell",
      label: "32,000×",
      text: "Point + app state | 6s | 960,000 bits | 160,000 bits/s | 32,000×",
      rect: { x: 28, y: 160, width: 320, height: 112 },
    },
  },
  {
    id: "notion",
    hit: {
      app: "Notion",
      windowTitle: "The agent comes to you",
      role: "AXStaticText",
      label: "Every assistant so far...",
      text: "Every assistant so far has asked you to come to it. You open its window, paste in what you need, and explain what you were looking at before it can help.",
      rect: { x: 368, y: 160, width: 320, height: 112 },
    },
  },
];

export function Pointer() {
  const host = useHost();
  const { i18n } = useTranslation();
  const pt = i18n.language.toLowerCase().startsWith("pt");
  const isMacPlatform = host.platform === "mac";

  const [phase, setPhase] = useState<Phase>("pointing");
  const [cursor, setCursor] = useState<{ x: number; y: number }>({ x: 360, y: 220 });
  const [hovered, setHovered] = useState<ScreenHitTarget | null>(null);
  const [locked, setLocked] = useState<ScreenHitTarget | null>(null);
  const [dragStart, setDragStart] = useState<{ x: number; y: number } | null>(null);
  const [dragRect, setDragRect] = useState<ScreenHitRect | null>(null);

  const [targets, setTargets] = useState<PointerTargets | null>(null);
  const [server, setServer] = useState<string | null>(null);
  const [orgId, setOrgId] = useState<string | null>(null);
  const [agentId, setAgentId] = useState<string | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);

  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const [channelId, setChannelId] = useState<string | null>(null);
  const [sinceIso, setSinceIso] = useState<string | null>(null);
  const [messages, setMessages] = useState<PointerMessage[]>([]);
  const [working, setWorking] = useState(false);
  const [statusText, setStatusText] = useState<string | null>(null);

  const inputRef = useRef<HTMLInputElement | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const justLockedRef = useRef(false);

  const loadTargets = useCallback(() => {
    void host
      .pointerTargets()
      .then((res) => {
        setTargets(res);
        setServer((cur) => cur ?? res.defaultServer);
        setOrgId((cur) => cur ?? res.defaultOrgId);
        setAgentId((cur) => cur ?? res.defaultAgentId);
      })
      .catch(() => {});
  }, [host]);

  useEffect(() => {
    loadTargets();
  }, [loadTargets]);

  useEffect(() => {
    return host.onPointerOpen((payload: PointerOpenPayload) => {
      setError(null);
      setPickerOpen(false);
      setDragStart(null);
      setDragRect(null);
      setCursor(payload.cursor);
      setHovered(null);
      setLocked(null);
      setChannelId(null);
      setSinceIso(null);
      setMessages([]);
      setWorking(false);
      setStatusText(null);
      setDraft("");
      setPhase(payload.mode === "quick" ? "composer" : "pointing");
      loadTargets();
    });
  }, [host, loadTargets]);

  const closeOverlay = useCallback(() => {
    setPickerOpen(false);
    void host.pointerHide().catch(() => {});
  }, [host]);

  const allAgentOptions = useMemo(() => {
    if (!targets) return [];
    return targets.workspaces.flatMap((ws) => ws.agents.map((ag) => ({ ws, ag })));
  }, [targets]);

  const activeWorkspace: PointerWorkspace | null = useMemo(() => {
    if (!targets) return null;
    return targets.workspaces.find((w) => w.server === server && w.orgId === orgId) ?? targets.workspaces[0] ?? null;
  }, [targets, server, orgId]);

  const activeAgent: PointerAgent | null = useMemo(() => {
    if (!activeWorkspace) return null;
    return activeWorkspace.agents.find((a) => a.id === agentId) ?? activeWorkspace.agents[0] ?? null;
  }, [activeWorkspace, agentId]);

  const agentName = activeAgent?.name ?? "Doug";

  const cycleAgent = useCallback(() => {
    if (allAgentOptions.length < 2) return;
    const idx = allAgentOptions.findIndex((o) => o.ws.server === server && o.ws.orgId === orgId && o.ag.id === agentId);
    const next = allAgentOptions[(idx + 1) % allAgentOptions.length];
    if (!next) return;
    setServer(next.ws.server);
    setOrgId(next.ws.orgId);
    setAgentId(next.ag.id);
    setChannelId(null);
  }, [allAgentOptions, server, orgId, agentId]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        closeOverlay();
      } else if (e.key === "Tab" && phase === "pointing") {
        e.preventDefault();
        cycleAgent();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [closeOverlay, cycleAgent, phase]);

  useEffect(() => {
    if (phase === "composer" || phase === "chat") {
      setTimeout(() => inputRef.current?.focus(), 20);
    }
  }, [phase]);

  const scrollTrigger = `${messages.length}:${working}:${statusText ?? ""}`;
  useEffect(() => {
    if (bodyRef.current && scrollTrigger) {
      bodyRef.current.scrollTop = bodyRef.current.scrollHeight;
    }
  }, [scrollTrigger]);

  // Poll the DM channel while the floating mini-chat is open.
  useEffect(() => {
    if (phase !== "chat" || !server || !orgId || !channelId || !agentId) return;
    let active = true;
    const tick = () => {
      void host
        .pointerPoll(server, orgId, channelId, agentId, sinceIso ?? undefined)
        .then((res) => {
          if (!active) return;
          if (res.messages.length > 0) setMessages(res.messages);
          const hasAgentReply = res.messages.some((m) => m.authorType === "agent" && m.body.trim().length > 0);
          setWorking(res.working || (!hasAgentReply && sending));
          setStatusText(res.statusText);
        })
        .catch(() => {});
    };
    tick();
    const timer = setInterval(tick, working ? 650 : 2000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [host, phase, server, orgId, channelId, agentId, sinceIso, sending, working]);

  const enterPointing = () => {
    setLocked(null);
    setPickerOpen(false);
    setPhase("pointing");
    void host.pointerLocked(false).catch(() => {});
  };

  const handleMouseMove = (e: MouseEvent<HTMLDivElement>) => {
    if (phase !== "pointing") return;
    const x = Math.round(e.clientX);
    const y = Math.round(e.clientY);
    setCursor({ x, y });

    if (dragStart) {
      const rx = Math.min(dragStart.x, x);
      const ry = Math.min(dragStart.y, y);
      const rw = Math.abs(x - dragStart.x);
      const rh = Math.abs(y - dragStart.y);
      if (rw >= 10 && rh >= 10) {
        setDragRect({ x: rx, y: ry, width: rw, height: rh });
      }
      return;
    }

    if (host.fake) {
      const match = DEMO_ELEMENTS.find(
        (d) =>
          x >= d.hit.rect.x &&
          x <= d.hit.rect.x + d.hit.rect.width &&
          y >= d.hit.rect.y &&
          y <= d.hit.rect.y + d.hit.rect.height,
      );
      setHovered(match?.hit ?? null);
      return;
    }

    void host
      .pointerHit(x, y)
      .then((hit) => setHovered(hit))
      .catch(() => {});
  };

  const handleMouseDown = (e: MouseEvent<HTMLDivElement>) => {
    if (phase !== "pointing" || e.button !== 0) return;
    setDragStart({ x: Math.round(e.clientX), y: Math.round(e.clientY) });
    setDragRect(null);
  };

  const handleMouseUp = (e: MouseEvent<HTMLDivElement>) => {
    if (phase !== "pointing" || e.button !== 0) return;
    const start = dragStart;
    setDragStart(null);
    if (dragRect && dragRect.width >= 16 && dragRect.height >= 16) {
      const regionHit: ScreenHitTarget = hovered
        ? { ...hovered, rect: dragRect }
        : { app: "Screen", label: pt ? "Área selecionada" : "Selected area", rect: dragRect };
      justLockedRef.current = true;
      setLocked(regionHit);
      setDragRect(null);
      setPhase("composer");
      void host.pointerLocked(true).catch(() => {});
      return;
    }
    setDragRect(null);
    if (hovered) {
      justLockedRef.current = true;
      setLocked(hovered);
      setPhase("composer");
      void host.pointerLocked(true).catch(() => {});
      return;
    }
    if (start) {
      justLockedRef.current = true;
      setLocked(null);
      setPhase("composer");
      void host.pointerLocked(true).catch(() => {});
    }
  };

  const handleBackdropClick = (e: MouseEvent<HTMLDivElement>) => {
    if (justLockedRef.current) {
      justLockedRef.current = false;
      return;
    }
    if (phase === "pointing") return;
    if (e.target === e.currentTarget) closeOverlay();
  };

  const handleSubmit = async (overrideText?: string) => {
    const text = (overrideText ?? draft).trim();
    if (!text || sending) return;
    const ws = activeWorkspace;
    const ag = activeAgent;
    if (!ws || !ag) {
      setError(pt ? "Conecte-se a um workspace no DougBot para enviar." : "Sign in to a DougBot workspace to send.");
      return;
    }
    setError(null);
    setPickerOpen(false);
    setSending(true);
    setDraft("");

    const startedAt = sinceIso ?? new Date(Date.now() - 2000).toISOString();
    if (!sinceIso) setSinceIso(startedAt);
    const optimistic: PointerMessage = {
      id: `local-${Date.now()}`,
      authorType: "person",
      authorId: "me",
      authorName: "",
      body: text,
      createdAt: new Date().toISOString(),
      screen: locked ? { app: locked.app, label: locked.label, text: locked.text } : null,
    };
    setMessages((prev) => [...prev, optimistic]);
    setWorking(true);
    setStatusText(null);
    setPhase("chat");

    try {
      const res = await host.pointerAsk({
        server: ws.server,
        orgId: ws.orgId,
        agentId: ag.id,
        channelId,
        text,
        screen: locked,
        captureRect: locked?.rect ?? null,
      });
      setChannelId(res.channelId);
      setServer(res.server);
      setOrgId(res.orgId);
      setAgentId(res.agentId);
      setLocked(null);
    } catch (err) {
      setWorking(false);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSending(false);
    }
  };

  const renderAgentMenu = (centered: boolean) => {
    if (!pickerOpen || allAgentOptions.length === 0) return null;
    return (
      <div className={`pt-menu${centered ? " pt-menu--center" : ""}`} role="listbox">
        {allAgentOptions.map(({ ws, ag }) => {
          const selected = ws.server === server && ws.orgId === orgId && ag.id === agentId;
          return (
            <button
              key={`${ws.server}:${ws.orgId}:${ag.id}`}
              type="button"
              role="option"
              aria-selected={selected}
              className="pt-menu__item"
              onClick={() => {
                setServer(ws.server);
                setOrgId(ws.orgId);
                setAgentId(ag.id);
                setChannelId(null);
                if (phase === "chat") {
                  setMessages([]);
                  setSinceIso(null);
                }
                setPickerOpen(false);
                setTimeout(() => inputRef.current?.focus(), 20);
              }}
            >
              <span className="pt-menu__who">
                <span className="pt-menu__name">{ag.name}</span>
                <span className="pt-menu__handle">@{ag.handle}</span>
              </span>
              <span className="pt-menu__org">{ws.orgName}</span>
            </button>
          );
        })}
      </div>
    );
  };

  const activeHighlight = dragRect ?? (phase === "pointing" ? hovered?.rect : locked?.rect) ?? null;
  const activeTarget = phase === "pointing" ? hovered : locked;
  const vw = typeof window !== "undefined" ? window.innerWidth : 1280;
  const vh = typeof window !== "undefined" ? window.innerHeight : 800;

  const chipBelow = activeHighlight !== null && activeHighlight.y < 42;
  const chipPos = activeHighlight
    ? {
        left: Math.round(clamp(activeHighlight.x, MARGIN, vw - 260)),
        top: Math.round(chipBelow ? activeHighlight.y + activeHighlight.height + 8 : activeHighlight.y - 36),
      }
    : null;

  const anchor = anchorPosition(
    locked?.rect
      ? {
          ...locked.rect,
          height: locked.rect.height + (chipBelow && phase === "composer" ? 38 : 0),
        }
      : null,
    vw,
    vh,
    phase === "chat" ? CARD_WIDTH : PILL_WIDTH,
    phase === "chat" ? CARD_HEIGHT : PILL_HEIGHT,
  );

  const holdKeyLabel = isMacPlatform ? "⌥ direita" : "Alt direita";

  return (
    <div
      role="application"
      aria-label="DougBot Screen Pointer"
      className={`pt-root${phase === "pointing" ? " pt-root--pointing" : ""}`}
      onMouseMove={handleMouseMove}
      onMouseDown={handleMouseDown}
      onMouseUp={handleMouseUp}
      onClick={handleBackdropClick}
      onKeyDown={(e) => {
        if (e.key === "Escape") closeOverlay();
      }}
    >
      {/* Simulated desktop elements in browser dev harness (?window=pointer) */}
      {host.fake && (
        <div className="pt-demo-bg" aria-hidden="true">
          {DEMO_ELEMENTS.map((item) => (
            <div key={item.id} className="pt-demo-card">
              <h4>{item.hit.app}</h4>
              <p>{item.hit.text}</p>
            </div>
          ))}
        </div>
      )}

      {/* Green highlight box */}
      {activeHighlight && (
        <div
          className={`pt-highlight${dragRect ? " pt-highlight--drag" : ""}`}
          style={{
            left: activeHighlight.x,
            top: activeHighlight.y,
            width: activeHighlight.width,
            height: activeHighlight.height,
          }}
        />
      )}

      {/* Floating context chip above/below the highlight box */}
      {activeTarget && chipPos && phase !== "chat" && (
        <section
          aria-label={activeTarget.app}
          className={`pt-chip${phase === "pointing" ? " pt-chip--passive" : ""}`}
          style={{ left: chipPos.left, top: chipPos.top }}
          onClick={(e) => e.stopPropagation()}
          onKeyDown={(e) => e.stopPropagation()}
        >
          <span className="pt-app-badge" style={{ background: appBadgeColor(activeTarget.app) }}>
            {appInitial(activeTarget.app)}
          </span>
          <span className="pt-chip__app">{activeTarget.app}</span>
          {snippetOf(activeTarget) && (
            <>
              <span className="pt-chip__sep" aria-hidden="true" />
              <span className="pt-chip__text">{snippetOf(activeTarget)}</span>
            </>
          )}
          {phase === "composer" && (
            <button
              type="button"
              className="pt-chip__clear"
              aria-label={pt ? "Remover seleção" : "Clear selection"}
              onClick={() => setLocked(null)}
            >
              ×
            </button>
          )}
        </section>
      )}

      {/* Custom crisp green cursor arrow + Doug pill while pointing */}
      {phase === "pointing" && (
        <>
          <div className="pt-cursor" style={{ left: cursor.x, top: cursor.y }}>
            <svg
              aria-hidden="true"
              className="pt-cursor__arrow"
              width="22"
              height="22"
              viewBox="0 0 24 24"
              fill="#22c55e"
              stroke="#ffffff"
              strokeWidth="1.8"
              strokeLinejoin="round"
            >
              <path d="M4 3l14 9-6.2 1.8L9 20 4 3z" />
            </svg>
            <span className="pt-cursor__pill">
              <DougLogoImage size={14} className="pt-cursor-logo" />
              <span>{agentName}</span>
            </span>
          </div>
          <div className="pt-hint">
            <span className="pt-hint__dot" />
            <span>{pt ? "Clique ou arraste para marcar" : "Click or drag to select"}</span>
            <kbd className="pt-kbd">Tab</kbd>
            <span>{pt ? "troca agente" : "switch agent"}</span>
            <kbd className="pt-kbd">{holdKeyLabel}</kbd>
            <kbd className="pt-kbd">Esc</kbd>
          </div>
        </>
      )}

      {/* Floating composer pill with 1-click agent switcher */}
      {phase === "composer" && (
        <div
          role="dialog"
          aria-label={agentName}
          className="pt-pill-wrap"
          style={{ left: anchor.left, top: anchor.top }}
          onClick={(e) => e.stopPropagation()}
          onKeyDown={(e) => e.stopPropagation()}
        >
          <div className="pt-pill">
            <button
              type="button"
              className="pt-agent-pill"
              aria-expanded={pickerOpen}
              title={pt ? "Trocar agente" : "Switch agent"}
              onClick={() => setPickerOpen((v) => !v)}
            >
              <span className="pt-agent-pill__avatar">
                <DougLogoImage size={18} />
              </span>
              <span>{agentName}</span>
              <svg
                aria-hidden="true"
                className="pt-agent-pill__chev"
                width="13"
                height="13"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.4"
              >
                <path d="M6 9l6 6 6-6" />
              </svg>
            </button>

            <input
              ref={inputRef}
              className="pt-input"
              type="text"
              value={draft}
              placeholder={
                locked
                  ? pt
                    ? `Pergunte ao ${agentName} sobre isso...`
                    : `Ask ${agentName} about this...`
                  : pt
                    ? `Mensagem para ${agentName}...`
                    : `Message ${agentName}...`
              }
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  void handleSubmit();
                }
              }}
            />

            <button
              type="button"
              className="pt-icon-btn"
              title={pt ? "Apontar outro elemento" : "Point at screen"}
              aria-label={pt ? "Apontar na tela" : "Point at screen"}
              onClick={enterPointing}
            >
              <svg
                aria-hidden="true"
                width="16"
                height="16"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
              >
                <path d="M5 3l14 9-6.5 1.5L10 20 5 3z" />
              </svg>
            </button>

            <button
              type="button"
              className="pt-send-btn"
              disabled={!draft.trim() || sending}
              aria-label={pt ? "Enviar" : "Send"}
              onClick={() => void handleSubmit()}
            >
              <svg
                aria-hidden="true"
                width="15"
                height="15"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.5"
              >
                <path d="M12 19V5M5 12l7-7 7 7" />
              </svg>
            </button>
          </div>
          {renderAgentMenu(false)}
          {locked && !draft.trim() && !pickerOpen && (
            <div className="pt-quick-row">
              {(pt
                ? ["Resumir", "O que mudou?", "Explicar", "Responder"]
                : ["Summarize", "What changed?", "Explain", "Draft reply"]
              ).map((prompt) => (
                <button key={prompt} type="button" className="pt-quick-chip" onClick={() => void handleSubmit(prompt)}>
                  {prompt}
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Expanded inline floating mini-chat card */}
      {phase === "chat" && (
        <div
          role="dialog"
          aria-label={agentName}
          className="pt-card"
          style={{ left: anchor.left, top: anchor.top }}
          onClick={(e) => e.stopPropagation()}
          onKeyDown={(e) => e.stopPropagation()}
        >
          <div className="pt-card__head">
            <button type="button" className="pt-icon-btn" aria-label={pt ? "Fechar" : "Close"} onClick={closeOverlay}>
              <svg
                aria-hidden="true"
                width="15"
                height="15"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.2"
              >
                <path d="M18 6L6 18M6 6l12 12" />
              </svg>
            </button>

            <button
              type="button"
              className="pt-agent-pill"
              onClick={() => setPickerOpen((v) => !v)}
              aria-expanded={pickerOpen}
            >
              <span className="pt-agent-pill__avatar">
                <DougLogoImage size={18} />
              </span>
              <span>{agentName}</span>
              <svg
                aria-hidden="true"
                className="pt-agent-pill__chev"
                width="13"
                height="13"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.4"
              >
                <path d="M6 9l6 6 6-6" />
              </svg>
            </button>

            <button
              type="button"
              className="pt-icon-btn"
              title={pt ? "Abrir conversa no DougBot" : "Open conversation in DougBot"}
              aria-label={pt ? "Abrir conversa no DougBot" : "Open conversation in DougBot"}
              onClick={() => {
                if (server && orgId) {
                  void host.pointerOpenChat(server, orgId, agentId, channelId).catch(() => {});
                }
              }}
            >
              <svg
                aria-hidden="true"
                width="15"
                height="15"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
              >
                <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
                <polyline points="15 3 21 3 21 9" />
                <line x1="10" y1="14" x2="21" y2="3" />
              </svg>
            </button>
          </div>

          {renderAgentMenu(true)}

          <div className="pt-card__body" ref={bodyRef}>
            {messages.map((m) => (
              <div key={m.id} className={`pt-row pt-row--${m.authorType === "person" ? "user" : "agent"}`}>
                {m.authorType === "person" && m.screen && (
                  <span
                    className="pt-app-badge"
                    title={`${m.screen.app}${m.screen.label ? `: ${m.screen.label}` : ""}`}
                    style={{ background: appBadgeColor(m.screen.app) }}
                  >
                    {appInitial(m.screen.app)}
                  </span>
                )}
                <div className={`pt-bubble pt-bubble--${m.authorType === "person" ? "user" : "agent"}`}>
                  {m.authorType === "person" ? m.body : renderReplyMarkdown(m.body)}
                </div>
                {m.authorType === "agent" && m.body.trim() && (
                  <button
                    type="button"
                    className="pt-copy-btn"
                    onClick={() => {
                      void navigator.clipboard?.writeText(m.body).catch(() => {});
                      setCopiedId(m.id);
                      setTimeout(() => setCopiedId((cur) => (cur === m.id ? null : cur)), 1400);
                    }}
                  >
                    {copiedId === m.id ? (pt ? "Copiado ✓" : "Copied ✓") : pt ? "Copiar" : "Copy"}
                  </button>
                )}
              </div>
            ))}

            {working && (
              <div className="pt-working">
                <span className="pt-dots" aria-hidden="true">
                  <span />
                  <span />
                  <span />
                </span>
                <span>{statusText || (pt ? "Analisando..." : "Digging around...")}</span>
              </div>
            )}

            {error && <div className="pt-error">{error}</div>}
          </div>

          <div className="pt-card__foot">
            <div className="pt-card__dock">
              <button
                type="button"
                className="pt-icon-btn"
                title={pt ? "Apontar outro elemento" : "Point at another element"}
                aria-label={pt ? "Apontar outro elemento" : "Point at another element"}
                onClick={enterPointing}
              >
                <svg
                  aria-hidden="true"
                  width="16"
                  height="16"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                >
                  <path d="M5 3l14 9-6.5 1.5L10 20 5 3z" />
                </svg>
              </button>
              <input
                ref={inputRef}
                className="pt-input"
                type="text"
                value={draft}
                placeholder={pt ? `Mensagem para ${agentName}...` : `Message ${agentName}...`}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    void handleSubmit();
                  }
                }}
              />
              <button
                type="button"
                className="pt-send-btn"
                disabled={!draft.trim() || sending}
                aria-label={pt ? "Enviar" : "Send"}
                onClick={() => void handleSubmit()}
              >
                <svg
                  aria-hidden="true"
                  width="15"
                  height="15"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.5"
                >
                  <path d="M12 19V5M5 12l7-7 7 7" />
                </svg>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
