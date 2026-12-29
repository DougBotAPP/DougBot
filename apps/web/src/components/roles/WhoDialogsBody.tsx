import type { Channel, OrgRole, OrgRoles, Person } from "@dougbot/client";
import { channelMembersQuery, keys, useApi, useSetRowHolders } from "@dougbot/client";
import { errorText } from "@dougbot/client/lib/errors";
import type { RolePermission } from "@dougbot/client/lib/permissions";
import {
  COMPUTERS_ROW,
  channelLeavers,
  holdersAfter,
  isEveryone,
  levelOn,
  ROLES_SEARCH_FROM,
  rowChanges,
  rowHolders,
  sortRoles,
  writableRoles,
} from "@dougbot/client/lib/roles";
import {
  Alert,
  Button,
  Checkbox,
  Dialog,
  DialogBody,
  DialogFooter,
  fold,
  Icon,
  type IconName,
  Locked,
  OptionList,
  RoleMark,
  SearchField,
} from "@dougbot/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/components/org-context";
import { Names } from "./parts";
import type { WhoCanState } from "./WhoDialogs";

const isAdmin = (r: OrgRole) => !isEveryone(r) && r.permissions.includes("administrator");

/**
 * The cargos to tick in a "Quem…" dialog: a mark, the name and how many hold it. An Administrador cargo is ticked and
 * can't change (it may everything), one above the viewer shows as it is. A search past 8, the list scrolling at 320.
 */
function RoleTicks({
  roles,
  ticked,
  onToggle,
  fixed,
  idPrefix,
}: {
  roles: readonly OrgRole[];
  ticked: ReadonlySet<string>;
  onToggle: (roleId: string, on: boolean) => void;
  /** Why a cargo can't be ticked or unticked here, and how it shows; none: it can. */
  fixed: (role: OrgRole) => { on: boolean; note: string } | null;
  idPrefix: string;
}) {
  const { t } = useTranslation();
  const [query, setQuery] = useState("");
  const q = fold(query.trim());
  const shown = roles.filter((r) => !q || fold(r.name).includes(q));
  return (
    <div className="roles-ticks">
      {roles.length > ROLES_SEARCH_FROM && (
        <SearchField
          size="sm"
          value={query}
          placeholder={t("rolesPage.search")}
          aria-label={t("rolesPage.search")}
          onChange={(e) => setQuery(e.target.value)}
          onClear={() => setQuery("")}
          clearLabel={t("filters.clearSearch")}
        />
      )}
      <div className="roles-ticks__list">
        {shown.map((r) => {
          const id = `${idPrefix}-${r.id}`;
          const f = fixed(r);
          return (
            <label key={r.id} htmlFor={id} className="scope-row roles-tick" data-off={f ? "" : undefined}>
              <Checkbox
                id={id}
                checked={f ? f.on : ticked.has(r.id)}
                disabled={f !== null}
                onCheckedChange={(on) => onToggle(r.id, on)}
              />
              <RoleMark color={r.color} icon={r.icon} size={26} />
              <span className="scope-row__text">
                <span>{r.name}</span>
                <span className="small muted">{t("rolesPage.people", { count: r.people })}</span>
              </span>
              {f?.note && <span className="roles-tick__note">{f.note}</span>}
            </label>
          );
        })}
        {shown.length === 0 && <p className="small muted">{t("rolesPage.noMatch", { q: query.trim() })}</p>}
      </div>
    </div>
  );
}

/** A dialog's lines under its choice: what always holds ("Donos sempre podem.") and the live one, its room kept. */
function Lines({ quiet = [], live }: { quiet?: { icon: IconName; text: ReactNode }[]; live: ReactNode }) {
  return (
    <div className="roles-lines">
      {quiet.map((q, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: a fixed list of lines
        <p key={i} className="roles-line ac-iconline">
          <Icon name={q.icon} size={16} />
          <span>{q.text}</span>
        </p>
      ))}
      <p className="roles-line roles-line--live ac-iconline" aria-live="polite">
        <Icon name="members" size={16} />
        <span>{live}</span>
      </p>
    </div>
  );
}

