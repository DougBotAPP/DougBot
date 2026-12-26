import type { OrgRole, Person } from "@dougbot/client";
import { useChangeRole, useSetMemberRoles } from "@dougbot/client";
import { firstName } from "@dougbot/client/lib/format";
import { useHeldWhile } from "@dougbot/client/lib/hold";
import { giveRole, PEOPLE_SEARCH_FROM, peopleWith, roleName } from "@dougbot/client/lib/roles";
import { fold } from "@dougbot/ui/search";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { StyleSheet, View } from "react-native";
import { Button, GroupedFooter, GroupedList, GroupedRow, SearchField, useToast } from "@/ui";
import { router } from "@/ui/navigation";
import { Gap, SettingsPage } from "../settings/parts";
import { Face } from "../shared/Face";
import { goBack, successHaptic, tapHaptic } from "../shared/parts";
import { givableRoles, givesRole, OWNER_ROLE } from "./logic";
import { ask, CargoMark, Gone, rolesHref, useFail, useMailLossAsk, useRolesData, useSetCargo, Waiting } from "./parts";

const nameCollator = new Intl.Collator();
const byName = (a: Person, b: Person) => nameCollator.compare(a.name, b.name);

function buildRolePositionMap(roles: readonly OrgRole[] | undefined): Map<string, number> {
  const map = new Map<string, number>();
  if (!roles) return map;
  for (let i = 0; i < roles.length; i++) {
    const r = roles[i] as OrgRole;
    if (r.kind !== "everyone") map.set(r.id, r.position);
  }
  return map;
}

function isBelowIndexed(
  viewer: { role: string; rank?: number | null; userId: string },
  person: Pick<Person, "userId" | "role" | "roleIds">,
  rolePos: ReadonlyMap<string, number>,
): boolean {
  if (viewer.role === "owner") return true;
  if (person.role === "owner") return false;
  if (person.userId === viewer.userId) return true;
  let rank = Number.POSITIVE_INFINITY;
  const ids = person.roleIds;
  if (ids) {
    for (let i = 0; i < ids.length; i++) {
      const pos = rolePos.get(ids[i] as string);
      if (pos !== undefined && pos < rank) rank = pos;
    }
  }
  return rank > (viewer.rank ?? Number.POSITIVE_INFINITY);
}

function filterIndexedPeople(indexed: readonly { person: Person; hay: string }[], query: string): Person[] {
  const trimmed = query.trim();
  if (!trimmed) return indexed.map((entry) => entry.person);
  const words = fold(trimmed).split(/\s+/);
  const out: Person[] = [];
  for (let i = 0; i < indexed.length; i++) {
    const entry = indexed[i] as { person: Person; hay: string };
    let ok = true;
    for (let j = 0; j < words.length; j++) {
      if (!entry.hay.includes(words[j] as string)) {
        ok = false;
        break;
      }
    }
    if (ok) out.push(entry.person);
  }
  return out;
}

/**
 * Taking a person out of a cargo: at once, with Desfazer in the toast; on oneself it asks first, since only someone
 * above gives it back.
 */
function useTakeOut() {
  const { t } = useTranslation();
  const toast = useToast();
  const fail = useFail();
  const { viewer } = useRolesData();
  const cargo = useSetCargo();
  const take = (role: OrgRole, name: string, p: Person) =>
    void cargo.run(p, role.id, false).then((done) => {
      if (!done) return;
      successHaptic();
      toast({
        title: t("mobile.roles.people.removed", { person: p.name, name }),
        icon: "check",
        action: { label: t("members.undo"), onPress: () => void cargo.run(p, role.id, true).catch(fail) },
      });
    }, fail);
  return {
    busy: cargo.busy,
    run: async (role: OrgRole, p: Person) => {
      const name = roleName(t, role);
      if (p.userId !== viewer.userId) return take(role, name, p);
      const sure = await ask(
        { title: t("mobile.roles.people.selfTitle", { name }), text: t("mobile.roles.people.selfText", { name }) },
        t("common.cancel"),
        t("rolesPage.remove"),
        true,
      );
      if (sure) take(role, name, p);
    },
  };
}

/**
 * A cargo's people (P8): Adicionar pessoas, then each person with an × that takes them out ("Tirar Carla de Suporte"),
 * or "Acima do seu cargo" for someone the viewer may not change. A search past eight.
 */
