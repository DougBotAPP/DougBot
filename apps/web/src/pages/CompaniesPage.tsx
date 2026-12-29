import { useAuthConfig } from "@dougbot/client/boot";
import { Button, Skeleton } from "@dougbot/ui/boot";
import { useSearch } from "@tanstack/react-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { AuthShell } from "@/components/AuthLayout";
import { chooseLocale } from "@/i18n";
import { CompaniesLanding } from "./CompaniesLanding";
import "./companies-landing.css";
import "./landing/scenes.css";
import "./companies.css";

type State =
  | { step: "form" }
  | { step: "joined" }
  | { step: "confirmed" }
  | { step: "confirm" }
  | { step: "lista" }
  | { step: "delete" }
  | { step: "deleted" }
  | { step: "deleteFailed" };

/**
 * The landing (`/` signed out, and `/empresas`) with its waiting list: one email field, kept for the invitations.
 * `?lista=<token>`, the link the list's email carries, confirms the address here (POST from this page, so a scanner
 * that only fetches the link never does). The company requests the page took before keep their links:
 * `?confirm=<token>` confirms one, `?delete=<token>` is the person's own erasure, which this page asks about and erases
 * on a POST, never on the open.
 */
export function CompaniesPage() {
  const { t, i18n } = useTranslation();
  const siteKey = useAuthConfig().data?.turnstileSiteKey ?? null;
  const {
    confirm,
    lista,
    delete: deleteToken,
  } = useSearch({ strict: false }) as { confirm?: string; lista?: string; delete?: string };
  const title = t("companies.landing.docTitle");
  useEffect(() => {
    const before = document.title;
    document.title = title;
    return () => {
      document.title = before;
    };
  }, [title]);
  const [state, setState] = useState<State>(
    lista ? { step: "lista" } : confirm ? { step: "confirm" } : deleteToken ? { step: "delete" } : { step: "form" },
  );
  const onJoined = useCallback(() => setState({ step: "joined" }), []);

  // The confirmation and delete links keep the calm column of the sign-in: one question, nothing else to read.
  if (state.step === "form" || state.step === "joined" || state.step === "confirmed") {
    return (
      <CompaniesLanding
        key={i18n.language}
        join={state.step === "form" ? "open" : state.step}
        siteKey={siteKey}
        onJoined={onJoined}
        onLocale={(code) => chooseLocale(code, i18n, false)}
      />
    );
  }

  return (
    <AuthShell languages={false}>
      <div className="companies">
        {state.step === "lista" && lista ? (
          <ConfirmRequest
            token={lista}
            path="/api/waitlist/confirm"
            onDone={() => setState({ step: "confirmed" })}
            onAgain={() => setState({ step: "form" })}
          />
        ) : state.step === "confirm" && confirm ? (
          <ConfirmRequest
            token={confirm}
            path="/api/companies/confirm"
            onDone={() => setState({ step: "confirmed" })}
            onAgain={() => setState({ step: "form" })}
          />
        ) : state.step === "delete" && deleteToken ? (
          <DeleteRequest
            token={deleteToken}
            onDeleted={() => setState({ step: "deleted" })}
            onFailed={() => setState({ step: "deleteFailed" })}
          />
        ) : (
          <DeleteOutcome failed={state.step === "deleteFailed"} onAgain={() => setState({ step: "form" })} />
        )}
      </div>
    </AuthShell>
  );
}

async function postJsonOk(path: string, body: Record<string, unknown>): Promise<boolean> {
  try {
    const res = await fetch(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * The delete link's page: it asks first, then erases on a POST to `/api/companies/delete` (a scanner that only fetches
 * the link deletes nothing). An unknown or expired link says so, with a way back to the form.
 */
function DeleteRequest({ token, onDeleted, onFailed }: { token: string; onDeleted: () => void; onFailed: () => void }) {
  const { t } = useTranslation();
  const [pending, setPending] = useState(false);

  const erase = async () => {
    if (pending) return;
    setPending(true);
    const ok = await postJsonOk("/api/companies/delete", { token });
    setPending(false);
    if (ok) onDeleted();
    else onFailed();
  };

  return (
    <>
      <header className="companies__head">
        <h1 className="auth__title">{t("companies.page.deleteTitle")}</h1>
        <p className="auth__lead">{t("companies.page.deleteLead")}</p>
      </header>
      <div className="companies__done">
        <Button variant="danger" onClick={erase} loading={pending} disabled={pending}>
          {t("companies.page.deleteConfirm")}
        </Button>
      </div>
    </>
  );
}

/** What the delete link answered: erased, or a link that no longer works, with a way back to the form. */
function DeleteOutcome({ failed, onAgain }: { failed: boolean; onAgain: () => void }) {
  const { t } = useTranslation();
  return (
    <>
      <header className="companies__head">
        <h1 className="auth__title">
          {failed ? t("companies.page.deleteFailedTitle") : t("companies.page.deletedTitle")}
        </h1>
        <p className="auth__lead">{failed ? t("companies.page.deleteFailedLead") : t("companies.page.deletedLead")}</p>
      </header>
      <div className="companies__done">
        <Button variant="primary" onClick={onAgain}>
          {t("companies.page.again")}
        </Button>
      </div>
    </>
  );
}

/**
 * The confirmation link's page: it confirms the address on open (POST, so a scanner that only fetches the URL sends
 * nothing), then says it is with the team. An unknown or expired link says so, with a way back to the form.
 */
function ConfirmRequest({
  token,
  path,
  onDone,
  onAgain,
}: {
  token: string;
  path: "/api/waitlist/confirm" | "/api/companies/confirm";
  onDone: () => void;
  onAgain: () => void;
}) {
  const { t } = useTranslation();
  const [failed, setFailed] = useState(false);
  const [pending, setPending] = useState(true);
  // The confirm runs once per token, whatever renders the parent does (its `onDone` is a new function each time).
  const done = useRef(onDone);
  useEffect(() => {
    done.current = onDone;
  });
  useEffect(() => {
    let live = true;
    void postJsonOk(path, { token }).then((ok) => {
      if (!live) return;
      setPending(false);
      if (ok) done.current();
      else setFailed(true);
    });
    return () => {
      live = false;
    };
  }, [token, path]);

  return (
    <>
      <header className="companies__head">
        <h1 className="auth__title">
          {failed ? t("companies.page.confirmFailedTitle") : t("companies.page.confirmTitle")}
        </h1>
        <p className="auth__lead">{failed ? t("companies.page.confirmFailedLead") : t("companies.page.confirmLead")}</p>
      </header>
      {failed ? (
        <div className="companies__done">
          <Button variant="primary" onClick={onAgain}>
            {t("companies.page.confirmAgain")}
          </Button>
        </div>
      ) : (
        pending && <Skeleton height={20} width={140} />
      )}
    </>
  );
}
