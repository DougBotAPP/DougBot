import { useCatalog, useKeepBlock } from "@dougbot/client";
import { DRAFT_SETTLE_MS } from "@dougbot/client/lib/blocks";
import { PAGE_SANDBOX } from "@dougbot/client/lib/isolated-page";
import {
  createMcpAppBridge,
  MCP_APP_START_HEIGHT,
  type McpAppEvent,
  type McpAppHost,
  mcpAppPage,
  mcpAppStarted,
} from "@dougbot/client/lib/mcp-apps";
import { Button, Menu, MenuItem } from "@dougbot/ui";
import type { McpAppInfo } from "@dougbot/ui/mcp-apps";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useArtifactViewer } from "@/components/artifacts/ArtifactViewer";
import { usePageUrl } from "@/components/artifacts/HtmlFrame";
import { ConnectorIcon } from "@/components/ConnectorCatalog";
import { useChannelActions } from "@/components/channel-actions";
import { useOrg } from "@/components/org-context";
import { useDarkTheme } from "@/lib/grow";
import { useToast } from "@/lib/toast";
import { useNearScreen } from "./near-screen";
import "./blocks.css";

/** How tall each view was last, so a frame that comes back never moves the conversation. */
const heights = new Map<string, number>();
/** Between two messages of a page that go straight into the box: the rest wait under the view. */
const INSERT_GAP_MS = 1000;

type Proposal = { type: "message"; text: string; at: number } | { type: "link"; url: string; at: number };

/**
 * The person is acting inside this frame now: it has the focus and the browser saw their click or key a moment ago
 * (activation reaches the frames above). A page that speaks on its own has neither.
 */
function actingIn(frame: HTMLIFrameElement | null) {
  return Boolean(frame) && document.activeElement === frame && navigator.userActivation?.isActive === true;
}

/**
 * The running page in its sandbox, and our side of its bridge. Mounted only while it runs: a frame that comes back
 * starts a new page and a new conversation with it.
 */
