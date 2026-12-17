import type {
  WidgetActionResponse,
  WidgetAskResponse,
  WidgetBridgeApi,
  WidgetBridgeCommand,
  WidgetSurfaceState,
} from "../../electron/shared/home-widgets";

export function widgetBridge(): WidgetBridgeApi {
  const bridge = (window as unknown as { __dougbotWidget?: WidgetBridgeApi }).__dougbotWidget;
  if (!bridge) throw new Error("Widget bridge indisponível");
  return bridge;
}

export async function callWidget<T>(cmd: WidgetBridgeCommand, args?: Record<string, unknown>): Promise<T> {
  return (await widgetBridge().invoke(cmd, args)) as T;
}

export const widgetApi = {
  state: () => callWidget<WidgetSurfaceState>("state"),
  op: (ops: Record<string, unknown>[]) => callWidget<WidgetSurfaceState>("op", { ops }),
  ask: (question: string) => callWidget<WidgetAskResponse>("ask", { question }),
  action: (actionKey: string, confirm = false) => callWidget<WidgetActionResponse>("action", { actionKey, confirm }),
  openExternal: (url: string) => callWidget<Record<string, never>>("openExternal", { url }),
  management: (action: string, args: Record<string, unknown> = {}) =>
    callWidget<{
      widget?: unknown;
      routinePaused?: boolean;
      routineResumed?: boolean;
      refreshed?: boolean;
      refreshStatus?: string;
    }>("management", {
      action,
      ...args,
    }),
  resize: (width: number, height: number) => callWidget<Record<string, never>>("resize", { width, height }),
  resizeStart: () => callWidget<Record<string, never>>("resizeStart", {}),
  resizeEnd: () => callWidget<Record<string, never>>("resizeEnd", {}),
};
