import type { VaultConnection, VaultItem, VaultItemPatch, VaultScope, VaultUse } from "@dougbot/client";
import { relativeTime } from "@dougbot/client/lib/format";
import { modeKey } from "@dougbot/client/lib/workspace-mode";
import {
  Button,
  DetailsDialog,
  DetailsSection,
  Dialog,
  DialogFooter,
  Field,
  Input,
  Locked,
  SettingNote,
} from "@dougbot/ui";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { ActorAvatar } from "@/components/AgentAvatar";
import { LoadingList } from "@/components/Loading";
import { useOrg } from "@/components/org-context";
import { useDirectory } from "@/hooks/useDirectory";
import { useToast } from "@/lib/toast";
import { useVaultItemActions } from "./data";
import { CONTACT_FIELDS, hostOf, vaultOrigin } from "./lib";
import { AccessBlock } from "./VaultAccess";
import {
  cleanContact,
  draftErrors,
  draftOf,
  ItemChips,
  type ItemDraft,
  ItemFields,
  ScopeLine,
  VaultTile,
} from "./VaultItemDialog";

/**
 * A saved value, always behind its dots: once saved it never comes back to a screen (ADR 0144 §2). Whoever manages it
 * types a new one in its place (Change); `value` non-null is that new value being typed.
 */
function SecretValue({
  item,
  canChange,
  value,
  onValue,
  error,
}: {
  item: VaultItem;
  canChange: boolean;
  value: string | null;
  onValue: (value: string | null) => void;
  error?: string;
}) {
  const { t } = useTranslation();
  const label = t(item.kind === "login" ? "vault.field.password" : "vault.field.value");
  if (value !== null)
    return (
      <Field
        label={label}
        error={error}
        hint={{ name: t("common.about", { label: label }), text: error ? undefined : t("vault.item.newValueHelp") }}
      >
        <span className="vlt-secret__change">
          <Input
            type="password"
            value={value}
            autoComplete="new-password"
            spellCheck={false}
            placeholder={t(item.kind === "login" ? "vault.item.newPassword" : "vault.item.newValue")}
            onChange={(e) => onValue(e.target.value)}
            data-1p-ignore
          />
          <Button variant="ghost" onClick={() => onValue(null)}>
            {t("vault.item.keepValue")}
          </Button>
        </span>
      </Field>
    );
  return (
    <div className="ac-field">
      <span className="ac-field__label">{label}</span>
      {/* biome-ignore lint/a11y/useSemanticElements: the value and what acts on it, named as one */}
      <div className="vlt-secret" role="group" aria-label={label}>
        {item.hasSecret ? (
          <span className="vlt-secret__value">
            <span className="vlt-secret__dots" aria-hidden="true">
              ••••••••••
            </span>
            <span className="ac-visually-hidden">{t("vault.item.hidden")}</span>
            {item.keyHint && <span className="vlt-secret__hint">{t("vault.item.endsIn", { hint: item.keyHint })}</span>}
          </span>
        ) : (
          <span className="vlt-secret__value vlt-secret__value--none">{t("vault.item.noValue")}</span>
        )}
        <span className="vlt-secret__acts">
          {canChange && (
            <Button variant="link" onClick={() => onValue("")}>
              {item.hasSecret ? t("vault.item.change") : t("vault.item.add")}
            </Button>
          )}
        </span>
      </div>
      {error ? (
        <span className="ac-field__error">{error}</span>
      ) : (
        canChange && item.hasSecret && <span className="ac-field__example">{t("vault.item.sealedHelp")}</span>
      )}
    </div>
  );
}

/** One use: who, where, for whom and when. */
function UseRow({ use }: { use: VaultUse }) {
  const { t, i18n } = useTranslation();
  const { org } = useOrg();
  const dir = useDirectory(org.id);
  const agent = use.agentId ? (dir.anyAgent(use.agentId)?.name ?? t("channel.unknownAgent")) : null;
  const person = use.userId ? (dir.memberById.get(use.userId)?.name ?? t("channel.unknownPerson")) : null;
  const who = agent ?? person ?? t("channel.unknownPerson");
  const host = hostOf(use.origin);
  const line =
    use.action === "fill"
      ? host
        ? t("vault.use.fill", { agent: who, host })
        : t("vault.use.fillSomewhere", { agent: who })
      : use.action === "key"
        ? t("vault.use.key", { agent: who })
        : t(`vault.use.${use.action}`, { who });
  const behalf = use.onBehalfOfUserId ? dir.memberById.get(use.onBehalfOfUserId)?.name : undefined;
  const whom = behalf
    ? t("vault.use.for", { name: behalf })
    : use.routineName
      ? t("vault.use.routine", { name: use.routineName })
      : null;
  const meta = [whom, relativeTime(t, i18n.language, use.at)].filter(Boolean);
  return (
    <li className="vlt-use">
      <ActorAvatar
        actor={use.agentId ? { type: "agent", id: use.agentId } : { type: "person", id: use.userId ?? "" }}
        name={who}
        size="sm"
      />
      <span className="vlt-use__text">
        <b>{line}</b>
        <small>{meta.join(" · ")}</small>
      </span>
    </li>
  );
}

