import type {
  VaultContactFields,
  VaultItem,
  VaultItemKind,
  VaultMatch,
  VaultOverview,
  VaultScope,
} from "@dougbot/client";
import { useVaultItem } from "@dougbot/client";
import { MAX_SECRET_BYTES } from "@dougbot/client/lib/secret-box";
import { canMoveVaultItem } from "@dougbot/client/lib/vault";
import { modeKey } from "@dougbot/client/lib/workspace-mode";
import { Chip, codeAndBold, Field, Icon, type IconName, Input, Segmented, Textarea } from "@dougbot/ui";
import type { TFunction } from "i18next";
import { lazy, type ReactNode, Suspense } from "react";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/components/org-context";
import { CONTACT_FIELDS, type ContactField, hostOf, KEY_NAME, KIND_ICON, LIMITS, vaultOrigin } from "./lib";
import "./vault.css";

const LazyVaultItemDialogBody = lazy(() =>
  import("./VaultItemDialogBody").then((m) => ({ default: m.VaultItemDialogBody })),
);

/*
 * A Vault item, opened (ADR 0144): its fields by kind, the value always behind its dots (Change, for who may), who
 * has access in the aside (people, agents, the sentence) and its recent uses. An item from a password manager keeps
 * that manager's fields read-only here: only its note, a key's variable name and its access change in the app.
 */

/** The kind's tile (or a connection's, by `icon`): the icon in a neutral square, the same in lists and dialogs. */
export function VaultTile({ kind, icon, size = "md" }: { kind?: VaultItemKind; icon?: IconName; size?: "md" | "lg" }) {
  return (
    <span className="vlt-tile" data-size={size} aria-hidden="true">
      <Icon name={icon ?? KIND_ICON[kind ?? "login"]} size={size === "lg" ? 20 : 18} />
    </span>
  );
}

/** Where it comes from (a password manager) and whether it's gone from there. */
export function ItemChips({ item }: { item: VaultItem }) {
  const { t } = useTranslation();
  return (
    <>
      {item.sourceName && <Chip icon="plug">{item.sourceName}</Chip>}
      {item.missing && (
        <Chip icon="alert" tone="waiting">
          {t("vault.item.missing")}
        </Chip>
      )}
    </>
  );
}

/** Personal or Team, with what it means, as a line: its icon in the access lines' column, so the words line up. */
export function ScopeLine({ scope }: { scope: VaultScope }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  // Team reads Shared in a personal workspace (ADR 0159).
  const team = scope === "team";
  return (
    <span className="vlt-scope">
      <span className="vlt-access__lead" aria-hidden="true">
        <Icon name={team ? "members" : "person"} size={18} />
      </span>
      <span className="vlt-scope__text">
        <b>{team ? t(modeKey(org, "vault.scope.team")) : t("vault.scope.personal")}</b>
        <small>{team ? t(modeKey(org, "vault.scope.teamText")) : t("vault.scope.personalText")}</small>
      </span>
    </span>
  );
}

/** What a form edits. Strings throughout: an empty one is "none". */
export interface ItemDraft {
  title: string;
  description: string;
  website: string;
  match: VaultMatch;
  username: string;
  keyName: string;
  contact: VaultContactFields;
}

export const draftOf = (i: VaultItem): ItemDraft => ({
  title: i.title,
  description: i.description,
  website: i.website ?? "",
  match: i.match,
  username: i.username ?? "",
  keyName: i.keyName ?? "",
  contact: { ...(i.contact ?? {}) },
});

/** The contact's fields with a value, trimmed. */
export function cleanContact(c: VaultContactFields): VaultContactFields {
  const out: VaultContactFields = {};
  for (const f of CONTACT_FIELDS) {
    const v = c[f]?.trim();
    if (v) out[f] = v;
  }
  return out;
}

export type DraftErrors = Partial<Record<"title" | "website" | "keyName" | "secret" | "contact", string>>;

