import { Icon, type IconName, InfoHint, Switch } from "@dougbot/ui";
import { cloneElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { useTranslation } from "react-i18next";

/**
 * One line of the person's own settings: its icon (or their face), its name with an ⓘ for what it does (`hint`), then
 * its control, centred on each other. Under the name only what must stay in sight (`status`: why the control is off,
 * the value a line opens to); a value before the control (`value`: the plan it uses, a card's day and hour, on a phone
 * under the name of a line with a switch). With `onOpen` the whole line is a
 * button that opens something, a chevron at its end, and it takes no ⓘ (a button can't hold one). With a switch a press
 * anywhere on the line toggles it, its name the switch's label. Several controls (`actions`: a day, an hour and Parar de
 * receber) go under the words when they don't fit beside them, from the words' edge; one control keeps its place.
 */
export function PrefRow({
  id,
  icon,
  lead,
  label,
  hint,
  status,
  value,
  control,
  actions,
  onOpen,
}: {
  id: string;
  icon?: IconName;
  /** In place of the icon: the person's face. */
  lead?: ReactNode;
  label: string;
  /** What the setting does, behind an ⓘ beside the name: plain sentences only. */
  hint?: ReactNode;
  /** What must stay in sight under the name: why the control is off, what it waits on, what the line opens to. */
  status?: ReactNode;
  /**
   * A value before the control (a plan's logo and name, a card's day and hour selects, who a switch is for). A line
   * that opens something says its state in `status`: beside the name, a long one sends the chevron to a line of its own.
   */
  value?: ReactNode;
  control?: ReactNode;
  /** In place of `control`: several controls or buttons, which wrap under the words rather than keep their place. */
  actions?: ReactNode;
  onOpen?: () => void;
}) {
  const { t } = useTranslation();
  const toggle = isValidElement(control) && control.type === Switch;
  const switchId = toggle ? ((control.props as { id?: string }).id ?? `${id}-switch`) : undefined;
  const described = [hint && !onOpen && `${id}-help`, status && `${id}-status`].filter(Boolean).join(" ");
  const end = toggle
    ? cloneElement(control as ReactElement<{ id?: string; "aria-describedby"?: string }>, {
        id: switchId,
        "aria-describedby": described || undefined,
      })
    : control;
  const name = toggle ? (
    // The switch's label, stretched over the line (`.settings-row__hit`), so a press on its words or its room toggles.
    <label htmlFor={switchId} className="settings-row__label settings-row__hit">
      {label}
    </label>
  ) : (
    <span className="settings-row__label">{label}</span>
  );
  const face = (
    <span className="settings-row__icon" aria-hidden="true">
      {lead ?? (icon && <Icon name={icon} size={16} />)}
    </span>
  );
  const words = (
    <span className={actions ? "settings-row__text" : "settings-row__text ac-actrow__text"}>
      {hint && !onOpen ? (
        <span className="ac-hintline">
          {name}
          <InfoHint id={`${id}-help`} name={t("common.about", { label })}>
            {hint}
          </InfoHint>
        </span>
      ) : (
        name
      )}
      {status && (
        <span className="settings-row__status" id={`${id}-status`}>
          {status}
        </span>
      )}
    </span>
  );
  // The icon and the words are the line's words: controls under them start from the row's edge, never leaving the
  // icon a column beside three lines.
  if (actions)
    return (
      <div className="settings-row settings-row--lead settings-row--acts ac-actline" data-setting={id}>
        <span className="settings-row__lead">
          {face}
          {words}
        </span>
        <span className="settings-row__end">{actions}</span>
      </div>
    );
  const body = (
    <>
      {face}
      {words}
      {value && <span className="settings-row__value">{value}</span>}
      {onOpen ? (
        <Icon name="chevronRight" size={16} className="settings-row__chevron" />
      ) : (
        end && <div className="settings-row__end">{end}</div>
      )}
    </>
  );
  if (onOpen)
    return (
      <button
        type="button"
        className="settings-row ac-actrow settings-row--lead settings-row--open"
        data-setting={id}
        onClick={onOpen}
      >
        {body}
      </button>
    );
  return (
    <div
      className={
        toggle
          ? "settings-row ac-actrow settings-row--lead settings-row--toggle"
          : "settings-row ac-actrow settings-row--lead"
      }
      data-setting={id}
    >
      {body}
    </div>
  );
}
