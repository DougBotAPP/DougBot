import type { ReactNode } from "react";

/** The scrolling main column next to the sidebar (non-chat pages). */
export function Main({
  children,
  ownScrollPad,
  widgetsPage,
}: {
  children: ReactNode;
  ownScrollPad?: boolean;
  widgetsPage?: boolean;
}) {
  return (
    <main
      className="shell__main"
      data-own-scroll-pad={ownScrollPad || undefined}
      data-widgets-page={widgetsPage || undefined}
    >
      {children}
    </main>
  );
}
