import { keys, type Me } from "@dougbot/client";
import { errorCode, errorText, REAUTH_SIGN_IN } from "@dougbot/client/lib/errors";
import { passwordState } from "@dougbot/client/lib/text";
import { Alert, Button, Dialog, DialogBody, DialogFooter, Field, Input, Locked } from "@dougbot/ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { TFunction } from "i18next";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useApi } from "@/api/context";
import { useSignInAgain } from "@/hooks/useSignInAgain";
import { useToast } from "@/lib/toast";
import "./password-help.css";

function passwordHelp(t: TFunction, password: string) {
  const state = passwordState(password);
  if (state === "empty") return { text: t("auth.passwordHelp"), invalid: false };
  if (state === "ok") return { text: t("auth.passwordOk"), invalid: false };
  if (state === "long") return { text: t("auth.passwordTooLong"), invalid: true };
  return { text: t("auth.passwordMissing", { count: 8 - password.length }), invalid: true };
}

function PasswordHelp({ password }: { password: string }) {
  const { t } = useTranslation();
  const help = passwordHelp(t, password);
  const ok = passwordState(password) === "ok";
  return (
    <span className={help.invalid ? "auth__help auth__help--bad" : ok ? "auth__help auth__help--ok" : "auth__help"}>
      <span className="auth__meter" aria-hidden="true" data-done={ok || undefined}>
        {Array.from({ length: 8 }, (_, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: eight fixed cells
          <i key={i} data-on={i < password.length || undefined} />
        ))}
      </span>
      {help.text}
    </span>
  );
}

/**
 * "Adicionar uma senha" (Configurações › Sua conta): for an account that signs in another way (Google or Apple, or
 * the DougBot app on the computer that runs this server), so it also signs in with its email from
 * any browser. A password proves it's the person, so it needs a sign-in in the last 10 minutes: an older
 * session signs in again first. On an account that has one, "Create a new password" in its place (ADR 0158: the
 * server's owner after Forgot password › Continue on this Mac): every other session ends.
 */
export function AddPasswordDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { t } = useTranslation();
  const api = useApi();
  const qc = useQueryClient();
  const toast = useToast();
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [reauth, setReauth] = useState(false);
  const me = qc.getQueryData<Me | null>(keys.me);
  // An account with a password: a new one in its place (ADR 0158). Only `false` means none, as on its Sua conta row.
  const replaces = me?.user.hasPassword !== false;
  useEffect(() => {
    if (!open) return;
    setPassword("");
    setError(null);
    setReauth(false);
  }, [open]);
  const save = useMutation({
    mutationFn: () => api.account.addPassword(password),
    meta: { silent: true },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: keys.me });
      toast.show(t(replaces ? "shell.newPasswordSaved" : "shell.addPasswordSaved"));
      onClose();
    },
    onError: (e) => {
      const stale = errorCode(e) === REAUTH_SIGN_IN;
      setReauth(stale);
      setError(stale ? t(replaces ? "shell.newPasswordReauth" : "shell.addPasswordReauth") : errorText(t, e));
    },
  });
  const signInAgain = useSignInAgain(me?.user.email ?? "");
  const ok = passwordState(password) === "ok";
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => !o && onClose()}
      title={t(replaces ? "shell.newPassword" : "shell.addPassword")}
      description={replaces ? t("shell.newPasswordHint") : undefined}
      closeLabel={t("common.close")}
      width={440}
    >
      <form
        style={{ display: "contents" }}
        onSubmit={(e) => {
          e.preventDefault();
          if (ok && !save.isPending) save.mutate();
        }}
      >
        <Locked when={save.isPending}>
          <DialogBody>
            <Field label={t("shell.addPasswordLabel")} id="add-password">
              <Input
                type="password"
                autoComplete="new-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                autoFocus
              />
            </Field>
            <PasswordHelp password={password} />
            {error && <Alert>{error}</Alert>}
          </DialogBody>
        </Locked>
        <DialogFooter>
          <Button type="button" onClick={onClose}>
            {t("common.cancel")}
          </Button>
          {reauth ? (
            <Button type="button" variant="primary" onClick={() => void signInAgain()}>
              {t("proof.signInButton")}
            </Button>
          ) : (
            <Button type="submit" variant="primary" disabled={!ok || save.isPending} loading={save.isPending}>
              {t("auth.reset.save")}
            </Button>
          )}
        </DialogFooter>
      </form>
    </Dialog>
  );
}