export interface VaultItemDialogBodyProps {
  item: VaultItem;
  uses: VaultUse[] | undefined;
  usesLoading: boolean;
  /** The item's details didn't load: its uses are unknown, not none. */
  usesFailed: boolean;
  /** A contact whose fields haven't come yet (or didn't load): no form until they do. */
  fieldsPending: boolean;
  /** A contact whose saved fields can't be read on the server: who manages it types them again. */
  unreadable: boolean;
  /** This person may move it between Personal and Team. */
  movable: boolean;
  connection: VaultConnection | undefined;
  onClose: () => void;
}

export function VaultItemDialogBody({
  item,
  uses,
  usesLoading,
  usesFailed,
  fieldsPending,
  unreadable,
  movable,
  connection,
  onClose,
}: VaultItemDialogBodyProps) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const toast = useToast();
  const actions = useVaultItemActions(org.id);
  const external = item.connectionId !== null;
  const editable = item.can.edit;
  const [draft, setDraft] = useState<ItemDraft>(() => draftOf(item));
  const [secret, setSecret] = useState<string | null>(null);
  const [tried, setTried] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [moving, setMoving] = useState(false);
  const moveTo: VaultScope = item.scope === "team" ? "personal" : "team";
  const moveLabel = moveTo === "team" ? t(modeKey(org, "vault.move.toTeam")) : t("vault.move.toPersonal");
  const patch = patchOf(item, draft, secret, external);
  const dirty = Object.keys(patch).length > 0;
  const errors = tried ? draftErrors(t, item.kind, draft, secret ?? undefined, secret !== null) : {};
  const source = item.sourceName ?? connection?.name ?? "";

  const save = async () => {
    setTried(true);
    if (Object.keys(draftErrors(t, item.kind, draft, secret ?? undefined, secret !== null)).length > 0) return;
    const saved = await actions.update(item.id, patch);
    if (!saved) return;
    toast.show(t("vault.item.saved"));
    onClose();
  };
  const setAccess = async (next: VaultItem["access"]) => {
    const saved = await actions.update(item.id, { access: next });
    if (saved) toast.show(t("vault.access.saved"));
    return saved !== null;
  };
  const follow = async (on: boolean) => {
    const saved = await actions.update(item.id, on ? { accessFromConnection: true } : { access: item.access });
    if (saved) toast.show(t("vault.access.saved"));
  };
  const move = async () => {
    if (!(await actions.move(item.id, moveTo))) return;
    setMoving(false);
    toast.show(t("vault.move.moved"));
    onClose();
  };
  const remove = async () => {
    if (!(await actions.remove(item.id))) return;
    setDeleting(false);
    toast.show(t("vault.item.deleted", { title: item.title }));
    onClose();
  };

  return (
    <DetailsDialog
      open
      onOpenChange={(o) => !o && onClose()}
      closeLabel={t("common.close")}
      unsaved={dirty}
      className="vlt-details"
      size="lg"
      title={item.title}
      icon={<VaultTile kind={item.kind} size="lg" />}
      subtitle={
        <span className="vlt-details__sub">
          <span>{t(`vault.kind.${item.kind}`)}</span>
          <span aria-hidden="true">·</span>
          <span>{item.scope === "team" ? t(modeKey(org, "vault.scope.team")) : t("vault.scope.personal")}</span>
          <ItemChips item={item} />
        </span>
      }
      footer={
        editable ? (
          <>
            {item.can.delete && (
              <Button
                variant="ghost"
                icon="trash"
                className="ac-btn--danger vlt-foot__start"
                onClick={() => setDeleting(true)}
              >
                {t("vault.item.delete")}
              </Button>
            )}
            <Button onClick={onClose}>{t("common.cancel")}</Button>
            <Button
              variant="primary"
              disabled={!dirty || actions.updating || fieldsPending}
              loading={actions.updating}
              onClick={() => void save()}
            >
              {t("common.save")}
            </Button>
          </>
        ) : (
          <Button onClick={onClose}>{t("common.close")}</Button>
        )
      }
    >
      <div className="vlt-layout">
        <Locked when={actions.updating}>
          <div className="vlt-details__main">
            {external && editable && <SettingNote icon="plug">{t("vault.item.editIn", { source })}</SettingNote>}
            {item.missing && <SettingNote icon="alert">{t("vault.item.missingText", { source })}</SettingNote>}
            {unreadable && <SettingNote icon="alert">{t("vault.item.unreadable")}</SettingNote>}
            {fieldsPending ? (
              usesFailed ? (
                <p className="vlt-uses__none">{t("common.loadFailed")}</p>
              ) : (
                <LoadingList count={3} />
              )
            ) : (
              <ItemFields
                kind={item.kind}
                draft={draft}
                onDraft={(p) => setDraft((d) => ({ ...d, ...p }))}
                readOnly={!editable}
                locked={external}
                errors={errors}
                secret={
                  item.kind === "contact" ? null : (
                    <SecretValue
                      item={item}
                      canChange={editable && !external}
                      value={secret}
                      onValue={setSecret}
                      error={errors.secret}
                    />
                  )
                }
              />
            )}
          </div>
          {/* The fields on the left; who has access and its recent uses beside them (ADR 0144 §7). */}
          <aside className="vlt-aside">
            <DetailsSection title={t("vault.access.title")}>
              <ScopeLine scope={item.scope} />
              {movable && (
                <Button size="sm" className="vlt-move" disabled={actions.moving} onClick={() => setMoving(true)}>
                  {moveLabel}
                </Button>
              )}
              <AccessBlock
                scope={item.scope}
                access={item.access}
                editable={editable && !item.accessFromConnection}
                saving={actions.updating}
                onChange={setAccess}
              >
                {external && editable && (
                  <div className="vlt-access__follow">
                    <span className="small muted">
                      {item.accessFromConnection
                        ? t("vault.access.follows", { source })
                        : t("vault.access.own", { source })}
                    </span>
                    <Button
                      size="sm"
                      disabled={actions.updating}
                      onClick={() => void follow(!item.accessFromConnection)}
                    >
                      {item.accessFromConnection ? t("vault.access.changeHere") : t("vault.access.useConnection")}
                    </Button>
                  </div>
                )}
              </AccessBlock>
            </DetailsSection>
            <DetailsSection title={t("vault.use.title")} count={uses?.length || undefined}>
              {usesLoading && !uses ? (
                <LoadingList count={2} />
              ) : usesFailed && !uses ? (
                <p className="vlt-uses__none">{t("common.loadFailed")}</p>
              ) : uses && uses.length > 0 ? (
                <ul className="vlt-uses">
                  {uses.map((u) => (
                    <UseRow key={u.id} use={u} />
                  ))}
                </ul>
              ) : (
                <p className="vlt-uses__none">{t("vault.use.none")}</p>
              )}
            </DetailsSection>
          </aside>
        </Locked>
      </div>
      {moving && (
        <Dialog
          open
          onOpenChange={setMoving}
          title={t("vault.move.title", { title: item.title })}
          description={t(moveTo === "team" ? "vault.move.toTeamText" : "vault.move.toPersonalText")}
          closeLabel={t("common.close")}
          width={440}
        >
          <DialogFooter>
            <Button onClick={() => setMoving(false)}>{t("common.cancel")}</Button>
            <Button variant="primary" loading={actions.moving} disabled={actions.moving} onClick={() => void move()}>
              {moveLabel}
            </Button>
          </DialogFooter>
        </Dialog>
      )}
      {deleting && (
        <Dialog
          open
          onOpenChange={setDeleting}
          title={t("vault.item.deleteTitle", { title: item.title })}
          description={t("vault.item.deleteText")}
          closeLabel={t("common.close")}
          width={440}
        >
          <DialogFooter>
            <Button onClick={() => setDeleting(false)}>{t("common.cancel")}</Button>
            <Button
              variant="danger"
              loading={actions.removing}
              disabled={actions.removing}
              onClick={() => void remove()}
            >
              {t("vault.item.delete")}
            </Button>
          </DialogFooter>
        </Dialog>
      )}
    </DetailsDialog>
  );
}

