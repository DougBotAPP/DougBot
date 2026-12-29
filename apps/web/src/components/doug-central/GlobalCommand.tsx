import {
  codeText,
  confirmationView,
  type DispatchShown,
  MAX_DISPATCH,
  type SendConfirmation,
  useCentralCommand,
} from "@dougbot/client/lib/central-command";

export type { DispatchShown };

import { errorText } from "@dougbot/client/lib/errors";
import {
  Button,
  Checkbox,
  Composer,
  Dialog,
  DialogBody,
  DialogFooter,
  DougTileLogo,
  Icon,
  Menu,
  MenuItem,
  MenuSeparator,
} from "@dougbot/ui";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useToast } from "@/lib/toast";
import type { CentralWorkspace } from "./model";

/**
 * The global command (docs/adr/doug-0212-doug-central.md §5, addendum 2026-12-18): one box over every Doug. Automático
 * asks who it's for and the person confirms; one Doug gets it at once; several or all are confirmed first. Each chosen
 * Doug gets its own copy in the person's conversation with it, never another's, and each answers on its own.
 */
export function GlobalCommand({
  workspaces,
  onResults,
  onVoice,
}: {
  workspaces: CentralWorkspace[];
  onResults: (shown: DispatchShown) => void;
  onVoice: (orgId: string | null) => void;
}) {
  const { t, i18n } = useTranslation();
  const [text, setText] = useState("");
  const toast = useToast();
  const { target, setTarget, one, open, chip, busy, onSend, confirm } = useCentralCommand(t, workspaces, {
    sent: (shown) => {
      setText((current) => (current.trim() === shown.body ? "" : current));
      onResults(shown);
    },
    failed: (error) => toast.show(errorText(t, error, i18n.language), "error"),
    unavailable: () => toast.show(t("dougCentral.chat.cantTalk"), "warning"),
  });
  const pills = (
    <Menu
      align="start"
      side="top"
      label={t("dougCentral.composer.routeLabel")}
      trigger={
        <button
          type="button"
          className="ac-composer__pill dgc-route"
          aria-label={`${t("dougCentral.composer.routeLabel")}: ${chip}`}
        >
          {target.mode === "one" && one ? (
            <DougTileLogo color={one.color} size={16} />
          ) : (
            <Icon name={target.mode === "auto" ? "sparkle" : "tiles"} size={14} />
          )}
          <span className="ac-composer__pill-text">{chip}</span>
          <Icon name="chevronDown" size={14} />
        </button>
      }
    >
      <MenuItem
        icon="sparkle"
        description={t("dougCentral.composer.autoHint")}
        current={target.mode === "auto"}
        onSelect={() => setTarget({ mode: "auto" })}
      >
        {t("dougCentral.composer.auto")}
      </MenuItem>
      <MenuSeparator />
      {workspaces.map((w) => (
        <MenuItem
          key={w.orgId}
          leading={<DougTileLogo color={w.color} size={20} />}
          description={w.canTalk && w.state === "ok" ? undefined : t("dougCentral.composer.cantTalk")}
          disabled={!(w.canTalk && w.state === "ok")}
          current={target.mode === "one" && target.orgId === w.orgId}
          onSelect={() => setTarget({ mode: "one", orgId: w.orgId })}
        >
          {w.name}
        </MenuItem>
      ))}
      <MenuSeparator />
      <MenuItem
        icon="tiles"
        current={target.mode === "several"}
        disabled={open.length < 2}
        onSelect={() => setTarget({ mode: "several", orgIds: [] })}
      >
        {t("dougCentral.composer.several")}
      </MenuItem>
      <MenuItem
        icon="members"
        current={target.mode === "all"}
        disabled={open.length < 2}
        onSelect={() => setTarget({ mode: "all" })}
      >
        {t("dougCentral.composer.all")}
      </MenuItem>
    </Menu>
  );

  const voiceTarget = one?.orgId ?? (open.length === 1 ? open[0]?.orgId : null) ?? null;
  return (
    <div className="dgc-command">
      <Composer
        className="dgc-command__box"
        value={text}
        onChange={setText}
        onSend={onSend}
        label={t("dougCentral.composer.label")}
        placeholder={
          one
            ? t("dougCentral.composer.placeholderOne", { workspace: one.name })
            : t("dougCentral.composer.placeholder")
        }
        sendLabel={t("dougCentral.composer.send")}
        pills={pills}
        sendBlocked={busy}
        trailing={
          <button
            type="button"
            className="vd-voice"
            aria-label={t("dougCentral.composer.voice")}
            title={t("dougCentral.composer.voice")}
            onClick={() => onVoice(voiceTarget)}
          >
            <Icon name="waveform" size={20} />
          </button>
        }
      />
      {confirm.pending && <ConfirmSend {...confirm} />}
    </div>
  );
}

/**
 * Before a send to more than one Doug: who gets it (Automático's suggestion preselected, with why), each one changeable,
 * and the note that each Doug gets only its own message.
 */