function McpAppFrame({
  html,
  app,
  height,
  onEvent,
  onUsed,
}: {
  html: string;
  app: McpAppInfo;
  height: number;
  onEvent: (e: McpAppEvent) => void;
  onUsed: () => void;
}) {
  const { t, i18n } = useTranslation();
  const dark = useDarkTheme();
  const theme = dark ? "dark" : "light";
  const frame = useRef<HTMLIFrameElement>(null);
  const [ready, setReady] = useState(false);
  const hostRef = useRef<() => McpAppHost>(null as never);
  hostRef.current = () => ({
    theme,
    locale: i18n.language,
    width: frame.current?.clientWidth,
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  });
  const handlers = useRef({ onEvent, onUsed });
  handlers.current = { onEvent, onUsed };

  // Built once per view: a new theme is told to the running page, and a rebuild would lose what the person set.
  // biome-ignore lint/correctness/useExhaustiveDependencies: see above
  const page = useMemo(() => mcpAppPage(html, theme), [html]);
  const { url, failed } = usePageUrl(page, ready);

  // A page loaded again talks from the start.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `app` is the same call whenever its page is
  const bridge = useMemo(() => createMcpAppBridge(app, () => hostRef.current()), [url]);

  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      const target = frame.current?.contentWindow;
      if (!target || e.source !== target) return;
      if (mcpAppStarted(e.data)) {
        setReady(true);
        return;
      }
      const reaction = bridge.receive(e.data);
      // The frame's origin is opaque: "*" is the only name it has.
      for (const message of reaction.send) target.postMessage(message, "*");
      if (reaction.event) handlers.current.onEvent(reaction.event);
    };
    // Focus moving into the frame is the person starting to use it.
    const onBlur = () => {
      if (document.activeElement && document.activeElement === frame.current) handlers.current.onUsed();
    };
    window.addEventListener("message", onMessage);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("message", onMessage);
      window.removeEventListener("blur", onBlur);
    };
  }, [bridge]);

  useEffect(() => {
    const message = bridge.contextChanged({ theme });
    if (message) frame.current?.contentWindow?.postMessage(message, "*");
  }, [bridge, theme]);

  useEffect(() => {
    const el = frame.current;
    if (!el || !url || typeof ResizeObserver !== "function") return;
    let width = el.clientWidth;
    const observer = new ResizeObserver(() => {
      if (el.clientWidth === width || el.clientWidth === 0) return;
      width = el.clientWidth;
      const message = bridge.contextChanged({ width });
      if (message) el.contentWindow?.postMessage(message, "*");
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [bridge, url]);

  if (failed) {
    return (
      <div className="mcp-app__failed">
        <b>{t("blocks.app.failedTitle")}</b>
        <small>{t("blocks.app.failedBody")}</small>
        {app.result.content.length > 0 && <pre>{app.result.content.map((c) => c.text).join("\n")}</pre>}
      </div>
    );
  }
  if (!url) return <div className="live-block__room" style={{ height }} />;
  return (
    <iframe
      ref={frame}
      className="live-block__frame"
      src={url}
      title={t("blocks.app.label", { server: app.server, title: app.title })}
      sandbox={PAGE_SANDBOX}
      referrerPolicy="no-referrer"
      style={{ height }}
    />
  );
}

/** One view: its page while it is near the screen, and under it what the page asked for that only the person can do. */
export function McpAppView({
  blockKey,
  html,
  app,
  big = false,
  hidden = false,
}: {
  blockKey: string;
  html: string;
  app: McpAppInfo;
  big?: boolean;
  /** Folded under its card's head. */
  hidden?: boolean;
}) {
  const { t } = useTranslation();
  const actions = useChannelActions();
  const toast = useToast();
  // Watched on a box that is never hidden: a folded view still counts as near the screen, so its page stays.
  const { ref, near } = useNearScreen<HTMLDivElement>();
  /** The person used the page: it stays running when it scrolls away, so what they did in it stays. */
  const [used, setUsed] = useState(false);
  const [height, setHeight] = useState(heights.get(blockKey) ?? MCP_APP_START_HEIGHT);
  const [proposal, setProposal] = useState<Proposal | null>(null);
  const inserted = useRef(0);
  const body = useRef<HTMLDivElement>(null);

  const onEvent = (event: McpAppEvent) => {
    if (event.type === "height") {
      heights.set(blockKey, event.height);
      setHeight(event.height);
    }
    if (event.type === "link") setProposal({ type: "link", url: event.url, at: Date.now() });
    if (event.type !== "message") return;
    // Their own click in the page, where there is a box to write in: the words go into it, theirs to send.
    const frame = body.current?.querySelector("iframe") ?? null;
    if (actions?.addToComposer && actingIn(frame) && Date.now() - inserted.current > INSERT_GAP_MS) {
      inserted.current = Date.now();
      setProposal(null);
      actions.addToComposer(event.text);
      return;
    }
    setProposal({ type: "message", text: event.text, at: Date.now() });
  };

  /** A proposal that just changed needs a moment on screen: a page can't swap it under a click. */
  const settled = () => proposal !== null && Date.now() - proposal.at >= DRAFT_SETTLE_MS;
  const copy = (text: string) =>
    navigator.clipboard.writeText(text).then(
      () => toast.show(t("blocks.copied")),
      () => toast.show(t("blocks.app.copyFailed"), "error"),
    );
  const accept = () => {
    if (!proposal || !settled()) return;
    if (proposal.type === "link") window.open(proposal.url, "_blank", "noopener,noreferrer");
    else if (actions?.addToComposer) actions.addToComposer(proposal.text);
    else void copy(proposal.text);
    setProposal(null);
  };

  return (
    <div ref={ref}>
      <div ref={body} className="mcp-app__body" hidden={hidden}>
        {near || used || big ? (
          <McpAppFrame html={html} app={app} height={height} onEvent={onEvent} onUsed={() => setUsed(true)} />
        ) : (
          <div className="live-block__room" style={{ height }} />
        )}
        {proposal && (
          <div className="mcp-app__ask" role="status">
            <div className="mcp-app__line ac-actline">
              <span className="mcp-app__words">
                {proposal.type === "link"
                  ? t("blocks.app.linkAsk", { server: app.server })
                  : t("blocks.app.messageAsk", { server: app.server })}
                <b>{proposal.type === "link" ? proposal.url : proposal.text}</b>
              </span>
              <Button variant="primary" size="sm" onClick={accept}>
                {proposal.type === "link"
                  ? t("blocks.app.openLink")
                  : actions?.addToComposer
                    ? t("blocks.app.addToMessage")
                    : t("blocks.copy")}
              </Button>
            </div>
            <Button
              variant="ghost"
              size="sm"
              iconOnly
              icon="close"
              aria-label={t("blocks.app.dismiss")}
              title={t("blocks.app.dismiss")}
              onClick={() => setProposal(null)}
            />
          </div>
        )}
      </div>
    </div>
  );
}

/** A connected app's view on its message: the service's mark, the tool, and the view itself, at its whole height. */
export function McpAppCard({
  id,
  version,
  html,
  app,
  inDrive,
}: {
  id: string;
  version: number;
  html: string;
  app: McpAppInfo;
  inDrive: boolean;
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const viewer = useArtifactViewer();
  const keep = useKeepBlock(org.id, id);
  const catalog = useCatalog();
  const toast = useToast();
  const [open, setOpen] = useState(true);
  const def = catalog.data?.connectors.find((c) => c.id === app.service) ?? null;
  return (
    <section
      className="live-block mcp-app"
      aria-label={t("blocks.app.label", { server: app.server, title: app.title })}
    >
      <header className="live-block__head mcp-app__head">
        <ConnectorIcon def={def} image={app.icon} label={app.server} />
        <span className="ac-actline">
          <span className="live-block__titles">
            <b className="ac-captop">{app.title}</b>
            <small>{inDrive ? `${app.server} · ${t("blocks.inDrive")}` : app.server}</small>
          </span>
          <span className="ac-acts">
            <Button
              variant="ghost"
              size="sm"
              iconOnly
              icon={open ? "chevronUp" : "chevronDown"}
              aria-expanded={open}
              aria-label={open ? t("blocks.app.hide") : t("blocks.app.show")}
              title={open ? t("blocks.app.hide") : t("blocks.app.show")}
              onClick={() => setOpen((o) => !o)}
            />
            <Button
              variant="ghost"
              size="sm"
              iconOnly
              icon="expand"
              aria-label={t("blocks.openBig")}
              title={t("blocks.openBig")}
              onClick={() => viewer.open(id)}
            />
            <Menu
              align="end"
              label={t("blocks.more")}
              trigger={<Button variant="ghost" size="sm" iconOnly icon="more" aria-label={t("blocks.more")} />}
            >
              <MenuItem
                icon="drive"
                disabled={inDrive || keep.isPending}
                onSelect={() => keep.mutate(undefined, { onSuccess: () => toast.show(t("blocks.kept")) })}
              >
                {inDrive ? t("blocks.inDrive") : t("blocks.keep")}
              </MenuItem>
            </Menu>
          </span>
        </span>
      </header>
      {/* Folded, never unmounted: the page keeps what the person did in it. */}
      <McpAppView blockKey={`${id}@${version}`} html={html} app={app} hidden={!open} />
    </section>
  );
}
