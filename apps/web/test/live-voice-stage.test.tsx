import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import type {
  DesktopViewState,
  LiveCallStageWork,
  LiveVoiceRoom,
  RealtimeConnection,
  UserEvent,
} from "@dougbot/client";
import { ApiError } from "@dougbot/client";
import { useEffect } from "react";
import type { LiveEditorProps } from "@/components/live/editor";
import { mockForFile } from "./mock-for-file";

let desktopBehavior: {
  nextState: DesktopViewState;
  props: {
    agentId: string;
    preview?: boolean;
    wake?: boolean;
    canTakeOver?: boolean;
  }[];
  emit?: (state: DesktopViewState) => void;
} = { nextState: "live", props: [] };

await mockForFile("../src/components/desktop/DesktopView", () => ({
  DesktopView: (props: {
    agentId: string;
    preview?: boolean;
    wake?: boolean;
    canTakeOver?: boolean;
    onView?: (state: DesktopViewState) => void;
  }) => {
    desktopBehavior.props.push({
      agentId: props.agentId,
      preview: props.preview,
      wake: props.wake,
      canTakeOver: props.canTakeOver,
    });
    desktopBehavior.emit = props.onView;
    useEffect(() => {
      props.onView?.(desktopBehavior.nextState);
    }, [props.onView]);
    return <div data-testid="desktop-view-stub" data-agent={props.agentId} />;
  },
}));

function EditorStub(props: LiveEditorProps) {
  return (
    <div
      data-testid="live-editor-stub"
      data-kind={props.room.kind ?? ""}
      data-readonly={String(props.readOnly)}
      data-file={props.artifact.id}
    />
  );
}
await mockForFile("../src/components/live/spreadsheet/Spreadsheet", () => ({ Spreadsheet: EditorStub }));
await mockForFile("../src/components/live/slides/Slides", () => ({ Slides: EditorStub }));
await mockForFile("../src/components/live/canvas/Canvas", () => ({ Canvas: EditorStub }));
await mockForFile("../src/components/live/document/DocumentEditor", () => ({ DocumentEditor: EditorStub }));

const { closeAllLiveRooms } = await import("@dougbot/client/live");
const { act, cleanup, fireEvent, waitFor } = await import("@testing-library/react");
const { OpenComputerContext, OpenedComputerContext } = await import("@/components/computer/open");
const { AgentCall } = await import("@/live-voice/agent-call");
const { AgentCallBar, AgentCallStage, RoomStage } = await import("@/live-voice/LiveVoiceRuntime");
const { RoomCall } = await import("@/live-voice/room");
const { ADA_ID, createFakeApi, fakeLiveOf, ORG_ID, seedState } = await import("./fake-api");
const { renderPage, settle } = await import("./render");

afterEach(() => {
  cleanup();
  closeAllLiveRooms();
  desktopBehavior = { nextState: "live", props: [] };
});

function makeFakeRoom(initial: {
  room: LiveVoiceRoom;
  working?: Record<string, boolean>;
  onSetScreen?: (agentId: string, on: boolean) => void;
  onClearStage?: () => void;
}) {
  let state = {
    phase: "live" as const,
    error: null as unknown,
    room: initial.room,
    micOn: true,
    holder: null as string | null,
    agentVoices: {} as Record<string, "connecting" | "live" | "failed">,
    working: initial.working ?? {},
    captions: [],
  };
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const fn of listeners) fn();
  };
  const fake = {
    channelId: initial.room.channelId,
    subscribe: (fn: () => void) => {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
    getState: () => state,
    level: () => 0,
    spectrum: () => {},
    toggleMic: () => {
      state = { ...state, micOn: !state.micOn };
      notify();
    },
    give: () => {},
    leave: async () => {},
    endForAll: async () => {},
    addAgents: async () => state.room,
    removeAgent: async () => state.room,
    invite: async () => ({ invited: [], refused: [] }),
    setAgentScreen: async (agentId: string, on: boolean) => {
      initial.onSetScreen?.(agentId, on);
      const cur = state.room.screenAgentIds ?? [];
      const next = on ? (cur.includes(agentId) ? cur : [...cur, agentId]) : cur.filter((id) => id !== agentId);
      state = { ...state, room: { ...state.room, screenAgentIds: next } };
      notify();
      return state.room;
    },
    clearStage: async () => {
      initial.onClearStage?.();
      state = { ...state, room: { ...state.room, stageWork: null } };
      notify();
      return state.room;
    },
    setRoom: (patch: Partial<LiveVoiceRoom>) => {
      state = { ...state, room: { ...state.room, ...patch } };
      notify();
    },
  };
  return fake;
}