function ConfirmSend({ pending, workspaces, sending, onChange, onCancel, onConfirm }: SendConfirmation) {
  const { t } = useTranslation();
  if (!pending) return null;
  const { picked, reasons, tooMany, suggested, toggle } = confirmationView(pending, onChange);
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onCancel()}
      title={suggested ? t("dougCentral.composer.suggested") : t("dougCentral.composer.confirmTitle")}
      closeLabel={t("common.close")}
      width={480}
      className="dgc-sheet"
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (picked.size > 0 && !tooMany) onConfirm();
        }}
      >
        <DialogBody>
          <p className="dgc-sheet__quote">{pending.body}</p>
          {pending.route?.mode === "none" && <p className="dgc-hint">{t("dougCentral.composer.noSuggestion")}</p>}
          <ul className="dgc-picks">
            {workspaces.map((w) => {
              const can = w.canTalk && w.state === "ok";
              const why = reasons.get(w.orgId) ?? [];
              return (
                <li key={w.orgId}>
                  <div className="dgc-pick" data-off={!can || undefined}>
                    <Checkbox
                      id={`dgc-pick-${w.orgId}`}
                      checked={picked.has(w.orgId)}
                      disabled={!can}
                      onCheckedChange={() => toggle(w.orgId)}
                    />
                    <label className="dgc-pick__label" htmlFor={`dgc-pick-${w.orgId}`}>
                      <DougTileLogo color={w.color} size={24} />
                      <span className="dgc-pick__text">
                        <b className="ac-captop">{w.doug?.name?.trim() || t("dougCentral.dougFallback")}</b>
                        <small className="dgc-ws">{w.name}</small>
                      </span>
                    </label>
                    <span className="dgc-pick__why">
                      {!can
                        ? t("dougCentral.composer.cantTalk")
                        : why.length > 0 && picked.has(w.orgId)
                          ? why.map((r) => t(`dougCentral.composer.reasons.${r}`)).join(" · ")
                          : null}
                    </span>
                  </div>
                </li>
              );
            })}
          </ul>
          <p className="dgc-notice" role="note">
            <Icon name="lock" size={16} />
            <span>{t("dougCentral.composer.isolation")}</span>
          </p>
          {tooMany && (
            <p className="dgc-hint" role="alert">
              {t("dougCentral.composer.tooMany", { count: MAX_DISPATCH })}
            </p>
          )}
        </DialogBody>
        <DialogFooter>
          <Button type="button" onClick={onCancel}>
            {t("dougCentral.confirm.cancel")}
          </Button>
          <Button
            type="submit"
            variant="primary"
            icon="send"
            loading={sending}
            disabled={picked.size === 0 || tooMany || sending}
          >
            {picked.size === 0
              ? t("dougCentral.composer.pickOne")
              : t("dougCentral.composer.confirmSend", { count: picked.size })}
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}

/**
 * "Respostas dos Dougs": where the send went and where it didn't and why, each with the way to that Doug's
 * conversation, where its answer arrives.
 */
export function DispatchResults({
  shown,
  workspaces,
  onOpenChat,
  onClose,
}: {
  shown: DispatchShown;
  workspaces: CentralWorkspace[];
  onOpenChat: (orgId: string) => void;
  onClose: () => void;
}) {
  const { t, i18n } = useTranslation();
  return (
    <section className="dgc-results vd-card" aria-label={t("dougCentral.composer.results.title")} aria-live="polite">
      <header className="dgc-results__head">
        <h2 className="dgc-label">{t("dougCentral.composer.results.title")}</h2>
        <Button
          variant="ghost"
          size="sm"
          iconOnly
          icon="close"
          aria-label={t("dougCentral.composer.results.close")}
          onClick={onClose}
        />
      </header>
      <p className="dgc-results__mine">{shown.body}</p>
      <p className="dgc-notice dgc-notice--quiet">
        <Icon name="lock" size={16} />
        <span>{t("dougCentral.composer.results.isolation")}</span>
      </p>
      <ul className="dgc-results__list">
        {shown.results.map((r) => {
          const w = workspaces.find((x) => x.orgId === r.orgId);
          return (
            <li key={r.orgId} className="dgc-result" data-ok={r.ok || undefined}>
              <DougTileLogo color={w?.color ?? "green"} size={22} />
              <span className="dgc-result__text">
                <b>{w?.doug?.name?.trim() || t("dougCentral.dougFallback")}</b>
                <small className="dgc-ws">{w?.name ?? ""}</small>
              </span>
              <span className="dgc-result__state">
                {r.ok ? (
                  <>
                    <Icon name="check" size={14} />
                    {t("dougCentral.composer.results.sent")}
                  </>
                ) : (
                  <>
                    <Icon name="alert" size={14} />
                    {`${t("dougCentral.composer.results.failed")} · ${codeText(t, r.code, i18n.language)}`}
                  </>
                )}
              </span>
              {r.ok && (
                <Button size="sm" variant="ghost" onClick={() => onOpenChat(r.orgId)}>
                  {t("dougCentral.composer.results.openChat")}
                </Button>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
