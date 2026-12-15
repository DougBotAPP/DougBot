import { Button, Icon } from "@dougbot/ui";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { useHost } from "../app";
import type { PointerReviewResult } from "../host/types";
import type { Pin } from "./selection";

type Destination = { server: string; orgId: string; agentId: string };

const painted = () => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done())));

export function useReview(
  pt: boolean,
  pins: Pin[],
  target: Destination | null,
  onError: (message: string | null) => void,
) {
  const host = useHost();
  const key = JSON.stringify([target, pins.map((pin) => pin.id)]);
  const [snapshot, setSnapshot] = useState<(PointerReviewResult & { key: string }) | null>(null);
  const pending = useRef(false);
  const [capturing, setCapturing] = useState(false);
  const current = snapshot?.key === key ? snapshot : null;
  const required = pins.some((pin) => pin.hit.role === "region");
  const revision = useRef(0);

  useEffect(() => {
    setSnapshot((value) => (value?.key === key ? value : null));
    return () => {
      revision.current++;
    };
  }, [key]);

  const expire = useEffectEvent(() => {
    setSnapshot(null);
    onError(pt ? "A prévia expirou. Revise os recortes novamente." : "Preview expired. Review the crops again.");
  });
  useEffect(() => {
    if (!current) return;
    const timer = setTimeout(() => expire(), Math.max(0, current.expires - Date.now()));
    return () => {
      clearTimeout(timer);
      void host.pointerDiscard(current.id).catch(() => {});
    };
  }, [current, host]);

  async function capture() {
    if (!target || !pins.length || pending.current) return;
    const version = revision.current;
    pending.current = true;
    onError(null);
    setCapturing(true);
    try {
      await painted();
      if (revision.current !== version) return;
      const result = await host.pointerReview({
        ...target,
        rects: pins.map(({ hit }) => hit.rect),
        previous: current?.id,
      });
      if (revision.current !== version) {
        void host.pointerDiscard(result.id).catch(() => {});
        return;
      }
      setSnapshot({ key, ...result });
    } catch {
      if (revision.current === version) {
        setSnapshot(null);
        onError(
          pt
            ? "Não capturei a seleção. Confira a permissão de tela ou escolha uma área menor."
            : "Capture failed. Check screen permissions or pick a smaller area.",
        );
      }
    } finally {
      pending.current = false;
      setCapturing(false);
    }
  }

  return { current, required, capture, capturing, clear: () => setSnapshot(null) };
}

export function Review({
  pt,
  pins,
  review,
  enabled,
}: {
  pt: boolean;
  pins: Pin[];
  review: ReturnType<typeof useReview>;
  enabled: boolean;
}) {
  const { current, required, capture, clear, capturing } = review;
  const [showText, setShowText] = useState(false);
  const [zoom, setZoom] = useState<string>();
  const compared = !!current?.items[0]?.after;
  const label = current
    ? compared
      ? pt
        ? "Atualizar"
        : "Refresh"
      : pt
        ? "Comparar agora"
        : "Compare now"
    : required
      ? pt
        ? "Ver recortes"
        : "Review crops"
      : pt
        ? "Incluir imagens"
        : "Include images";
  const caption = !current
    ? required
      ? pt
        ? "Prévia local"
        : "Local preview"
      : pt
        ? "Só texto"
        : "Text only"
    : compared
      ? pt
        ? "Antes e depois"
        : "Before and after"
      : pt
        ? "Texto e imagem"
        : "Text and image";
  const remove = pt ? "Remover imagens" : "Remove images";
  return (
    <section className="pt-review" aria-label={pt ? "Contexto da mensagem" : "Message context"}>
      <div className="pt-review__head">
        <button
          type="button"
          className="pt-review__caption"
          onClick={() => setShowText((open) => !open)}
          aria-pressed={showText}
        >
          <Icon name="eye" size={14} />
          {caption}
        </button>
        <Button
          size="sm"
          variant="ghost"
          icon={current ? "swap" : "image"}
          aria-label={label}
          loading={capturing}
          disabled={!enabled || capturing}
          onClick={() => void capture()}
        >
          {label}
        </Button>
        {current && (
          <Button size="sm" variant="ghost" icon="close" aria-label={remove} disabled={capturing} onClick={clear} />
        )}
      </div>
      {showText && (
        <div className="pt-review__text">
          {pins.map(({ id, hit }, index) => (
            <div key={id} dir="auto">
              <strong>
                {index + 1} · {hit.app}
              </strong>
              {hit.selection?.slice(0, 4000) ||
                [hit.label?.slice(0, 300), hit.text?.slice(0, 8000)].filter(Boolean).join("\n")}
            </div>
          ))}
        </div>
      )}
      {current && (
        <div className="pt-review__strip" data-pair={compared || undefined}>
          {current.items.map((item, index) => {
            const key = `${current.id}:${index}`;
            const expanded = key === zoom;
            return (
              <figure key={pins[index]?.id} data-expanded={expanded || undefined}>
                <button
                  type="button"
                  aria-pressed={expanded}
                  aria-label={`${pt ? "Ampliar recorte" : "Enlarge crop"} ${index + 1}`}
                  onClick={(event) => {
                    setZoom(expanded ? undefined : key);
                    const button = event.currentTarget;
                    requestAnimationFrame(() => button.scrollIntoView?.({ inline: "nearest", block: "nearest" }));
                  }}
                >
                  <img src={item.before} alt={`${pt ? "Recorte inicial" : "First crop"} ${index + 1}`} />
                  {item.after && <img src={item.after} alt={`${pt ? "Recorte atual" : "Current crop"} ${index + 1}`} />}
                </button>
                <figcaption>
                  {index + 1} ·{" "}
                  {item.changed === undefined
                    ? pins[index]?.hit.app
                    : pt
                      ? `≈ ${item.changed}% mudou`
                      : `≈ ${item.changed}% changed`}
                </figcaption>
              </figure>
            );
          })}
        </div>
      )}
    </section>
  );
}
