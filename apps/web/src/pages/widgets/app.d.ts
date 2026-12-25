export interface WidgetsView {
  path: string;
  editorPath?: string;
  conversations: { id: string; label: string }[];
  count: number;
}
export interface WidgetsController {
  dispose(): void;
  go(hash: string): void;
  newChat(): void;
}
export function mountWidgets(
  root: ShadowRoot,
  options: {
    orgId: string;
    userId: string;
    locale: string;
    logo: string;
    onView: (view: WidgetsView) => void;
    retryBaseMs?: number;
  },
): WidgetsController;
