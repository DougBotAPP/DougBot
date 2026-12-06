import { askKindWords } from "@dougbot/client/lib/approval-words";
import { DOCK_KEYS, dockedAsk, dockKeyAction } from "@dougbot/client/lib/composer-dock";
import { Button } from "@dougbot/ui";
import { type KeyboardEvent, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { AskRegistry, PendingAsk } from "./RequestCard";
import "./ask-dock.css";

/**
 * A card's own buttons, as the dock offers them: a question's choices, then the footer's actions (approve, refuse, open
 * the browser). The dock never answers by itself: each option presses the card's button, so the card's rules (a refusal
 * that asks why, an approval already decided) hold as they do on a click.
 */
const OPTIONS = "[data-choice]:not(:disabled), .rq__foot button.ac-btn:not(:disabled):not(.ac-btn--icon)";

/** `key`: its place among the card's buttons and its words, so React keeps each one's focus as the card changes. */
type Option = { key: string; label: string; press: () => void };

function readOptions(card: HTMLElement): Option[] {
  return [...card.querySelectorAll<HTMLButtonElement>(OPTIONS)]
    .map((button, place) => {
      const words = button.querySelector(".rq__choice-text, .q-card__choice-text, .ac-btn__label") ?? button;
      const label = (words.textContent ?? "").trim();
      return { key: `${place}:${label}`, label, press: () => button.click() };
    })
    .filter((o) => o.label)
    .slice(0, DOCK_KEYS);
}

function cardOf(registry: AskRegistry, id: string): HTMLElement | null {
  for (const [el, ask] of registry.cards) if (ask.id === id) return el;
  return null;
}

/**
 * Above the composer, the request an agent waits on (an approval, a question, a browser or desktop handoff) with its
 * options numbered: ↑ from an empty composer comes here, 1–9 pick, Enter answers, Esc goes back to the composer. Rules
 * in `@dougbot/client/lib/composer-dock`.
 */
export function AskDock({
  registry,
  asks,
  onSee,
}: {
  registry: AskRegistry;
  asks: readonly PendingAsk[];
  onSee: (id: string) => void;
}) {
  const { t } = useTranslation();
  const ask = dockedAsk(asks);
  const root = useRef<HTMLFieldSetElement>(null);
  const [options, setOptions] = useState<Option[]>([]);
  // The option chosen, for this request only: another one starts with none.
  const [chosen, setChosen] = useState<{ id: string; index: number } | null>(null);
  const selected = ask && chosen?.id === ask.id ? chosen.index : -1;
  const setSelected = (index: number) => setChosen(ask && index >= 0 ? { id: ask.id, index } : null);

  // The card's buttons change as it is answered (a refusal opens its box, a choice is taken): read them again then.
  useEffect(() => {
    const card = ask ? cardOf(registry, ask.id) : null;
    if (!card) {
      setOptions([]);
      return;
    }
    const read = () => setOptions(readOptions(card));
    read();
    const watch = new MutationObserver(read);
    watch.observe(card, { childList: true, subtree: true, attributes: true, attributeFilter: ["disabled"] });
    return () => watch.disconnect();
  }, [registry, ask]);

  const count = options.length;
  const buttons = () => [...(root.current?.querySelectorAll<HTMLButtonElement>(".ask-dock__option") ?? [])];
  const composer = () =>
    root.current?.parentElement?.querySelector<HTMLTextAreaElement>(".ac-composer textarea") ?? null;
  const choose = (index: number) => {
    setSelected(index);
    buttons()[index]?.focus();
  };

  // ↑ from the empty composer beside it comes to the dock.
  useEffect(() => {
    if (!count) return;
    const onKey = (e: globalThis.KeyboardEvent) => {
      const box = composer();
      if (!box || e.target !== box || e.isComposing) return;
      const action = dockKeyAction({
        key: e.key,
        composerEmpty: box.value.trim() === "",
        inDock: false,
        count,
        selected,
        mods: { alt: e.altKey, ctrl: e.ctrlKey, meta: e.metaKey, shift: e.shiftKey },
      });
      if (action?.type !== "focus") return;
      e.preventDefault();
      e.stopPropagation();
      choose(Math.max(0, selected));
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  });

  if (!ask || !count) return null;

  const onKeyDown = (e: KeyboardEvent<HTMLFieldSetElement>) => {
    const action = dockKeyAction({
      key: e.key,
      composerEmpty: true,
      inDock: true,
      count,
      selected,
      mods: { alt: e.altKey, ctrl: e.ctrlKey, meta: e.metaKey, shift: e.shiftKey },
    });
    if (!action) return;
    e.preventDefault();
    e.stopPropagation();
    if (action.type === "select") choose(action.index);
    else if (action.type === "confirm") options[action.index]?.press();
    else if (action.type === "composer") {
      setSelected(-1);
      composer()?.focus();
    }
  };

  return (
    <fieldset ref={root} className="ask-dock" aria-label={askKindWords(t, ask.kind, true)} onKeyDown={onKeyDown}>
      <div className="ask-dock__head">
        <span className="ask-dock__kind">{askKindWords(t, ask.kind, true)}</span>
        <span className="ask-dock__what" title={ask.what}>
          {ask.what}
        </span>
        <button type="button" className="ac-link ask-dock__see" onClick={() => onSee(ask.id)}>
          {t("channel.askDock.see")}
        </button>
      </div>
      <div className="ask-dock__options">
        {options.map((o, i) => (
          <Button
            key={o.key}
            size="sm"
            className="ask-dock__option"
            kbd={[String(i + 1)]}
            aria-pressed={i === selected || undefined}
            onFocus={() => setSelected(i)}
            onClick={o.press}
          >
            {o.label}
          </Button>
        ))}
      </div>
      <p className="ask-dock__hint">{t("channel.askDock.hint")}</p>
    </fieldset>
  );
}