export function RolePeopleScreen({ roleId }: { roleId: string }) {
  const { t } = useTranslation();
  const { org, data, people, failed, error, retry, viewer } = useRolesData();
  const [query, setQuery] = useState("");
  const role = useMemo(() => data?.roles.find((r) => r.id === roleId), [data?.roles, roleId]);
  const rolePos = useMemo(() => buildRolePositionMap(data?.roles), [data?.roles]);
  const holdersIndexed = useMemo(() => {
    if (!role || !people) return [];
    const sorted = peopleWith(role, people).sort(byName);
    return sorted.map((person) => ({ person, hay: fold(`${person.name} ${person.email}`) }));
  }, [role, people]);
  const shown = useMemo(() => filterIndexedPeople(holdersIndexed, query), [holdersIndexed, query]);
  const takeOut = useTakeOut();
  const title = t("rolesPage.peopleTitle");
  if (!data || !people) return <Waiting title={title} failed={failed} error={error} retry={retry} />;
  if (!role) return <Gone title={title} />;
  const name = roleName(t, role);
  const giving = givesRole(org, role);
  return (
    <SettingsPage title={title} subtitle={name} locked={takeOut.busy}>
      {holdersIndexed.length > PEOPLE_SEARCH_FROM ? (
        <View style={styles.search}>
          <SearchField
            value={query}
            onChangeText={setQuery}
            placeholder={t("rolesPage.searchPeople")}
            accessibilityLabel={t("rolesPage.searchPeople")}
          />
        </View>
      ) : null}
      <Gap />
      <GroupedList>
        {giving ? (
          <GroupedRow
            icon="plus"
            label={t("rolesPage.addPeople")}
            onPress={() => router.push(rolesHref.tab("add", role.id))}
          />
        ) : null}
        {shown.map((p) => {
          const below = isBelowIndexed(viewer, p, rolePos);
          return (
            <GroupedRow
              key={p.userId}
              leading={<Face who={{ type: "person", id: p.userId }} size={30} live={false} />}
              label={p.userId === viewer.userId ? `${p.name}${t("common.youSuffix")}` : p.name}
              sub={p.email}
              subLines={2}
              media
              {...(giving && below
                ? {
                    remove: {
                      label: t("rolesPage.removeOf", { person: p.name, name }),
                      onPress: () => void takeOut.run(role, p),
                    },
                  }
                : below
                  ? {}
                  : { belowText: t("rolesPage.aboveYou") })}
            />
          );
        })}
      </GroupedList>
      {holdersIndexed.length === 0 ? <GroupedFooter>{t("rolesPage.nobody", { name })}</GroupedFooter> : null}
    </SettingsPage>
  );
}

/**
 * Adicionar a {{name}} (`owner`: make owners): who may get it, checked, then the docked Adicionar; the mailbox question
 * first when agents would lose one. Owners are made one by one, stopping at a refusal, as on the web.
 */
