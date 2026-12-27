import { type Mission, socketUrl } from "@dougbot/client";
import { Button, EmptyState } from "@dougbot/ui";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import { useContext, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/components/org-context";
import { SocketFactoryContext } from "@/realtime/context";
import "@xterm/xterm/css/xterm.css";

/** `STREAM_CLOSE.forbidden` and `refused` (`machine-protocol.ts`): this person, or this computer, doesn't. */
const REFUSED: readonly number[] = [4403, 4502];

/** A folder's path, whole, for the shell. */
const quoted = (path: string) => `'${path.replaceAll("'", "'\\''")}'`;

/**
 * A terminal on the mission's computer, in its branch's folder (docs/adr/doug-0217-dev-area.md), over the agents'
 * terminal (ADR 0058): the same socket, the same people allowed, the same audit line.
 */
export function DevTerminal({ mission: m, dir, shown }: { mission: Mission; dir: string | null; shown: boolean }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const createSocket = useContext(SocketFactoryContext);
  const box = useRef<HTMLDivElement>(null);
  const fit = useRef<(() => void) | null>(null);
  const [round, setRound] = useState(0);
  const [ended, setEnded] = useState<"closed" | "refused" | null>(null);
  const [broke, setBroke] = useState<Error | null>(null);
  // Where it opens is settled as it opens: the folder read again mustn't start another one.
  const folder = useRef(dir);
  useEffect(() => {
    folder.current = dir;
  }, [dir]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: `round` opens it again
  useEffect(() => {
    const el = box.current;
    if (!el || ended) return;
    const ink = getComputedStyle(el);
    const term = new Terminal({
      allowTransparency: true,
      cursorBlink: true,
      fontFamily: ink.fontFamily,
      fontSize: 13,
      lineHeight: 1.3,
      scrollback: 5_000,
      theme: {
        background: "rgba(0, 0, 0, 0)",
        foreground: ink.color,
        cursor: ink.caretColor === "auto" ? ink.color : ink.caretColor,
        selectionBackground: "rgba(128, 160, 96, 0.35)",
      },
    });
    const fitting = new FitAddon();
    term.loadAddon(fitting);
    term.open(el);
    fitting.fit();
    let socket: WebSocket;
    try {
      const size = { cols: term.cols, rows: term.rows };
      const url = socketUrl(window.location.origin, "/api/terminal", { orgId: org.id, agentId: m.agentId, ...size });
      socket = createSocket(url) as unknown as WebSocket;
    } catch (error) {
      term.dispose();
      setBroke(error instanceof Error ? error : new Error(String(error)));
      return;
    }
    socket.binaryType = "arraybuffer";
    const bytes = new TextEncoder();
    const send = (text: string) => socket.readyState === 1 && socket.send(bytes.encode(text));
    let placed = false;
    socket.onmessage = (e: MessageEvent) => {
      if (typeof e.data === "string") return;
      term.write(new Uint8Array(e.data as ArrayBuffer));
      // Its first bytes are the prompt: the shell listens, and the branch's folder is where the work is.
      if (placed) return;
      placed = true;
      if (folder.current) send(`cd ${quoted(folder.current)}\r`);
    };
    socket.onclose = (e: CloseEvent) => setEnded(REFUSED.includes(e.code) ? "refused" : "closed");
    const typed = term.onData(send);
    const sized = term.onResize(({ cols, rows }) => {
      if (socket.readyState === 1) socket.send(JSON.stringify({ type: "resize", cols, rows }));
    });
    const refit = () => {
      // Hidden it measures zero: the size it had stays.
      if (el.clientWidth > 0 && el.clientHeight > 0) fitting.fit();
    };
    fit.current = refit;
    const watch = new ResizeObserver(refit);
    watch.observe(el);
    term.focus();
    return () => {
      watch.disconnect();
      typed.dispose();
      sized.dispose();
      socket.onclose = null;
      socket.onmessage = null;
      socket.close();
      term.dispose();
      fit.current = null;
    };
  }, [round, org.id, m.agentId, createSocket]);

  useEffect(() => {
    if (shown) fit.current?.();
  }, [shown]);

  // For the boundary around it, which says so and offers it again.
  if (broke) throw broke;
  if (ended) {
    return (
      <EmptyState
        size="panel"
        icon="computerLinux"
        title={t(ended === "refused" ? "devArea.terminalRefused" : "devArea.terminalEnded")}
        actions={
          ended === "closed" && (
            <Button
              onClick={() => {
                setEnded(null);
                setRound((r) => r + 1);
              }}
            >
              {t("devArea.terminalOpen")}
            </Button>
          )
        }
      >
        {ended === "closed" ? t("devArea.terminalText", { computer: m.machine?.name ?? "" }) : undefined}
      </EmptyState>
    );
  }
  return <div ref={box} className="dev-term__box" />;
}