/** A live line naming people: "Deixam de poder: Carla, Diego e mais 3.", the viewer first, as "você". */
function PeopleLine({ prefix, people }: { prefix: string; people: readonly Person[] }) {
  const { t } = useTranslation();
  const { me } = useOrg();
  const names = [...people]
    .sort((a, b) => Number(b.userId === me.user.id) - Number(a.userId === me.user.id))
    .map((p) => (p.userId === me.user.id ? t("common.you") : p.name));
  return (
    <>
      {prefix} <Names names={names} bold />.
    </>
  );
}

/** The computers' steps past none (`COMPUTER_STEPS`) as the sentences say them. */
const STEP_WITH = ["ownBrowser", "ownComputer", "anyBrowser", "anyComputer"] as const;
const stepWith = (step: number) => STEP_WITH[step - 1] ?? "ownBrowser";

export function WhoCanBody({
  state: s,
  onClose,
  data,
  people,
}: {
  state: WhoCanState;
  onClose: () => void;
  data: OrgRoles;
  people: Person[];
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const save = useSetRowHolders(org.id, true);
  const [c, setChoice] = useState({ everyone: s.everyone, ticked: new Set(s.ticked) });
  const roles = sortRoles(data.roles.filter((r) => !isEveryone(r)));
  const computers = s.row === COMPUTERS_ROW;
  const holders = rowHolders(data.roles, s.row, c, { keep: s.keep, low: s.low, from: s.from });
  const changes = rowChanges(data.roles, s.row, holders);
  const after = holdersAfter(people, data.roles, s.row, holders);
  const writable = new Set(writableRoles(data.roles).map((r) => r.id));
  const others = roles.filter((r) => r.id !== s.from?.id);
  const title = computers
    ? t("rolesPage.who.computersTitle", { what: t(`rolesPage.computer.with.${stepWith(s.keep)}`) })
    : t("rolesPage.who.title", { short: t(`permissions.${s.row as RolePermission}.short`) });
  const live =
    after.losing.length > 0 ? (
      <PeopleLine prefix={t("rolesPage.who.losing")} people={after.losing} />
    ) : after.gaining.length > 0 && c.everyone ? (
      t("rolesPage.who.everyoneGains")
    ) : after.gaining.length > 0 ? (
      <PeopleLine prefix={t("rolesPage.who.gaining")} people={after.gaining} />
    ) : (
      t("rolesPage.who.nobody")
    );
  // The computers' ladder also says where Todos goes.
  const step =
    computers && !c.everyone
      ? s.low > 0
        ? t("rolesPage.who.computersLow", { what: t(`rolesPage.computer.with.${stepWith(s.low)}`) })
        : t("rolesPage.who.computersNone")
      : null;
  return (
    <Dialog
      open
      onOpenChange={(next) => !next && !save.isPending && onClose()}
      title={title}
      closeLabel={t("common.close")}
      width={480}
    >
      <Locked when={save.isPending}>
        <DialogBody>
          <OptionList
            attached
            aria-label={title}
            value={c.everyone ? "everyone" : "some"}
            onValueChange={(v) => setChoice({ ...c, everyone: v === "everyone" })}
            options={[
              { value: "everyone", title: t("rolesPage.everyoneName"), description: t("rolesPage.who.everyoneDesc") },
              {
                value: "some",
                title: t("rolesPage.who.some"),
                children:
                  others.length === 0 ? (
                    <p className="small muted">{t("rolesPage.who.noRoles")}</p>
                  ) : (
                    <RoleTicks
                      roles={roles}
                      ticked={c.ticked}
                      idPrefix="who-can"
                      onToggle={(id, on) => {
                        const ticked = new Set(c.ticked);
                        if (on) ticked.add(id);
                        else ticked.delete(id);
                        setChoice({ ...c, ticked });
                      }}
                      fixed={(r) =>
                        isAdmin(r)
                          ? { on: true, note: t("permissions.administrator.title") }
                          : !writable.has(r.id)
                            ? { on: levelOn(r.permissions, s.row) >= s.keep, note: t("rolesPage.aboveYou") }
                            : null
                      }
                    />
                  ),
              },
            ]}
          />
          <Lines
            quiet={[
              ...(step ? [{ icon: "audienceEveryone" as const, text: step }] : []),
              { icon: "audienceOwner", text: t("rolesPage.who.owners") },
            ]}
            live={live}
          />
          {save.isError && <Alert>{errorText(t, save.error)}</Alert>}
        </DialogBody>
      </Locked>
      <DialogFooter bar>
        <Button onClick={onClose} disabled={save.isPending}>
          {t("common.cancel")}
        </Button>
        <Button
          variant="primary"
          disabled={!changes}
          loading={save.isPending}
          onClick={() => save.mutate({ row: s.row, holders }, { onSuccess: onClose })}
        >
          {save.isError ? t("common.retry") : t("common.save")}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}

/** Who sees a channel, as a "Quem vê" dialog sets it. */
type SeesMode = "everyone" | "some" | "private";

export function WhoSeesBody({
  channel: c,
  start,
  onClose,
  data,
  people,
}: {
  channel: Channel;
  start: ReadonlySet<string>;
  onClose: () => void;
  data: OrgRoles;
  people: Person[];
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const api = useApi();
  const qc = useQueryClient();
  const [mode, setMode] = useState<SeesMode>("some");
  const [ticked, setTicked] = useState<Set<string>>(() => new Set(start));
  const save = useMutation({
    meta: { silent: true },
    mutationFn: (input: { visibility: "public" | "private"; audienceRoleIds: string[] }) =>
      api.chat.update(org.id, c.id, input),
    onSettled: () =>
      Promise.all([
        qc.invalidateQueries({ queryKey: keys.channels(org.id) }),
        qc.invalidateQueries({ queryKey: keys.roles(org.id) }),
      ]),
  });
  const members = useQuery(channelMembersQuery(api, org.id, c.id));
  const memberIds = (members.data ?? []).filter((m) => m.type === "person").map((m) => m.id);
  const roles = sortRoles(data.roles.filter((r) => !isEveryone(r)));
  // Administrador sees every channel (ADR 0151). Any other cargo is the viewer's to tick: a channel's cargos have no
  // rank rule, as its own "Quem pode entrar" has none.
  const picked = roles.filter((r) => ticked.has(r.id) && !isAdmin(r)).map((r) => r.id);
  const next =
    mode === "everyone"
      ? { visibility: "public" as const, audienceRoleIds: [] }
      : { visibility: "private" as const, audienceRoleIds: mode === "some" ? picked : [] };
  const moved = channelLeavers(c, next, memberIds, people, data.roles);
  const live =
    mode === "everyone" ? (
      t("rolesPage.channels.openAllText")
    ) : moved.leave.length > 0 ? (
      <PeopleLine prefix={t("rolesPage.channels.leave")} people={moved.leave} />
    ) : moved.unsee.length > 0 ? (
      <PeopleLine prefix={t("rolesPage.sees.unsee")} people={moved.unsee} />
    ) : (
      t("rolesPage.who.nobody")
    );
  const title = t("rolesPage.sees.title", { channel: c.name });
  const changed =
    c.visibility !== next.visibility ||
    [...(c.audienceRoleIds ?? [])].sort().join() !== [...next.audienceRoleIds].sort().join();
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && !save.isPending && onClose()}
      title={title}
      closeLabel={t("common.close")}
      width={480}
    >
      <Locked when={save.isPending}>
        <DialogBody>
          <OptionList<SeesMode>
            attached
            aria-label={title}
            value={mode}
            onValueChange={setMode}
            options={[
              { value: "everyone", title: t("rolesPage.everyoneName"), description: t("newChannel.publicDesc") },
              {
                value: "some",
                title: t("rolesPage.who.some"),
                children: (
                  <RoleTicks
                    roles={roles}
                    ticked={ticked}
                    idPrefix="who-sees"
                    onToggle={(id, on) =>
                      setTicked((s) => {
                        const n = new Set(s);
                        if (on) n.add(id);
                        else n.delete(id);
                        return n;
                      })
                    }
                    fixed={(r) => (isAdmin(r) ? { on: true, note: t("permissions.administrator.title") } : null)}
                  />
                ),
              },
              { value: "private", title: t("rolesPage.sees.private"), description: t("rolesPage.sees.privateDesc") },
            ]}
          />
          <Lines live={live} />
          {save.isError && <Alert>{errorText(t, save.error)}</Alert>}
        </DialogBody>
      </Locked>
      <DialogFooter bar>
        <Button onClick={onClose} disabled={save.isPending}>
          {t("common.cancel")}
        </Button>
        <Button
          variant="primary"
          disabled={!changed || (mode === "some" && picked.length === 0)}
          loading={save.isPending}
          onClick={() => save.mutate(next, { onSuccess: onClose })}
        >
          {save.isError ? t("common.retry") : t("common.save")}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