export function AddToRoleScreen({ roleId }: { roleId: string }) {
  const { t } = useTranslation();
  const fail = useFail();
  const toast = useToast();
  const { orgId, data, people: live, failed, error, retry, viewer } = useRolesData();
  const set = useSetMemberRoles(orgId);
  const change = useChangeRole(orgId);
  const askMail = useMailLossAsk();
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState(false);
  // Everyone as before Adicionar: the ones being added keep their rows while it adds and the screen goes back.
  const people = useHeldWhile(live, busy);
  const [query, setQuery] = useState("");
  const owner = roleId === OWNER_ROLE;
  const role = useMemo(() => data?.roles.find((r) => r.id === roleId), [data?.roles, roleId]);
  const rolePos = useMemo(() => buildRolePositionMap(data?.roles), [data?.roles]);
  const candidatesIndexed = useMemo(() => {
    if (!data || !people) return [];
    const list: Person[] = [];
    for (let i = 0; i < people.length; i++) {
      const p = people[i] as Person;
      if (owner) {
        if (p.role !== "owner") list.push(p);
      } else if (!(p.roleIds ?? []).includes(roleId) && isBelowIndexed(viewer, p, rolePos)) {
        list.push(p);
      }
    }
    list.sort(byName);
    return list.map((person) => ({ person, hay: fold(`${person.name} ${person.email}`) }));
  }, [data, people, owner, roleId, viewer, rolePos]);
  const shownCandidates = useMemo(() => filterIndexedPeople(candidatesIndexed, query), [candidatesIndexed, query]);
  const name = owner ? t("roles.owner") : role ? roleName(t, role) : "";
  const title = t("rolesPage.addTitle", { name });
  if (!data || !people) return <Waiting title={title} failed={failed} error={error} retry={retry} />;
  if (!owner && !role) return <Gone title={title} />;
  const add = async () => {
    setBusy(true);
    let stays = true;
    try {
      const ids = [...picked];
      let added = 0;
      let refused: unknown = null;
      if (owner) {
        for (const userId of ids) {
          try {
            await change.mutateAsync({ userId, role: "owner" });
            added++;
          } catch (e) {
            refused = e;
            break;
          }
        }
      } else {
        const seen = await askMail(roleId, ids, t("mobile.roles.mail.addAnyway"));
        if (seen === null) return;
        ({ added, failed: refused } = await giveRole(people, ids, roleId, (v) =>
          set.mutateAsync({ ...v, mailLossSeen: seen }),
        ));
      }
      if (added > 0) {
        successHaptic();
        toast({ title: t("rolesPage.added", { count: added, name }), icon: "check" });
      }
      if (refused) fail(refused);
      else {
        stays = false;
        goBack();
      }
    } catch (e) {
      fail(e);
    } finally {
      if (stays) setBusy(false);
    }
  };
  return (
    <SettingsPage
      title={title}
      locked={busy}
      bottom={
        <Button
          variant="primary"
          size="md"
          label={picked.size ? t("rolesPage.addCount", { count: picked.size }) : t("rolesPage.add")}
          disabled={picked.size === 0}
          loading={busy}
          onPress={() => void add()}
        />
      }
    >
      <GroupedFooter>{t("rolesPage.addSub")}</GroupedFooter>
      {candidatesIndexed.length > PEOPLE_SEARCH_FROM ? (
        <View style={styles.search}>
          <SearchField
            value={query}
            onChangeText={setQuery}
            placeholder={t("rolesPage.searchPeople")}
            accessibilityLabel={t("rolesPage.searchPeople")}
          />
        </View>
      ) : null}
      <Gap />
      <GroupedList>
        {shownCandidates.map((p) => (
          <GroupedRow
            key={p.userId}
            leading={<Face who={{ type: "person", id: p.userId }} size={30} live={false} />}
            label={p.name}
            sub={p.email}
            subLines={2}
            media
            checked={picked.has(p.userId)}
            onPress={() => {
              tapHaptic();
              setPicked((now) => {
                const next = new Set(now);
                if (!next.delete(p.userId)) next.add(p.userId);
                return next;
              });
            }}
          />
        ))}
      </GroupedList>
      {candidatesIndexed.length === 0 ? <GroupedFooter>{t("rolesPage.noOneLeft", { name })}</GroupedFooter> : null}
    </SettingsPage>
  );
}

/**
 * Cargos de Carla (P11), from Membros: a switch per cargo the viewer may give, each saving on its own (the mailbox
 * question first when it would take one), every switch off while one saves. Todos is everyone's: said under them.
 */
export function PersonRolesScreen({ userId }: { userId: string }) {
  const { t } = useTranslation();
  const fail = useFail();
  const { data, people, failed, error, retry, viewer } = useRolesData();
  const cargo = useSetCargo();
  const person = useMemo(() => people?.find((p) => p.userId === userId), [people, userId]);
  const roles = useMemo(() => (data ? givableRoles(data.roles) : []), [data]);
  const heldRoleIds = useMemo(() => new Set(person?.roleIds ?? []), [person?.roleIds]);
  const title = person ? t("members.rolesOf", { name: firstName(person.name) }) : t("rolesPage.rolesCta");
  if (!data || !people) return <Waiting title={title} failed={failed} error={error} retry={retry} />;
  if (!person) return <Gone title={title} />;
  const flip = async (role: OrgRole, on: boolean) => {
    if (!on && person.userId === viewer.userId) {
      const name = roleName(t, role);
      const sure = await ask(
        { title: t("mobile.roles.people.selfTitle", { name }), text: t("mobile.roles.people.selfText", { name }) },
        t("common.cancel"),
        t("rolesPage.remove"),
        true,
      );
      if (!sure) return;
    }
    try {
      if (await cargo.run(person, role.id, on)) successHaptic();
    } catch (e) {
      fail(e);
    }
  };
  return (
    <SettingsPage title={title} locked={cargo.busy}>
      <Gap />
      <GroupedList>
        {roles.map((r) => {
          const on = heldRoleIds.has(r.id);
          return (
            <GroupedRow
              key={r.id}
              leading={<CargoMark role={r} size={30} />}
              label={r.name}
              labelLines={0}
              media
              toggle={on}
              disabled={cargo.busy}
              onPress={() => void flip(r, !on)}
            />
          );
        })}
      </GroupedList>
      <GroupedFooter>{roles.length ? t("members.everyoneNote") : t("members.noRolesToGive")}</GroupedFooter>
    </SettingsPage>
  );
}

const styles = StyleSheet.create({
  search: { paddingTop: 10 },
});
