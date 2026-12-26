import { useAuthConfig } from "@dougbot/client/boot";
import { authErrorText } from "@dougbot/client/lib/errors";
import { isEmail, nameIsPassword, passwordState } from "@dougbot/client/lib/text";
import { isAppLocale } from "@dougbot/i18n/locale";
import { Button, DougMark, Icon, Input, Locked } from "@dougbot/ui/boot";
import { useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { AuthResult } from "@/auth/client";
import { useAuth } from "@/auth/context";
import { AuthShell } from "@/components/AuthLayout";
import { SocialButtons } from "@/components/SocialButtons";
import { chooseLocale, readLocaleState } from "@/i18n";
import { NameHint, PasswordHelp } from "@/pages/AuthPage";

type Problem = "noLink" | "wrongLink" | "taken";

const triggerBurst = (el: HTMLElement) => void import("@/components/Sky").then((m) => m.prepareBurst(el)());

export function OwnerPage({
  claim,
  startGoogle,
  language,
}: {
  claim: string | null;
  startGoogle?: boolean;
  language?: string | null;
}) {
  const { t, i18n } = useTranslation();
  useEffect(() => {
    if (claim && startGoogle && isAppLocale(language) && !readLocaleState().stored) chooseLocale(language, i18n, false);
  }, [claim, startGoogle, language, i18n]);
  const auth = useAuth();
  const { data: config } = useAuthConfig();
  const google = config?.ownerClaim && config.ownerGoogle === true;
  const navigate = useNavigate();
  const qc = useQueryClient();
  const header = useRef<HTMLElement>(null);
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [show, setShow] = useState(false);
  const [pending, setPending] = useState<"google" | "email" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [problem, setProblem] = useState<Problem | null>(claim ? null : "noLink");

  const ready = name.trim().length > 0 && isEmail(email) && passwordState(password) === "ok";

  const refused = (result: Extract<AuthResult, { ok: false }>) => {
    setPending(null);
    if (result.status === 401) return setProblem("wrongLink");
    if (result.status === 409) return setProblem("taken");
    setError(authErrorText(t, result));
  };

  const continueWithGoogle = async () => {
    if (!claim || !google || pending) return;
    setPending("google");
    setError(null);
    const result = await auth.ownerGoogle(claim);
    if (result.ok) setPending(null);
    else refused(result);
  };

  const started = useRef(false);
  useEffect(() => {
    if (!startGoogle || started.current || !claim || !google || pending) return;
    started.current = true;
    void continueWithGoogle();
  });

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!claim || !ready || pending) return;
    if (nameIsPassword(name, password)) {
      setPassword("");
      return setError(t("auth.flow.nameIsPassword"));
    }
    setPending("email");
    setError(null);
    const result = await auth.ownerClaim({ token: claim, name: name.trim(), email: email.trim(), password });
    if (!result.ok) return refused(result);
    triggerBurst(header.current ?? document.body);
    qc.clear();
    await navigate({ to: "/onboarding" });
  };

  const [title, lead] = problem
    ? [t(`auth.owner.${problem}`), t(`auth.owner.${problem}Lead`)]
    : [t("auth.owner.title"), t("auth.owner.lead")];

  return (
    <AuthShell>
      <form className="auth__form" onSubmit={submit} noValidate>
        <header className="auth__ask" ref={header} data-burst>
          <DougMark size={44} className="auth__mark" data-busy={pending !== null || undefined} />
          <div className="auth__bubble" key={problem ?? "form"} aria-live="polite">
            <h1 className="auth__title">{title}</h1>
            <p className="auth__lead">{lead}</p>
          </div>
        </header>
        <div className="auth__step">
          <Locked when={pending !== null}>
            {problem === "taken" && (
              <Button asChild variant="primary" size="lg" block>
                <Link to="/login">{t("auth.signIn")}</Link>
              </Button>
            )}
            {!problem && (
              <>
                {google && (
                  <>
                    <SocialButtons providers={["google"]} callbackURL="/onboarding" onSocial={continueWithGoogle} />
                    <div className="auth__or">{t("common.or")}</div>
                  </>
                )}
                <div className="auth__field">
                  <Input
                    className="auth__big"
                    aria-label={t("auth.yourName")}
                    autoComplete="name"
                    spellCheck={false}
                    placeholder={t("auth.flow.namePlaceholder")}
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    autoFocus={!google}
                  />
                  <NameHint name={name} />
                </div>
                <Input
                  className="auth__big"
                  type="email"
                  inputMode="email"
                  aria-label={t("auth.email")}
                  autoComplete="email"
                  placeholder={t("auth.flow.emailPlaceholder")}
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                />
                <div className="auth__field">
                  <div className="auth__pass">
                    <Input
                      className="auth__big"
                      type={show ? "text" : "password"}
                      aria-label={t("invite.createPassword")}
                      autoComplete="new-password"
                      placeholder={t("invite.createPassword")}
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                    />
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      iconOnly
                      icon={show ? "eyeOff" : "eye"}
                      aria-label={show ? t("auth.hidePassword") : t("auth.showPassword")}
                      aria-pressed={show}
                      className="auth__eye"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => setShow((s) => !s)}
                    />
                  </div>
                  <PasswordHelp password={password} />
                </div>
                {error && (
                  <p className="auth__error ac-iconline" role="alert">
                    <Icon name="alert" size={14} />
                    {error}
                  </p>
                )}
                <Button
                  type="submit"
                  variant="primary"
                  size="lg"
                  block
                  kbd={["↵"]}
                  loading={pending === "email"}
                  disabled={!ready}
                >
                  {t("auth.owner.create")}
                </Button>
              </>
            )}
          </Locked>
        </div>
      </form>
    </AuthShell>
  );
}