function makeFakeAgentCall(initial: {
  channelId: string;
  agentId: string;
  screenOn?: boolean;
  stageWork?: LiveCallStageWork | null;
  onSetScreen?: (on: boolean) => void;
  onClearStage?: () => void;
}) {
  let state = {
    phase: "live" as const,
    error: null as unknown,
    micOn: true,
    sessionId: "sess-1",
    screenOn: initial.screenOn ?? false,
    stageWork: initial.stageWork ?? null,
    caption: null as { who: "agent" | "me"; text: string } | null,
    captions: [],
    startedAt: Date.now() - 10_000,
  };
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const fn of listeners) fn();
  };
  return {
    channelId: initial.channelId,
    agentId: initial.agentId,
    subscribe: (fn: () => void) => {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
    getState: () => state,
    loudness: () => 0,
    spectrum: () => {},
    toggleMic: () => {
      state = { ...state, micOn: !state.micOn };
      notify();
    },
    setScreen: async (on: boolean) => {
      initial.onSetScreen?.(on);
      state = { ...state, screenOn: on };
      notify();
    },
    clearStage: async () => {
      initial.onClearStage?.();
      state = { ...state, stageWork: null };
      notify();
    },
    stop: async () => {
      state = { ...state, phase: "live" as const };
      notify();
    },
    patch: (p: Partial<typeof state>) => {
      state = { ...state, ...p };
      notify();
    },
  };
}

function baseRoom(channelId: string, meId: string, over: Partial<LiveVoiceRoom> = {}): LiveVoiceRoom {
  return {
    id: "room-1",
    channelId,
    status: "live",
    topic: null,
    hostUserId: meId,
    agentIds: [ADA_ID],
    screenAgentIds: [],
    stageWork: null,
    people: [{ userId: meId, joinedAt: new Date().toISOString() }],
    lines: [],
    startedAt: new Date().toISOString(),
    endedAt: null,
    reportMessageId: null,
    ...over,
  };
}

