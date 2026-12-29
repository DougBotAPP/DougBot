import { useRoles } from "@dougbot/client";
import { rolePicksInSight } from "@dougbot/client/lib/personal-view";
import { isEveryone, sortRoles } from "@dougbot/client/lib/roles";
import { isPersonal } from "@dougbot/client/lib/workspace-mode";
import { Avatar, Checkbox, fold, PickerHeading, RoleMark, SearchField, Token, TokenList } from "@dougbot/ui";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/components/org-context";
import { useDirectory } from "@/hooks/useDirectory";
import { RoleChecklist } from "./roles/RoleChecklist";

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
}: {
  value: { userIds: string[]; roleIds?: string[] };
  onChange: (next: { userIds: string[]; roleIds: string[] }) => void;
  ownerUserId: string | null;
  idPrefix: string;
  within?: { userIds: string[]; roleIds: string[] };
  rolesHint: string;
}) {
  const { t } = useTranslation();
  const { org, me } = useOrg();
  const dir = useDirectory(org.id);
  const owner = ownerUserId ? dir.memberById.get(ownerUserId) : undefined;
  const roles = useRoles(org.id);
  const [query, setQuery] = useState("");
  const picked = new Set(value.userIds);
  const pickedRoles = new Set(value.roleIds ?? []);
  const users = within && new Set(within.userIds);
  const allowedRoles = within && new Set(within.roleIds);
  const candidates = dir.members.filter((m) => m.userId !== ownerUserId && (!users || users.has(m.userId)));
  // `everyone` ("Todos") is the first choice, not a role to pick. A personal workspace's family picks people, unless a
  // role is worth it or already picked (ADR 0159).
  const personal = isPersonal(org);
  const allRoles = roles.data?.roles ?? [];
  const roleCandidates = rolePicksInSight(org, allRoles, value.roleIds ?? [])
    ? sortRoles(allRoles.filter((r) => !isEveryone(r) && (!allowedRoles || allowedRoles.has(r.id))))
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
          {picked.size > 0 || pickedRoles.size > 0
            ? t("audience.ownerAlways", { name: owner.name })
            : ownerUserId === me.user.id
              ? t("audience.onlyYouForNow")
              : t("audience.onlyOwnerForNow", { name: owner.name })}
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