/**
 * What is wrong with a draft before the server says so, in the person's words. `secret`: the value typed (undefined
 * when the saved one stays).
 */
export function draftErrors(
  t: TFunction,
  kind: VaultItemKind,
  d: ItemDraft,
  secret: string | undefined,
  needsSecret: boolean,
): DraftErrors {
  const e: DraftErrors = {};
  // A login goes by its site's name and a key by its variable's when they have none: only a contact needs one.
  if (!d.title.trim() && kind === "contact") e.title = t("vault.error.title");
  if (kind === "login" && !vaultOrigin(d.website)) e.website = t("vault.error.website");
  if (kind === "key" && !KEY_NAME.test(d.keyName.trim())) e.keyName = t("vault.error.keyName");
  if (kind === "contact" && Object.keys(cleanContact(d.contact)).length === 0) e.contact = t("vault.error.contact");
  if (kind !== "contact") {
    if (secret !== undefined && new TextEncoder().encode(secret).byteLength > MAX_SECRET_BYTES)
      e.secret = t("secret.tooLarge");
    else if (needsSecret && !secret) e.secret = t(kind === "login" ? "vault.error.password" : "vault.error.value");
  }
  return e;
}

/**
 * The fields of an item by kind, in the order a person fills them. `secret` is the value's own block (a field in a
 * new item, Show / Copy / Change in a saved one); `locked` are the fields a password manager keeps.
 */
