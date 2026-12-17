import { useRoles } from "@dougbot/client";
import type { EditorsMode, EditorsValue } from "@dougbot/client/lib/audience";
import { agentGrammar } from "@dougbot/client/lib/grammar";
import { rolePicksInSight } from "@dougbot/client/lib/personal-view";
import { isEveryone, sortRoles } from "@dougbot/client/lib/roles";
import { isPersonal } from "@dougbot/client/lib/workspace-mode";
import {
  Avatar,
  Checkbox,
  fold,
  Icon,
  type IconName,
  OptionList,
  PickerHeading,
  RoleMark,
  SearchField,
  Token,
  TokenList,
} from "@dougbot/ui";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/components/org-context";
import { useDirectory } from "@/hooks/useDirectory";
import { RoleChecklist } from "./roles/RoleChecklist";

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

/**
 * The people and roles under "Only some people or roles": who always can (the owner), what's picked as tokens, and a
 * search over the workspace's roles and people with a check each. `within`: only these may be picked (an admin
 * narrowing someone's device takes people away, never adds them); `rolesHint` says what a role grants here.
 */
export function AudiencePeoplePicker({
  value,
  onChange,
  ownerUserId,
  idPrefix,
  within,
  rolesHint,
  ownerLine,
  everyRole = false,
}: {
  value: { userIds: string[]; roleIds?: string[] };
  onChange: (next: { userIds: string[]; roleIds: string[] }) => void;
  ownerUserId: string | null;
  idPrefix: string;
  within?: { userIds: string[]; roleIds: string[] };
  rolesHint: string;
  /**
   * The line about the owner, in place of the usual one ("Only you, for now" while nobody is picked): for a list where
   * others besides the owner always count too ("Who can edit").
   */
  ownerLine?: string;
  /** Every role to pick, in a personal workspace too (the agent page's own "Who can edit"). */
  everyRole?: boolean;
}) {
  const { t } = useTranslation();
  const { org, me } = useOrg();
  const dir = useDirectory(org.id);
  const owner = ownerUserId ? dir.memberById.get(ownerUserId) : undefined;
  const roles = useRoles(org.id);
  const [query, setQuery] = useState("");
  const picked = new Set(value.userIds);
  const pickedRoles = new Set(value.roleIds ?? []);
  const candidates = dir.members.filter(
    (m) => m.userId !== ownerUserId && (!within || within.userIds.includes(m.userId)),
  );
  // `everyone` ("Todos") is the first choice, not a role to pick. A personal workspace's family picks people, unless a
  // role is worth it or already picked (ADR 0159).
  const personal = isPersonal(org);
  const allRoles = roles.data?.roles ?? [];
  const roleCandidates =
    everyRole || rolePicksInSight(org, allRoles, value.roleIds ?? [])
      ? sortRoles(allRoles.filter((r) => !isEveryone(r) && (!within || within.roleIds.includes(r.id))))
      : [];
  const q = fold(query.trim());
  const rows = candidates.filter((m) => !q || fold(`${m.name} ${m.email} ${m.handle}`).includes(q));
  const roleRows = roleCandidates.filter((r) => !q || fold(r.name).includes(q));
  const toggle = (key: "userIds" | "roleIds", id: string, on: boolean) => {
    const next = new Set(value[key] ?? []);
    if (on) next.add(id);
    else next.delete(id);
    onChange({ userIds: value.userIds, roleIds: value.roleIds ?? [], [key]: [...next] });
  };
  // Without a role to pick (a personal workspace's family), the search is for people only.
  const peopleOnly = personal && roleCandidates.length === 0;
  const searchLabel = t(peopleOnly ? "audience.searchPeople" : "audience.search");
  const roleGroup = (
    <>
      <PickerHeading label={t("audience.roles")} description={rolesHint} />
      <RoleChecklist
        roles={roleRows}
        picked={pickedRoles}
        onToggle={(id, on) => toggle("roleIds", id, on)}
        idPrefix={idPrefix}
      />
    </>
  );
  return (
    <div className="people-picker">
      {owner && (
        <span className="small muted">
          {ownerLine ??
            (picked.size > 0 || pickedRoles.size > 0
              ? t("audience.ownerAlways", { name: owner.name })
              : ownerUserId === me.user.id
                ? t("audience.onlyYouForNow")
                : t("audience.onlyOwnerForNow", { name: owner.name }))}
        </span>
      )}
      {(picked.size > 0 || pickedRoles.size > 0) && (
        <TokenList label={t("audience.picked")}>
          {roleCandidates
            .filter((r) => pickedRoles.has(r.id))
            .map((r) => (
              <li key={r.id}>
                <Token
                  leading={<RoleMark color={r.color} icon={r.icon} size={18} />}
                  removeLabel={t("common.removeName", { name: r.name })}
                  onRemove={() => toggle("roleIds", r.id, false)}
                >
                  {r.name}
                </Token>
              </li>
            ))}
          {candidates
            .filter((m) => picked.has(m.userId))
            .map((m) => (
              <li key={m.userId}>
                <Token
                  leading={<Avatar kind="person" size="xs" name={m.name} imageUrl={m.image} />}
                  removeLabel={t("common.removeName", { name: m.name })}
                  onRemove={() => toggle("userIds", m.userId, false)}
                >
                  {m.name}
                </Token>
              </li>
            ))}
        </TokenList>
      )}
      <SearchField
        size="sm"
        aria-label={searchLabel}
        placeholder={searchLabel}
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        onClear={() => setQuery("")}
        clearLabel={t("filters.clearSearch")}
      />
      {/* biome-ignore lint/a11y/useSemanticElements: a scroll region, not a fieldset */}
      <div className="people-picker__results" role="region" aria-label={searchLabel}>
        {rows.length === 0 && roleRows.length === 0 ? (
          <p className="small muted">{t(peopleOnly ? "audience.noMatchPeople" : "audience.noMatch")}</p>
        ) : (
          <>
            {roleRows.length > 0 && !personal && roleGroup}
            {rows.length > 0 && (
              <>
                {roleRows.length > 0 && <PickerHeading label={t("audience.people")} />}
                {rows.map((m) => {
                  const id = `${idPrefix}-p-${m.userId.replace(/[^a-zA-Z0-9]/g, "-")}`;
                  return (
                    <label key={m.userId} htmlFor={id} className="scope-row">
                      <Checkbox
                        id={id}
                        checked={picked.has(m.userId)}
                        onCheckedChange={(on) => toggle("userIds", m.userId, on)}
                      />
                      <Avatar kind="person" size="sm" name={m.name} imageUrl={m.image} />
                      <span className="scope-row__text">
                        <span>{m.name}</span>
                        <span className="small muted">{m.email}</span>
                      </span>
                    </label>
                  );
                })}
              </>
            )}
            {/* A personal workspace's family picks people first (ADR 0159). */}
            {roleRows.length > 0 && personal && roleGroup}
          </>
        )}
      </div>
    </div>
  );
}
