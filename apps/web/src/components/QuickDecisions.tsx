import { errorText } from "@dougbot/client/lib/errors";
import { roundWords, useDecisionRound } from "@dougbot/client/lib/use-decision-round";
import { Button, Dialog, DialogBody, Icon, Meter, Segmented, Spinner, useNow } from "@dougbot/ui";
import { lazy, Suspense } from "react";
import { useTranslation } from "react-i18next";
import { useDirectory } from "@/hooks/useDirectory";
import { useLiveStore } from "@/realtime/context";
import { AgentAvatar } from "./AgentAvatar";
import { useOrg } from "./org-context";
import { RequestChoices } from "./RequestCard";
import "./quick-decisions.css";

const ApprovalAsk = lazy(() => import("./ApprovalAsk").then((module) => ({ default: module.ApprovalAsk })));

export function QuickDecisions() {
  const { org, me } = useOrg();
  return <Round key={`${org.id}:${me.user.id}`} orgId={org.id} userId={me.user.id} />;
}

function Round({ orgId, userId }: { orgId: string; userId: string }) {
  const { t, i18n } = useTranslation();
  const dir = useDirectory(orgId);
  const live = useLiveStore();
  const round = useDecisionRound(orgId, userId, useNow(30_000), live.answered);
  const { current, session, busy } = round;
  if (!round.available && !session) return null;
  const words = roundWords(t, i18n.language, round, (id) => dir.anyAgent(id)?.name);
  const title = t("decisionsPage.quick.title");
  const agent = current && dir.anyAgent(current.agentId);
  const partner = current?.forAgentId ? dir.anyAgent(current.forAgentId) : undefined;
  return (
    <>
      <div className="quick-invite">
        {words.meeting && <span>{words.meeting}</span>}
        <Button size="sm" icon="clock" disabled={busy} onClick={() => round.start()}>
          {t("decisionsPage.quick.enter")}
        </Button>
      </div>
      <Dialog
        open={!!session}
        onOpenChange={(open) => {
          if (!open) round.close();
        }}
        title={title}
        closeLabel={t("common.close")}
        width={480}
      >
        {session && (
          <DialogBody className="quick-round">
            {round.canChangeTime && (
              <Segmented
                block
                label={t("decisionsPage.quick.time")}
                value={String(session.budget)}
                onValueChange={words.select}
                options={words.times.map(({ key, label }) => ({ value: key, label }))}
              />
            )}
            {round.loadError ? (
              <div className="quick-round__meta">
                <span role="alert">{errorText(t, round.loadError)}</span>
                <Button size="sm" onClick={round.retry}>
                  {t("common.retry")}
                </Button>
              </div>
            ) : current ? (
              <>
                <div className="quick-round__meta" aria-live="polite">
                  <div className="quick-round__line quick-round__progress">
                    <b>{words.progress}</b>
                    <Meter label={title} value={round.position} max={session.keys.length} />
                    <span>{words.estimate}</span>
                  </div>
                  <span>{words.selection}</span>
                </div>
                <div className="quick-round__item" key={current.key}>
                  <div className="quick-round__line quick-round__who">
                    <span className="quick-round__faces">
                      <AgentAvatar
                        agentId={current.agentId}
                        name={agent?.name ?? t("channel.unknownAgent")}
                        size="sm"
                      />
                      {partner && <AgentAvatar agentId={partner.id} name={partner.name} size="sm" />}
                    </span>
                    <span>{words.who}</span>
                  </div>
                  {current.kind === "question" ? (
                    <>
                      <h3 aria-live="polite">{current.text}</h3>
                      <RequestChoices
                        choices={current.choices.map((label) => ({ label, busy: round.picking === label }))}
                        onPick={(index) => {
                          const choice = current.choices[index];
                          if (choice) round.answer(choice);
                        }}
                        disabled={busy}
                      />
                    </>
                  ) : (
                    <Suspense fallback={<Spinner size={16} />}>
                      <ApprovalAsk approval={current.approval} agent={agent} members={dir.memberById} oneTime />
                    </Suspense>
                  )}
                  {words.error && <span role="alert">{words.error}</span>}
                </div>
              </>
            ) : busy ? (
              <div className="quick-round__wait">
                <Spinner size={16} />
              </div>
            ) : session.keys.length === 0 ? (
              <span role="status" className="quick-round__none">
                {t("decisionsPage.quick.none")}
              </span>
            ) : (
              <div role="status" className="quick-round__meta quick-round__done">
                <div className="quick-round__line quick-round__summary" data-answered={round.answered || undefined}>
                  <span className="quick-round__mark">
                    <Icon name={round.answered ? "check" : "clock"} size={16} />
                  </span>
                  <b>{words.summary}</b>
                </div>
                {words.receipts.length > 0 && (
                  <ul className="quick-round__receipts">
                    {words.receipts.map(({ key, agentId, title, answer }) => (
                      <li key={key}>
                        <AgentAvatar
                          agentId={agentId}
                          name={dir.anyAgent(agentId)?.name ?? t("channel.unknownAgent")}
                          size="sm"
                        />
                        <span>{title}</span>
                        <b>{answer}</b>
                      </li>
                    ))}
                  </ul>
                )}
                {round.left > 0 && <span>{t("decisionsPage.quick.kept")}</span>}
              </div>
            )}
            <div className="quick-round__actions">
              {current && (
                <Button size="sm" variant="ghost" className="quick-round__stop" disabled={busy} onClick={round.stop}>
                  {t("decisionsPage.quick.stop")}
                </Button>
              )}
              {round.canGoBack && (
                <Button size="sm" variant="ghost" disabled={busy} onClick={round.back}>
                  {t("decisionsPage.quick.back")}
                </Button>
              )}
              {current ? (
                <Button size="sm" disabled={busy} onClick={round.skip}>
                  {t("decisionsPage.quick.skip")}
                </Button>
              ) : (
                <Button size="sm" variant="primary" onClick={round.close}>
                  {t("common.close")}
                </Button>
              )}
            </div>
          </DialogBody>
        )}
      </Dialog>
    </>
  );
}
