import type { CookingCrewSetting as Setting } from "@dougbot/client";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Pressable, View } from "react-native";
import { Button, Icon, Text, useTheme } from "@/ui";
import { useSheet } from "../shared/SheetHost";
import { TextArea } from "../shared/TextArea";
import { Choice } from "./CookingChoice";
import { type CrewSelection, type Role, roles, setRouting, specialists, toggleCrew } from "./cooking";

const icons = {
  frontend: "frame",
  backend: "server",
  qa: "issue",
  tests: "checks",
  review: "gitPull",
  risks: "shield",
} as const;
const wrap = { flexDirection: "row", flexWrap: "wrap", gap: 6 } as const;
const line = { flexDirection: "row", alignItems: "center", gap: 8 } as const;
type Mode = "solo" | "auto" | "manual";

function Profile({
  role,
  setting,
  models,
  jev,
  save,
  back,
}: {
  jev?: boolean;
  role: Role;
  setting: Setting;
  models: string[];
  save: (next: Setting) => void;
  back: () => void;
}) {
  const { t } = useTranslation();
  const { colors: c } = useTheme();
  const [draft, edit] = useState(setting);
  const jevModel = draft.jev === "both" || draft.jev === "model";
  const jevEffort = draft.jev === "both" || draft.jev === "effort";
  const direction = draft.direction?.trim();
  const commit = () => {
    const { specialty, model, delivery, effort } = draft;
    save({
      specialty,
      ...(draft.jev ? { jev: draft.jev } : {}),
      ...(model ? { model } : {}),
      ...(delivery === "code" ? { delivery } : {}),
      ...(direction ? { direction } : {}),
      ...(effort ? { effort } : {}),
    });
  };
  return (
    <>
      <View style={line}>
        <Button variant="text" label={t("mobile.cook.goBack")} onPress={back} />
        <Icon name={icons[role]} color={c.greenText} size={20} />
        <Text variant="title" style={{ flexShrink: 1 }}>
          {specialists[role]}
        </Text>
      </View>
      <Text style={{ fontWeight: "600" }}>
        {t("mobile.cook.skills")} · {t(`mobile.cook.${role}`)}
      </Text>
      <Text variant="footnote">{t(`mobile.cook.skillsByRole.${role}`)}</Text>
      <Text style={{ fontWeight: "600" }}>{t("mobile.cook.context")}</Text>
      <Text variant="footnote">{t("mobile.cook.contextHint")}</Text>
      <Text style={{ fontWeight: "600" }}>{t("mobile.cook.direction")}</Text>
      <TextArea
        accessibilityLabel={t("mobile.cook.direction")}
        placeholder={t("mobile.cook.directionHint")}
        value={draft.direction ?? ""}
        onChangeText={(direction) => edit({ ...draft, direction })}
        minHeight={70}
        maxHeight={135}
        limit={{ max: 800 }}
      />
      <Text style={{ fontWeight: "600" }}>{t("mobile.cook.delivery")}</Text>
      <View style={wrap}>
        {(["advice", "code"] as const).map((k) => (
          <Choice
            key={k}
            active={(draft.delivery ?? "advice") === k}
            label={t(`mobile.cook.${k}`)}
            choose={() => edit({ ...draft, delivery: k })}
          />
        ))}
      </View>
      {draft.delivery === "code" && <Text variant="footnote">{t("mobile.cook.codeHint")}</Text>}
      <Text style={{ fontWeight: "600" }}>{t("mobile.cook.model")}</Text>
      <View style={wrap}>
        <Choice
          active={!draft.model && !jevModel}
          label={t(jev === undefined ? "mobile.cook.dynamic" : "mobile.cook.inherit")}
          choose={() => edit(setRouting(draft, "model", false))}
        />
        {jev && <Choice active={jevModel} label="Jev" choose={() => edit(setRouting(draft, "model", true))} />}
        {models.map((model) => (
          <Choice
            key={model}
            active={draft.model === model}
            label={model}
            choose={() => edit({ ...setRouting(draft, "model", false), model })}
          />
        ))}
      </View>
      <Text style={{ fontWeight: "600" }}>{t("mobile.cook.effort")}</Text>
      <View style={wrap}>
        <Choice
          active={!draft.effort && !jevEffort}
          label={t(jev === undefined ? "mobile.cook.dynamic" : "mobile.cook.local")}
          choose={() => edit(setRouting(draft, "effort", false))}
        />
        {jev && <Choice active={jevEffort} label="Jev" choose={() => edit(setRouting(draft, "effort", true))} />}
        {(["low", "medium", "high"] as const).map((k) => (
          <Choice
            key={k}
            active={draft.effort === k}
            label={t(`mobile.cook.${k}`)}
            choose={() => edit({ ...setRouting(draft, "effort", false), effort: k })}
          />
        ))}
      </View>
      {jev === undefined && (!draft.model || !draft.effort) && <Text variant="footnote">{t("mobile.cook.jev")}</Text>}
      {jev === false && <Text variant="footnote">{t("mobile.cook.jevOff")}</Text>}
      {!!draft.jev && <Text variant="footnote">{t("mobile.cook.jevCost")}</Text>}
      <Text variant="footnote">{t("mobile.cook.billing")}</Text>
      <Button
        wide
        variant="primary"
        disabled={(direction?.length ?? 0) > 800 || (!jev && !!draft.jev)}
        label={t("mobile.cook.saveProfile")}
        onPress={commit}
      />
    </>
  );
}