describe("Web live voice screen sharing, Spotlight, side chat, live-file stage, and 1:1 stage", () => {
  test("RoomCall and AgentCall track live.screen and live.stage realtime events", async () => {
    const state = seedState();
    const api = createFakeApi(state);
    const channelId = state.channels[0]?.id ?? "ch-1";
    let emitUser: ((e: UserEvent) => void) | null = null;
    const conn = {
      onUserEvent: (fn: (e: UserEvent) => void) => {
        emitUser = fn;
        return () => {
          emitUser = null;
        };
      },
      onReconnect: () => () => {},
    } as unknown as RealtimeConnection;

    const meId = state.me?.user.id ?? "u-1";
    // RoomCall reacts to live.screen and live.stage matching its roomId.
    const roomCall = new RoomCall({
      api,
      orgId: ORG_ID,
      channelId,
      me: meId,
      agents: [{ id: ADA_ID, name: "Ada", handle: "ada" }],
      connection: conn,
      language: "pt-BR",
    });
    const room = baseRoom(channelId, meId);
    // Seed state directly via internal setter for focused unit testing without browser WebRTC.
    (roomCall as unknown as { state: { room: LiveVoiceRoom | null } }).state.room = room;
    const handleRoomEvent = (roomCall as unknown as { onEvent: (e: Record<string, unknown>) => void }).onEvent.bind(
      roomCall,
    );
    handleRoomEvent({ type: "live.screen", roomId: room.id, agentId: ADA_ID, on: true });
    expect(roomCall.getState().room?.screenAgentIds).toEqual([ADA_ID]);
    handleRoomEvent({
      type: "live.stage",
      roomId: room.id,
      work: { agentId: ADA_ID, fileId: "file-1", kind: "spreadsheet" },
    });
    expect(roomCall.getState().room?.stageWork).toEqual({
      agentId: ADA_ID,
      fileId: "file-1",
      kind: "spreadsheet",
    });
    handleRoomEvent({ type: "live.screen", roomId: room.id, agentId: ADA_ID, on: false });
    expect(roomCall.getState().room?.screenAgentIds).toEqual([]);
    handleRoomEvent({ type: "live.stage", roomId: room.id, work: null });
    expect(roomCall.getState().room?.stageWork).toBeNull();

    // AgentCall reacts to live.screen and live.stage matching its sessionId.
    const agentCall = new AgentCall({
      api,
      orgId: ORG_ID,
      agentId: ADA_ID,
      channelId,
      language: "pt-BR",
      connection: conn,
    });
    (agentCall as unknown as { state: { sessionId: string | null } }).state.sessionId = "sess-42";
    const handleSessionEvent = (agentCall as unknown as { onEvent: (e: Record<string, unknown>) => void }).onEvent.bind(
      agentCall,
    );
    handleSessionEvent({ type: "live.screen", sessionId: "sess-42", agentId: ADA_ID, on: true });
    expect(agentCall.getState().screenOn).toBe(true);
    handleSessionEvent({
      type: "live.stage",
      sessionId: "sess-42",
      work: { agentId: ADA_ID, fileId: "file-9", kind: "slides" },
    });
    expect(agentCall.getState().stageWork).toEqual({ agentId: ADA_ID, fileId: "file-9", kind: "slides" });
    // Unrelated session events are ignored.
    handleSessionEvent({ type: "live.screen", sessionId: "other-sess", agentId: ADA_ID, on: false });
    expect(agentCall.getState().screenOn).toBe(true);
    expect(emitUser).toBeNull();
  });

  test("RoomStage mounts watch-only AgentScreen, enters Spotlight, opens computer, and falls back on unavailable", async () => {
    const state = seedState();
    const api = createFakeApi(state);
    const channelId = state.channels[0]?.id ?? "ch-1";
    const screenToggles: [string, boolean][] = [];
    const openedComputers: string[] = [];
    let minimized = false;

    const fakeCall = makeFakeRoom({
      room: baseRoom(channelId, state.me?.user.id ?? "u-1"),
      onSetScreen: (id, on) => screenToggles.push([id, on]),
    });

    await renderPage(
      <OpenComputerContext.Provider value={(id) => openedComputers.push(id)}>
        <OpenedComputerContext.Provider value={null}>
          <RoomStage
            call={fakeCall as unknown as InstanceType<typeof RoomCall>}
            title="#geral"
            minimized={false}
            onMinimize={(v) => {
              minimized = v;
            }}
            onClose={() => {}}
          />
        </OpenedComputerContext.Provider>
      </OpenComputerContext.Provider>,
      { api, org: true },
    );

    // No DesktopView mounted until screen sharing turns on.
    expect(document.querySelector('[data-testid="desktop-view-stub"]')).toBeNull();

    // Clicking "Mostrar tela" toggles screen sharing on via RoomCall.setAgentScreen.
    const showBtn = document.querySelector('button[aria-label="Mostrar tela"]') as HTMLButtonElement;
    expect(showBtn).not.toBeNull();
    await act(async () => {
      fireEvent.click(showBtn);
    });
    expect(screenToggles).toEqual([[ADA_ID, true]]);

    // Lazy AgentScreen mounts with preview=true, wake=true, canTakeOver=false.
    await waitFor(() => {
      expect(document.querySelector('[data-testid="desktop-view-stub"]')).not.toBeNull();
    });
    expect(desktopBehavior.props[0]).toEqual({
      agentId: ADA_ID,
      preview: true,
      wake: true,
      canTakeOver: false,
    });

    // Clicking "Modo foco" promotes the screen to Spotlight with "Abrir computador".
    const spotlightBtn = document.querySelector('button[aria-label="Modo foco"]') as HTMLButtonElement;
    expect(spotlightBtn).not.toBeNull();
    await act(async () => {
      fireEvent.click(spotlightBtn);
    });
    await waitFor(() => {
      expect(document.querySelector(".lv-screen-spot")).not.toBeNull();
    });

    // Clicking "Abrir computador" minimizes the call stage and calls openComputer(agentId).
    const openCompBtn = Array.from(document.querySelectorAll(".lv-screen-spot button")).find((b) =>
      b.textContent?.includes("Abrir computador"),
    ) as HTMLButtonElement;
    expect(openCompBtn).not.toBeNull();
    await act(async () => {
      fireEvent.click(openCompBtn);
    });
    expect(minimized).toBe(true);
    expect(openedComputers).toEqual([ADA_ID]);

    // If screen reports forbidden, fallback status text appears instead of broken screen.
    await act(async () => {
      desktopBehavior.emit?.("forbidden");
    });
    expect(document.querySelector(".lv-screen-spot__status")?.textContent).toBe("Tela indisponível");
  });

  test("CallWorkView renders read-only live file in Spotlight, switches with screen, and hides 403 private files", async () => {
    const state = seedState();
    const api = createFakeApi(state);
    const live = fakeLiveOf.get(api);
    if (!live) throw new Error("missing fake live server");
    const sheet = await live.addFile(ORG_ID, { kind: "spreadsheet", title: "Planilha Play" });
    const channelId = state.channels[0]?.id ?? "ch-1";
    let minimized = false;

    const fakeCall = makeFakeRoom({
      room: baseRoom(channelId, state.me?.user.id ?? "u-1", {
        screenAgentIds: [ADA_ID],
        stageWork: { agentId: ADA_ID, fileId: sheet.id, kind: "spreadsheet" },
      }),
    });

    const page = await renderPage(
      <RoomStage
        call={fakeCall as unknown as InstanceType<typeof RoomCall>}
        title="#geral"
        minimized={false}
        onMinimize={(v) => {
          minimized = v;
        }}
        onClose={() => {}}
      />,
      { api, org: true },
    );
    await live.server.settle();
    await settle(4);

    // Spreadsheet mounts in read-only mode inside CallWorkView.
    await waitFor(() => {
      const ed = document.querySelector('[data-testid="live-editor-stub"]');
      expect(ed).not.toBeNull();
      expect(ed?.getAttribute("data-readonly")).toBe("true");
      expect(ed?.getAttribute("data-file")).toBe(sheet.id);
    });
    expect(document.querySelector(".lv-work__title")?.textContent).toBe("Planilha Play");

    // Because both a live file and an agent screen are active, the Arquivo / Tela switcher flips between them.
    const screenTab = Array.from(document.querySelectorAll(".lv-switch__btn")).find(
      (b) => b.textContent === "Tela",
    ) as HTMLButtonElement;
    expect(screenTab).not.toBeNull();
    await act(async () => {
      fireEvent.click(screenTab);
    });
    await waitFor(() => {
      expect(document.querySelector(".lv-screen-spot")).not.toBeNull();
    });

    // Flipping back to Arquivo and clicking "Abrir arquivo" minimizes and navigates to Drive live page.
    const fileTab = Array.from(document.querySelectorAll(".lv-switch__btn")).find(
      (b) => b.textContent === "Arquivo",
    ) as HTMLButtonElement;
    await act(async () => {
      fireEvent.click(fileTab);
    });
    await waitFor(() => {
      expect(document.querySelector(".lv-work")).not.toBeNull();
    });
    const openFileBtn = Array.from(document.querySelectorAll(".lv-work button")).find((b) =>
      b.textContent?.includes("Abrir arquivo"),
    ) as HTMLButtonElement;
    await act(async () => {
      fireEvent.click(openFileBtn);
    });
    expect(minimized).toBe(true);
    expect(page.router.state.location.pathname).toContain(`/drive/${sheet.id}`);

    // Private 403 artifact: stageWork hides silently without rendering CallWorkView.
    const origGet = api.artifacts.get;
    api.artifacts.get = async (orgId, id) => {
      if (id === "private-file") throw new ApiError(403, "forbidden", "Forbidden");
      return origGet(orgId, id);
    };
    await act(async () => {
      fakeCall.setRoom({
        screenAgentIds: [],
        stageWork: { agentId: ADA_ID, fileId: "private-file", kind: "spreadsheet" },
      });
    });
    await settle(4);
    expect(document.querySelector(".lv-work")).toBeNull();
    expect(document.querySelector(".lv-grid")).not.toBeNull();
  });

  test("1:1 AgentCallStage opens full stage with side chat and screen toggle, and minimizes to AgentCallBar", async () => {
    const state = seedState();
    const api = createFakeApi(state);
    const channelId = state.channels[0]?.id ?? "ch-1";
    const toggles: boolean[] = [];
    let minimized = false;
    let expanded = false;

    const fakeCall = makeFakeAgentCall({
      channelId,
      agentId: ADA_ID,
      onSetScreen: (on) => toggles.push(on),
    });

    await renderPage(
      <AgentCallStage
        call={fakeCall as unknown as InstanceType<typeof AgentCall>}
        agentId={ADA_ID}
        channelId={channelId}
        onMinimize={() => {
          minimized = true;
        }}
        onClose={() => {}}
      />,
      { api, org: true },
    );

    // Side chat panel opens on toggle and displays Conversa / Pessoas tabs.
    const chatToggle = document.querySelector('button[aria-label="Conversa"]') as HTMLButtonElement;
    expect(chatToggle).not.toBeNull();
    if (!document.querySelector(".lv-side")) {
      await act(async () => {
        fireEvent.click(chatToggle);
      });
    }
    await waitFor(() => {
      expect(document.querySelector(".lv-side")).not.toBeNull();
    });

    // Footer screen button toggles 1:1 screen sharing and mounts AgentScreen inside Ada's tile.
    const footerScreenBtn = document.querySelector('.lv-bar button[aria-label="Mostrar tela"]') as HTMLButtonElement;
    expect(footerScreenBtn).not.toBeNull();
    await act(async () => {
      fireEvent.click(footerScreenBtn);
    });
    expect(toggles).toEqual([true]);
    await waitFor(() => {
      expect(document.querySelector('[data-testid="desktop-view-stub"]')).not.toBeNull();
    });

    // Clicking Minimize calls onMinimize; minimized AgentCallBar exposes Expand back to full stage.
    const minBtn = document.querySelector('button[aria-label="Continuar trabalhando"]') as HTMLButtonElement;
    await act(async () => {
      fireEvent.click(minBtn);
    });
    expect(minimized).toBe(true);

    cleanup();
    await renderPage(
      <AgentCallBar
        call={fakeCall as unknown as InstanceType<typeof AgentCall>}
        agentId={ADA_ID}
        onExpand={() => {
          expanded = true;
        }}
        onClose={() => {}}
      />,
      { api, org: true },
    );
    const bar = document.querySelector(".lv-callbar");
    const caption = "Esta é a apresentação inteira que vamos revisar na chamada de hoje.";
    expect(bar?.querySelector(".ac-mediarow__body")?.textContent).toBe("Compartilhando tela");
    await act(async () => fakeCall.patch({ caption: { who: "agent", text: caption } }));
    expect(bar?.querySelector(".ac-mediarow__body")?.textContent).toBe(caption);
    const controls = bar?.querySelector(".ac-mediarow__end");
    expect(controls?.querySelectorAll("button")).toHaveLength(3);
    const mic = controls?.querySelector("button[aria-pressed]") as HTMLButtonElement;
    await act(async () => fireEvent.click(mic));
    expect(fakeCall.getState().micOn).toBe(false);
    expect(controls?.querySelector('button[aria-label="Desligar"]')).toBeTruthy();
    const expandBtn = document.querySelector('button[aria-label="Abrir a chamada"]') as HTMLButtonElement;
    expect(expandBtn).not.toBeNull();
    await act(async () => {
      fireEvent.click(expandBtn);
    });
    expect(expanded).toBe(true);
  });
});