/** What changed, as the server takes it: only the fields that differ (a password manager's own ones never). */
function patchOf(item: VaultItem, d: ItemDraft, secret: string | null, external: boolean): VaultItemPatch {
  const p: VaultItemPatch = {};
  if (d.description.trim() !== item.description) p.description = d.description.trim();
  if (item.kind === "key" && d.keyName.trim() !== (item.keyName ?? "")) p.keyName = d.keyName.trim();
  if (external) return p;
  // A login with no name goes by its site's, a key by its variable's.
  const title =
    d.title.trim() ||
    (item.kind === "login" ? (hostOf(vaultOrigin(d.website)) ?? "") : item.kind === "key" ? d.keyName.trim() : "");
  if (title !== item.title) p.title = title;
  if (item.kind === "login") {
    if (d.website.trim() !== (item.website ?? "")) p.website = d.website.trim();
    if (d.match !== item.match) p.match = d.match;
    if (d.username.trim() !== (item.username ?? "")) p.username = d.username.trim();
  }
  if (item.kind === "contact") {
    const next = cleanContact(d.contact);
    const before = cleanContact(item.contact ?? {});
    if (CONTACT_FIELDS.some((f) => next[f] !== before[f])) p.contact = next;
  }
  if (secret) p.secret = secret;
  return p;
}
