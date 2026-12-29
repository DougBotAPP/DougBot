import type { EditorsMode, EditorsValue } from "@dougbot/client/lib/audience";
import { agentGrammar } from "@dougbot/client/lib/grammar";
import { Icon, type IconName, OptionList } from "@dougbot/ui";
import { lazy, Suspense } from "react";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/components/org-context";
import { useDirectory } from "@/hooks/useDirectory";
import type { AudiencePeoplePickerProps } from "./EditorsPeoplePicker";

const LazyEditorsPeoplePicker = lazy(() =>
  import("./EditorsPeoplePicker").then((m) => ({ default: m.EditorsPeoplePicker })),
);

/** A picture per choice of "Quem pode editar": only who looks after it, or the people and roles you pick too. */
const EDITORS_ICON: Record<EditorsMode, IconName> = {
  owner: "audienceOwner",
  people: "audiencePeople",
};

const EDITORS_MODES: EditorsMode[] = ["owner", "people"];

/**
 * "Quem pode editar" (ADR 0085 addendum of 2026-11-17), as two choices: only who looks
 * after the agent (its owner, the administrators, and who edits agents and talks to it), or some people and roles too,
 * picked the same way (`AudiencePeoplePicker`). Choosing "owner" keeps the picks in view; saved, it names nobody. The
 * line under it says what editing changes and what stays with who edits agents.
 */
export function EditorsChoice({
  value,
  onChange,
  ownerUserId,
  agentName,
  idPrefix,
  layout = "cards",
}: {
  value: EditorsValue;
  onChange: (next: EditorsValue) => void;
  ownerUserId: string | null;
  agentName: string;
  idPrefix: string;
  /** The choices as cards (default) or as rows (a dialog). */
  layout?: "cards" | "rows";
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const dir = useDirectory(org.id);
  const g = agentGrammar(agentName);
  const owner = ownerUserId ? dir.memberById.get(ownerUserId) : undefined;
  const modeText = (mode: EditorsMode) =>
    mode === "people"
      ? t("editors.modeText.people", g)
      : owner
        ? t("editors.modeText.owner", { ...g, owner: owner.name })
        : t("editors.modeText.noOwner", g);
  return (
    <div className="stack-4" style={{ gap: 12 }}>
      <OptionList
        aria-label={t("editors.title", g)}
        layout={layout}
        value={value.mode}
        onValueChange={(mode) => onChange({ ...value, mode })}
        options={EDITORS_MODES.map((mode) => ({
          value: mode,
          leading: (
            <span className="audience-card__icon">
              <Icon name={EDITORS_ICON[mode]} size={20} />
            </span>
          ),
          title: t(`editors.mode.${mode}`, g),
          description: modeText(mode),
        }))}
      />
      {value.mode === "people" && (
        <AudiencePeoplePicker
          value={value}
          onChange={(next) => onChange({ ...value, ...next })}
          ownerUserId={ownerUserId}
          idPrefix={idPrefix}
          rolesHint={t("editors.rolesHint")}
          // Never "Only you, for now": with nobody picked, the administrators and who edits agents and talks to it
          // still edit (ADR 0085 addendum of 2026-11-17), as the "owner" choice says.
          ownerLine={owner ? t("audience.ownerAlways", { name: owner.name }) : undefined}
          everyRole
        />
      )}
      <span className="small muted">{t("editors.note", g)}</span>
    </div>
  );
}

/** Lazy-loaded people & roles picker kept out of initial `chat`/`home` bundles. */
export function AudiencePeoplePicker(props: AudiencePeoplePickerProps) {
  return (
    <Suspense fallback={null}>
      <LazyEditorsPeoplePicker {...props} />
    </Suspense>
  );
}
