import type { CookingCrewSetting as Setting } from "@dougbot/client";
import {
  Button,
  Checkbox,
  Dialog,
  DialogBody,
  DialogFooter,
  Field,
  Icon,
  type IconName,
  Select,
  Textarea,
} from "@dougbot/ui";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import type { CrewChoice } from "./Crew";
import { type Role, roles, useWords } from "./words";

const profiles = Object.keys(roles) as Role[];
const glyphs: Record<Role, IconName> = {
  frontend: "frame",
  backend: "database",
  qa: "issue",
  tests: "checks",
  review: "gitPull",
  risks: "shield",
};
const levels = ["low", "medium", "high"] as const;
type Mode = "solo" | "auto" | "manual";

export function Specialists({
  value,
  settings,
  models,
  jev,
  context,
  save,
  close,
}: {
  value: CrewChoice;
  settings: Setting[];
  models: string[];
  jev?: boolean;
  context: string;
  save: (crew: CrewChoice, settings: Setting[]) => void;
  close: () => void;
}) {
  const w = useWords(),
    { t } = useTranslation();
  const [mode, change] = useState<Mode>(value === "auto" ? "auto" : value.length ? "manual" : "solo");
  const [selected, set] = useState<Role[]>(value === "auto" ? [] : value);
  const [focus, inspect] = useState<Role | null>(null);
  const [entries, update] = useState(settings);
  const role = focus ?? selected[0] ?? "frontend";
  const current = entries.find((item) => item.specialty === role);
  const patch = (fields: Partial<Omit<Setting, "specialty">>) =>
    update((prev) => [...prev.filter((item) => item.specialty !== role), { specialty: role, ...current, ...fields }]);
  const active = mode === "auto" ? profiles : mode === "solo" ? [] : selected;
  const included = active.includes(role);
  const relevant = entries.filter(
    (item) =>
      active.includes(item.specialty) &&
      (item.direction?.trim() || item.model || item.effort || item.jev || item.delivery === "code"),
  );
  const toggle = (key: Role) => {
    change("manual");
    set((prev) => (prev.includes(key) ? prev.filter((r) => r !== key) : [...prev, key]));
  };
  const label = (r: Role) => w(r === "review" ? "reviewer" : r);
  const modelJev = current?.jev === "model" || current?.jev === "both";
  const effortJev = current?.jev === "effort" || current?.jev === "both";
  const source = (field: "model" | "effort", value: string) => {
    const model = field === "model" ? value === "jev" : modelJev;
    const effort = field === "effort" ? value === "jev" : effortJev;
    patch({
      jev: model && effort ? "both" : model ? "model" : effort ? "effort" : undefined,
      ...(field === "model"
        ? { model: value === "auto" || value === "jev" ? undefined : value }
        : { effort: levels.find((l) => l === value) }),
    });
  };
  const defaults = (label: string) => [
    { value: "auto", label: jev === undefined ? w("automatic") : label },
    ...(jev ? [{ value: "jev", label: "Jev" }] : []),
  ];
  const invalid = relevant.some((s) => (s.model && !models.includes(s.model)) || (s.jev && !jev));
  return (
    <Dialog
      open
      width={870}
      className="cook-staff"
      title={w("crewTitle")}
      description={context}
      closeLabel={t("common.close")}
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogBody>
        <div className="cook-staff-grid" data-open={!!focus}>
          <div className="cook-roster">
            <div className="cook-staff-modes">
              {(["solo", "auto", "manual"] as const).map((key) => (
                <Button
                  key={key}
                  size="sm"
                  variant={mode === key ? "primary" : "ghost"}
                  aria-pressed={mode === key}
                  onClick={() => change(key)}
                >
                  {key === "auto" ? w("automatic") : w(key)}
                </Button>
              ))}
            </div>
            <div className="cook-row">
              <span aria-live="polite">
                {mode === "manual"
                  ? `${selected.length} / ${profiles.length}`
                  : mode === "auto"
                    ? w("auto")
                    : w("noSupport")}
              </span>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => {
                  change("manual");
                  set(mode === "manual" && selected.length === profiles.length ? [] : profiles);
                }}
              >
                {mode === "manual" && selected.length === profiles.length ? w("clearTeam") : w("selectAll")}
              </Button>
            </div>
            {profiles.map((key) => (
              <div key={key} className="cook-person" data-current={key === role}>
                {mode === "manual" && (
                  <label htmlFor={`crew-${key}`}>
                    <Checkbox
                      id={`crew-${key}`}
                      aria-label={roles[key]}
                      checked={selected.includes(key)}
                      onCheckedChange={() => toggle(key)}
                    />
                  </label>
                )}
                <button type="button" onClick={() => inspect(key)} aria-label={`${w("profile")} · ${roles[key]}`}>
                  <Icon name={glyphs[key]} />
                  <span>
                    <strong>{roles[key]}</strong>
                    <small>{label(key)}</small>
                  </span>
                  <Icon name="chevronRight" size={16} />
                </button>
              </div>
            ))}
          </div>
          <div className="cook-profile" key={role}>
            <div className="cook-row">
              <div className="cook-back">
                <Button size="sm" onClick={() => inspect(null)}>
                  {w("backList")}
                </Button>
              </div>
              <strong>
                <Icon name={glyphs[role]} /> {roles[role]} · {label(role)}
              </strong>
              {mode !== "auto" && (
                <Button
                  size="sm"
                  variant={included ? "default" : "primary"}
                  onClick={() => {
                    if (mode === "solo") {
                      change("manual");
                      set([role]);
                    } else toggle(role);
                  }}
                >
                  {included ? w("removeRole") : w("addRole")}
                </Button>
              )}
            </div>
            <div>
              <strong>{w("skills")}</strong>
              <div>{w(`skill_${role}`)}</div>
            </div>
            <div>
              <strong>{w("inputContext")}</strong>
              <div>{w("access")}</div>
            </div>
            {included && (
              <>
                <Field label={w("direction")}>
                  <Textarea
                    rows={3}
                    maxLength={800}
                    value={current?.direction ?? ""}
                    placeholder={w("exampleDirection")}
                    onChange={(e) => patch({ direction: e.target.value })}
                  />
                </Field>
                <Field label={w("delivery")}>
                  <Select
                    value={current?.delivery ?? "advice"}
                    options={[
                      { value: "advice", label: w("advice") },
                      { value: "code", label: w("codeDelivery") },
                    ]}
                    onValueChange={(v) => patch({ delivery: v === "code" ? "code" : "advice" })}
                  />
                </Field>
                {current?.delivery === "code" && <span className="cook-note">{w("codeReview")}</span>}
                <div className="cook-staff-fields">
                  <Field label={w("model")}>
                    <Select
                      value={modelJev ? "jev" : (current?.model ?? "auto")}
                      options={[...defaults(w("follow")), ...models.map((model) => ({ value: model, label: model }))]}
                      onValueChange={(v) => source("model", v)}
                    />
                  </Field>
                  <Field label={w("effort")}>
                    <Select
                      value={effortJev ? "jev" : (current?.effort ?? "auto")}
                      options={[
                        ...defaults(w("localEffort")),
                        ...levels.map((level) => ({ value: level, label: w(level) })),
                      ]}
                      onValueChange={(v) => source("effort", v)}
                    />
                  </Field>
                </div>
                {current?.jev && (
                  <span role="status" className="cook-note">
                    {w("useJev")}
                  </span>
                )}
                {jev === false && <span className="cook-note">{w("noJev")}</span>}
                {jev === undefined && (!current?.model || !current?.effort) && (
                  <span className="cook-note">{w("jevCost")}</span>
                )}
              </>
            )}
          </div>
        </div>
        <span className="cook-note">{w("sessionCost")}</span>
        {invalid && <span role="alert">{w("invalidModel")}</span>}
      </DialogBody>
      <DialogFooter>
        <Button onClick={close}>{t("common.cancel")}</Button>
        <Button
          variant="primary"
          disabled={invalid || (mode === "manual" && !selected.length)}
          onClick={() => save(mode === "auto" ? "auto" : active, relevant)}
        >
          {w("applyCrew")} · {mode === "auto" ? w("autoShort") : active.length}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}

export function SettingSummary({ settings }: { settings: Setting[] }) {
  const w = useWords();
  return (
    <>
      {settings.map((item) => (
        <div key={item.specialty} className="cook-setting">
          <strong>{roles[item.specialty]}</strong> · {item.delivery === "code" ? w("codeDelivery") : w("advice")} ·{" "}
          {w("model")} {item.jev === "model" || item.jev === "both" ? "Jev" : (item.model ?? w("follow"))} ·{" "}
          {w("effort")}{" "}
          {item.jev === "effort" || item.jev === "both" ? "Jev" : item.effort ? w(item.effort) : w("localEffort")}
          {item.direction && <div>{item.direction}</div>}
        </div>
      ))}
    </>
  );
}
