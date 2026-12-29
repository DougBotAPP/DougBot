import { type OrgRole, roleSeesBoard } from "@dougbot/client";
import { memo, useCallback, useEffect, useMemo, useRef } from "react";
import { useTranslation } from "react-i18next";
import { ScrollView, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { GroupedHeader, GroupedList, GroupedRow, RoleMark, useTheme } from "@/ui";
import { goBack, PushedHeader } from "../shared/parts";
import { updateEditRoles, useEditRolesPick } from "./edit-roles";
import { useCustomRoles } from "./hooks";
import { toggledEditRoles } from "./logic";

const EditRoleRow = memo(function EditRoleRow({
  role,
  sees,
  checked,
  cantSeeText,
  onToggle,
}: {
  role: OrgRole;
  sees: boolean;
  checked: boolean;
  cantSeeText: string;
  onToggle: (roleId: string) => void;
}) {
  const onPress = useCallback(() => onToggle(role.id), [onToggle, role.id]);
  return (
    <GroupedRow
      leading={<RoleMark color={role.color} icon={role.icon} size={22} />}
      label={role.name}
      {...(sees ? {} : { sub: cantSeeText })}
      checked={checked}
      faint={!sees}
      disabled={!sees}
      onPress={onPress}
    />
  );
});

/**
 * "Who edits › Some roles…", pushed over Share or New dashboard (ADR 0135 §8): the workspace's roles to check; people
 * holding a checked one edit the board when they also see it. A role whose people don't see it is shown, faint, with
 * why, and can't be checked. Each change goes back to the form at once; "Done" goes back to it.
 */
export function EditRolesScreen() {
  const { t } = useTranslation();
  const { colors: c } = useTheme();
  const insets = useSafeAreaInsets();
  const roles = useCustomRoles();
  const pick = useEditRolesPick();
  // Opened with no form under it (its address on its own): nothing to pick for.
  useEffect(() => {
    if (!pick) goBack();
  }, [pick]);
  const editRoleSet = useMemo(() => new Set(pick?.editRoleIds ?? []), [pick?.editRoleIds]);
  const visibleRoleSet = useMemo(
    () => (pick?.audience === "roles" ? new Set(pick.roleIds) : null),
    [pick?.audience, pick?.roleIds],
  );
  const editRoleIdsRef = useRef<string[] | null>(null);
  editRoleIdsRef.current = pick?.editRoleIds ?? null;
  const handleToggle = useCallback((roleId: string) => {
    const ids = editRoleIdsRef.current;
    if (ids) updateEditRoles(toggledEditRoles(ids, roleId));
  }, []);
  const cantSeeText = t("dashboards.edit.cantSee");
  return (
    <View style={[styles.screen, { backgroundColor: c.grouped }]}>
      <PushedHeader
        title={t("dashboards.edit.label")}
        solid={false}
        grouped
        action={{ label: t("mobile.common.done"), onPress: goBack }}
      />
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        contentContainerStyle={[styles.in, { paddingBottom: 24 + insets.bottom }]}
      >
        {pick ? (
          <>
            <GroupedHeader
              hint={{
                name: t("common.about", { label: t("dashboards.edit.roles") }),
                text: t("dashboards.edit.rolesNote"),
              }}
            >
              {t("dashboards.edit.roles")}
            </GroupedHeader>
            <GroupedList>
              {roles.map((r) => {
                const sees = visibleRoleSet !== null ? visibleRoleSet.has(r.id) : roleSeesBoard(pick, r.id);
                return (
                  <EditRoleRow
                    key={r.id}
                    role={r}
                    sees={sees}
                    checked={editRoleSet.has(r.id)}
                    cantSeeText={cantSeeText}
                    onToggle={handleToggle}
                  />
                );
              })}
            </GroupedList>
          </>
        ) : null}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  in: { paddingHorizontal: 16, paddingTop: 4 },
});