export function CrewChooser({
  initial,
  apply,
  settings,
  models,
  jev,
  project,
  leader,
}: {
  initial: CrewSelection;
  apply: (roles: CrewSelection, settings: Setting[]) => void;
  settings: Setting[];
  jev?: boolean;
  models?: string[];
  project?: string;
  leader?: string;
}) {
  const { t } = useTranslation();
  const sheet = useSheet();
  const { colors: c } = useTheme();
  const [mode, setMode] = useState<Mode>(initial === "auto" ? "auto" : initial.length ? "manual" : "solo");
  const [selected, update] = useState<Role[]>(initial === "auto" ? [] : initial);
  const [options, setOptions] = useState(settings);
  const [detail, show] = useState<Role>();
  const max = models ? roles.length : 3;
  const auto = mode === "auto";
  const manual = mode === "manual";
  const chosen: CrewSelection = auto ? "auto" : manual ? selected : [];
  const included = options.filter((s) => chosen === "auto" || chosen.includes(s.specialty));
  const unavailable = !jev && included.some((s) => s.jev);
  if (detail && models)
    return (
      <Profile
        key={detail}
        role={detail}
        models={models}
        jev={jev}
        setting={options.find((s) => s.specialty === detail) ?? { specialty: detail }}
        back={() => show(undefined)}
        save={(next) => {
          const others = options.filter((s) => s.specialty !== detail);
          setOptions(Object.keys(next).length > 1 ? [...others, next] : others);
          if (manual && !selected.includes(detail)) update([...selected, detail]);
          show(undefined);
        }}
      />
    );
  return (
    <>
      <Text variant="title">{t("mobile.cook.crewTitle")}</Text>
      <Text variant="footnote">{[project, leader].filter(Boolean).join(" · ")}</Text>
      <View style={{ ...line, gap: 2, backgroundColor: c.bg, padding: 3, borderRadius: 12 }}>
        {(["solo", "auto", "manual"] as const).map((k) => (
          <Pressable
            key={k}
            accessibilityRole="button"
            accessibilityState={{ selected: mode === k }}
            onPress={() => setMode(k)}
            style={{
              flex: 1,
              minHeight: 44,
              borderRadius: 9,
              justifyContent: "center",
              alignItems: "center",
              backgroundColor: mode === k ? c.chosen : c.bg,
            }}
          >
            <Text
              variant="footnote"
              style={{
                fontWeight: mode === k ? "700" : "400",
                textAlign: "center",
                color: mode === k ? c.greenText : c.ink,
              }}
            >
              {t(`mobile.cook.modes.${k}`)}
            </Text>
          </Pressable>
        ))}
      </View>
      {mode === "solo" ? (
        <Text variant="footnote">{t("mobile.cook.soloHint")}</Text>
      ) : (
        <>
          <Text variant="footnote">{auto ? t("mobile.cook.autoHint") : t("mobile.cook.billing")}</Text>
          {models && jev === undefined && <Text variant="footnote">{t("mobile.cook.jev")}</Text>}
          {manual && (
            <View style={line}>
              <Text style={{ flex: 1, fontWeight: "600" }}>
                {t("mobile.cook.selection", { count: selected.length, max })}
              </Text>
              {models && (
                <Button
                  variant="text"
                  label={selected.length === max ? t("mobile.cook.clear") : t("mobile.cook.selectAll")}
                  onPress={() => update(selected.length === max ? [] : roles)}
                />
              )}
            </View>
          )}
          <View>
            {roles.map((role) => {
              const checked = selected.includes(role);
              const disabled = !checked && selected.length >= max;
              const option = options.find((s) => s.specialty === role);
              const open = () => show(role);
              const label = specialists[role];
              const choose = () => update(toggleCrew(selected, role));
              return (
                <View key={role} style={{ ...line, borderBottomWidth: 1, borderColor: c.line }}>
                  <Pressable
                    accessibilityRole={manual ? "checkbox" : "button"}
                    accessibilityLabel={label}
                    accessibilityState={manual ? { checked, disabled } : {}}
                    disabled={manual ? disabled : !models}
                    onPress={manual ? choose : open}
                    style={{ ...line, minHeight: 54, flex: 1, opacity: manual && disabled ? 0.55 : 1 }}
                  >
                    {manual && (
                      <View
                        style={{
                          width: 21,
                          height: 21,
                          borderRadius: 6,
                          alignItems: "center",
                          justifyContent: "center",
                          borderWidth: 1,
                          borderColor: checked ? c.greenText : c.faint,
                          backgroundColor: checked ? c.chosen : c.bg,
                        }}
                      >
                        {checked && <Icon name="check" size={16} color={c.greenText} />}
                      </View>
                    )}
                    <Icon name={icons[role]} color={checked && manual ? c.greenText : c.ink2} size={18} />
                    <View style={{ flex: 1, paddingVertical: 5 }}>
                      <Text style={{ fontWeight: "600" }}>{label}</Text>
                      <Text variant="footnote" tone="muted">
                        {[
                          t(`mobile.cook.${role}`),
                          option ? t(`mobile.cook.${option.delivery ?? "advice"}`) : null,
                          option?.jev && t(`mobile.cook.uses.${option.jev}`),
                          option?.model,
                          option?.effort && t(`mobile.cook.${option.effort}`),
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                      </Text>
                    </View>
                  </Pressable>
                  {models && (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={t("mobile.cook.profile", { name: label })}
                      onPress={open}
                      style={{ width: 44, minHeight: 48, alignItems: "center", justifyContent: "center" }}
                    >
                      <Icon name="right" size={18} color={c.ink2} />
                    </Pressable>
                  )}
                </View>
              );
            })}
          </View>
        </>
      )}
      {unavailable && <Text>{t("mobile.cook.jevReview")}</Text>}
      <Button
        wide
        variant="primary"
        disabled={unavailable || (manual && !selected.length)}
        label={
          auto
            ? t("mobile.cook.confirmAuto")
            : manual
              ? t("mobile.cook.applyCrew", { total: selected.length })
              : t("mobile.cook.solo")
        }
        onPress={() => sheet.close(() => apply(chosen, included))}
      />
    </>
  );
}

export function CrewSummary({
  crew,
  autoCrew,
  consulted = [],
  settings = [],
}: {
  crew?: Role[];
  autoCrew?: boolean;
  consulted?: Role[];
  settings?: Setting[];
}) {
  const { t } = useTranslation();
  if (!autoCrew && !crew?.length) return null;
  return (
    <View style={{ gap: 4 }}>
      <Text style={{ fontWeight: "600" }}>{t("mobile.cook.crewTitle")}</Text>
      {autoCrew && <Text variant="footnote">{t("mobile.cook.autoHint")}</Text>}
      {(autoCrew
        ? roles.filter((r) => consulted.includes(r) || settings.some((s) => s.specialty === r))
        : (crew ?? [])
      ).map((role) => {
        const setting = settings.find((s) => s.specialty === role);
        return (
          <View key={role}>
            <Text variant="footnote">
              {[
                specialists[role],
                t(`mobile.cook.${role}`),
                setting && t(`mobile.cook.${setting.delivery ?? "advice"}`),
                setting?.jev && t(`mobile.cook.uses.${setting.jev}`),
                setting?.model,
                setting?.effort && t(`mobile.cook.${setting.effort}`),
                consulted.includes(role) && t("mobile.cook.used"),
              ]
                .filter(Boolean)
                .join(" · ")}
            </Text>
            {!!setting?.direction && <Text variant="footnote">{setting.direction}</Text>}
          </View>
        );
      })}
    </View>
  );
}