export function ItemFields({
  kind,
  draft,
  onDraft,
  readOnly,
  locked = false,
  errors,
  secret,
}: {
  kind: VaultItemKind;
  draft: ItemDraft;
  onDraft: (patch: Partial<ItemDraft>) => void;
  readOnly: boolean;
  locked?: boolean;
  errors: DraftErrors;
  secret: ReactNode;
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const fixed = readOnly || locked;
  const origin = vaultOrigin(draft.website);
  const example =
    kind === "login" ? t(modeKey(org, "vault.field.loginPlaceholder")) : t(`vault.field.${kind}Placeholder`);
  // Read only, an empty field says nothing: only what has a value shows.
  const filled = (value: string | undefined, fixedHere = readOnly) => !fixedHere || Boolean(value?.trim());
  const title = (
    <Field label={t(kind === "contact" ? "vault.field.contactTitle" : "vault.field.title")} error={errors.title}>
      <Input
        value={draft.title}
        maxLength={LIMITS.title}
        readOnly={fixed}
        placeholder={fixed ? undefined : (kind === "login" && hostOf(origin)) || example}
        onChange={(e) => onDraft({ title: e.target.value })}
      />
    </Field>
  );
  const description = filled(draft.description) && (
    <Field
      label={t("vault.field.description")}
      hint={{
        name: t("common.about", { label: t("vault.field.description") }),
        text: readOnly ? undefined : t("vault.field.descriptionHelp"),
      }}
    >
      <Textarea
        rows={2}
        autoGrow
        value={draft.description}
        maxLength={LIMITS.description}
        readOnly={readOnly}
        placeholder={readOnly ? undefined : t(`vault.field.descriptionPlaceholder.${kind}`)}
        onChange={(e) => onDraft({ description: e.target.value })}
      />
    </Field>
  );
  if (kind === "login")
    return (
      <div className="vlt-fields">
        <Field label={t("vault.field.website")} error={errors.website}>
          <Input
            value={draft.website}
            maxLength={LIMITS.website}
            readOnly={fixed}
            inputMode="url"
            autoComplete="off"
            spellCheck={false}
            placeholder={t("vault.field.websitePlaceholder")}
            onChange={(e) => onDraft({ website: e.target.value })}
          />
        </Field>
        <div className="ac-field">
          <span className="ac-field__label">{t("vault.field.match")}</span>
          <Segmented<VaultMatch>
            label={t("vault.field.match")}
            value={draft.match}
            disabled={fixed}
            onValueChange={(match) => onDraft({ match })}
            options={[
              { value: "exact", label: t("vault.match.exact") },
              { value: "site", label: t("vault.match.site") },
            ]}
          />
          <span className="ac-field__example">
            {draft.match === "exact"
              ? origin
                ? t("vault.match.exactHelp", { origin })
                : t("vault.match.exactHelpNone")
              : t("vault.match.siteHelp")}
          </span>
        </div>
        {filled(draft.username, fixed) && (
          <Field label={t("vault.field.username")}>
            <Input
              value={draft.username}
              maxLength={LIMITS.username}
              readOnly={fixed}
              autoComplete="off"
              spellCheck={false}
              placeholder={fixed ? undefined : t("vault.field.usernamePlaceholder")}
              onChange={(e) => onDraft({ username: e.target.value })}
              data-1p-ignore
            />
          </Field>
        )}
        {secret}
        {title}
        {description}
      </div>
    );
  if (kind === "key")
    return (
      <div className="vlt-fields">
        <Field
          label={t("vault.field.keyName")}
          error={errors.keyName && codeAndBold(errors.keyName)}
          hint={{
            name: t("common.about", { label: t("vault.field.keyName") }),
            text: errors.keyName || readOnly ? undefined : t("vault.field.keyNameHelp"),
          }}
        >
          <Input
            className="vlt-mono"
            value={draft.keyName}
            maxLength={64}
            readOnly={readOnly}
            autoComplete="off"
            spellCheck={false}
            autoCapitalize="characters"
            placeholder={readOnly ? undefined : t("vault.field.keyNamePlaceholder")}
            onChange={(e) => onDraft({ keyName: e.target.value.toUpperCase().replace(/[\s-]+/g, "_") })}
          />
        </Field>
        {secret}
        {title}
        {description}
      </div>
    );
  return (
    <div className="vlt-fields">
      {title}
      <fieldset className="vlt-contact" aria-label={t("vault.contact.group")}>
        {CONTACT_FIELDS.filter((f: ContactField) => filled(draft.contact[f])).map((f: ContactField) => (
          <Field key={f} label={t(`vault.contact.${f}`)} className={f.startsWith("address") ? "vlt-wide" : undefined}>
            <Input
              value={draft.contact[f] ?? ""}
              maxLength={LIMITS.contact}
              readOnly={readOnly}
              type={f === "email" ? "email" : f === "phone" ? "tel" : "text"}
              autoComplete="off"
              onChange={(e) => onDraft({ contact: { ...draft.contact, [f]: e.target.value } })}
            />
          </Field>
        ))}
      </fieldset>
      {errors.contact && <span className="ac-field__error">{errors.contact}</span>}
      {description}
    </div>
  );
}

/**
 * Opens an item from the list: its details as the server has them now, the list's copy while they load. A contact's
 * fields come only with its details (the list has none, ADR 0144 §7): its form waits for them, and starts from them.
 */
export function VaultItemDialog({
  itemId,
  overview,
  onClose,
}: {
  itemId: string;
  overview: VaultOverview;
  onClose: () => void;
}) {
  const { org } = useOrg();
  const detail = useVaultItem(org.id, itemId);
  const item = detail.data ?? overview.items.find((i) => i.id === itemId);
  if (!item) return null;
  const connection = item.connectionId ? overview.connections.find((c) => c.id === item.connectionId) : undefined;
  const fieldsPending = item.kind === "contact" && !detail.data;
  return (
    <Suspense fallback={null}>
      <LazyVaultItemDialogBody
        // A contact's form starts again from its details once they arrive.
        key={fieldsPending ? "listed" : "detail"}
        item={item}
        uses={detail.data?.uses}
        usesLoading={detail.isPending}
        usesFailed={detail.isError}
        fieldsPending={fieldsPending}
        unreadable={detail.data?.unreadable === true}
        movable={canMoveVaultItem(item, overview.canManageTeam)}
        connection={connection}
        onClose={onClose}
      />
    </Suspense>
  );
}
