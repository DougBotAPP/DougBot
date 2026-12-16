import { splitAtNames } from "@dougbot/client/lib/text";
import { Button, codeAndBold, cx, Icon } from "@dougbot/ui/boot";
import { type CSSProperties, lazy, Suspense } from "react";
import type { Toast, ToastAction, ToastStore } from "./toast";

const LazyAgentWho = lazy(() => import("@/components/AgentAvatar").then((m) => ({ default: m.AgentWho })));

function ToastWords({ toast }: { toast: Toast }) {
  const who = toast.who;
  if (!who) return <>{codeAndBold(toast.text)}</>;
  return (
    <>
      {splitAtNames(toast.text, [who.name]).map((part, i) =>
        typeof part === "string" ? (
          codeAndBold(part, `w${i}`)
        ) : (
          <Suspense key="who" fallback={who.name}>
            <LazyAgentWho name={who.name} appearance={who.appearance} />
          </Suspense>
        ),
      )}
    </>
  );
}

/** Lazily loaded toast item renderer so empty boot never bundles Icon/codeAndBold/AgentWho. */
export function ToastList({ toasts, store, closeLabel }: { toasts: Toast[]; store: ToastStore; closeLabel: string }) {
  return (
    <>
      {toasts.map((toast) => {
        const action = toast.tone === "success" && toast.actions?.length === 1 ? toast.actions[0] : undefined;
        const link = action?.agentLink;
        const run = (selected: ToastAction) => {
          selected.run();
          store.dismiss(toast.id);
        };
        return (
          // biome-ignore lint/a11y/noStaticElementInteractions: hover/focus pauses auto-dismiss while reading.
          <div
            key={toast.id}
            className={cx("ac-toast", `ac-toast--${toast.tone}`, link && "ac-toast--receipt")}
            style={link ? ({ "--toast-agent": link.color } as CSSProperties) : undefined}
            role={toast.tone === "error" || toast.tone === "warning" ? "alert" : "status"}
            aria-live={toast.tone === "error" || toast.tone === "warning" ? "assertive" : "polite"}
            data-leaving={toast.leaving || undefined}
            onPointerEnter={() => store.pause(toast.id)}
            onPointerLeave={() => store.resume(toast.id)}
            onFocus={() => store.pause(toast.id)}
            onBlur={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget)) store.resume(toast.id);
            }}
          >
            {link && action ? (
              <>
                <span className="ac-toast__copy">
                  <span className="ac-toast__face" aria-hidden="true">
                    {link.avatar}
                    <span className="ac-toast__seal">
                      <Icon name="check" size={14} />
                    </span>
                  </span>
                  <b className="ac-toast__title">{toast.text}</b>
                  {toast.detail && <small className="ac-toast__detail">{toast.detail}</small>}
                </span>
                <Button className="ac-toast__link" icon={link.icon} onClick={() => run(action)}>
                  <span>{action.label}</span>
                  <Icon name="chevronRight" size={16} />
                </Button>
              </>
            ) : (
              <>
                <span className="ac-toast__badge" aria-hidden="true">
                  <Icon
                    name={
                      toast.tone === "error" || toast.tone === "warning"
                        ? "alert"
                        : toast.tone === "info"
                          ? "info"
                          : "check"
                    }
                    size={16}
                  />
                </span>
                {/* Actions that don't fit beside the words go under them, the × stays beside the first line. */}
                <span className="ac-actline">
                  <span className="ac-toast__text">
                    {toast.detail ? (
                      <>
                        <b className="ac-toast__title">
                          <ToastWords toast={toast} />
                        </b>
                        <small className="ac-toast__detail">{codeAndBold(toast.detail)}</small>
                      </>
                    ) : (
                      <ToastWords toast={toast} />
                    )}
                  </span>
                  {toast.actions?.length ? (
                    <span className="ac-toast__acts ac-acts">
                      {toast.actions.map((item) => (
                        <button
                          key={item.label}
                          type="button"
                          className="ac-btn ac-btn--ghost ac-btn--sm"
                          onClick={() => run(item)}
                        >
                          {item.label}
                        </button>
                      ))}
                    </span>
                  ) : null}
                </span>
              </>
            )}
            <button
              type="button"
              className="ac-btn ac-btn--ghost ac-btn--sm ac-btn--icon ac-toast__close"
              aria-label={closeLabel}
              onClick={() => store.dismiss(toast.id)}
            >
              <Icon name="close" size={16} />
            </button>
            {/* How long it stays: a thin line along its foot that runs out as it goes. */}
            {!link && !toast.leaving && (
              <span
                className="ac-toast__timer"
                aria-hidden="true"
                style={{ animationDuration: `${toast.duration ?? 6000}ms` }}
              />
            )}
          </div>
        );
      })}
    </>
  );
}
