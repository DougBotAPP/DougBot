import {
  type CentralCouncil,
  type CouncilMember,
  useCancelDougCouncil,
  useDougCouncil,
  useStartDougCouncil,
} from "@dougbot/client";
import { formatFullDate } from "@dougbot/client/lib/format";
import { shownName } from "@dougbot/client/lib/shown-name";
import {
  Button,
  Checkbox,
  Chip,
  DougTileLogo,
  Field,
  FoldRow,
  GroupHeading,
  matchesWords,
  overLimit,
  SearchField,
  SettingNote,
  Spinner,
  Textarea,
} from "@dougbot/ui";
import { useEffect, useId, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { LoadingList } from "@/components/LoadingPrimitives";
import { useTextLimit } from "@/hooks/useTextLimit";
import type { LocalWorkspaces } from "./model";

const active = (c: CentralCouncil) => c.status === "queued" || c.status === "running";
const seat = (m: CouncilMember) => `${m.orgId}:${m.agentId}:${m.model}`;

/** Keep the person's draft in this account while they visit another view. Poll only while the board is open. */
export function Council({ enabled, workspaces }: { enabled: boolean; workspaces: LocalWorkspaces }) {
  const { t } = useTranslation();
  const board = useDougCouncil(enabled);
  const start = useStartDougCouncil();
  const cancel = useCancelDougCouncil();
  const limit = useTextLimit(2000);
  const shareId = useId();
  const [question, setQuestion] = useState("");
  const [chosen, setChosen] = useState<string[]>([]);
  const [share, setShare] = useState(false);
  const candidates = useMemo(
    () => (board.data?.candidates ?? []).filter((m) => workspaces.get(m.orgId)?.standing === "active"),
    [board.data?.candidates, workspaces],
  );
  const candidateBySeat = useMemo(() => new Map(candidates.map((m) => [seat(m), m])), [candidates]);
  const members = useMemo(() => chosen.flatMap((id) => candidateBySeat.get(id) ?? []), [chosen, candidateBySeat]);
  const across = new Set(members.map((m) => m.orgId)).size > 1;
  const changed = chosen.length !== members.length;
  // A refresh can remove an agent or change the model that will receive the question.
  useEffect(() => {
    if (!board.data || !changed) return;
    setChosen(members.map(seat));
    setShare(false);
  }, [board.data, changed, members]);
  if (!enabled) return null;

  // A report includes the other opinions even in its summary. Only show it if every seat is local.
  const reports = (board.data?.councils ?? []).filter(
    (c) => c.members.length && c.members.every((m) => workspaces.has(m.orgId)),
  );
  const current = reports.find(active);
  const history = reports.filter((c) => !active(c));
  const ready =
    !current &&
    !board.isError &&
    !changed &&
    !!question.trim() &&
    !overLimit(question, limit) &&
    members.length >= 2 &&
    members.length <= 3 &&
    (!across || share);
  const submit = () => {
    if (!ready || start.isPending) return;
    start.mutate(
      {
        question: question.trim(),
        members: members.map(({ orgId, agentId, model }) => ({ orgId, agentId, model })),
        shareOpinions: across && share,
      },
      {
        onSuccess: () => {
          setQuestion("");
          setChosen([]);
          setShare(false);
        },
      },
    );
  };

  return (
    <section className="dgc-tool" aria-label={t("centralTools.council")}>
      {board.isPending && <LoadingList />}
      {board.isError && (
        <SettingNote
          icon="alert"
          live
          action={
            <Button size="sm" icon="refresh" loading={board.isFetching} onClick={() => void board.refetch()}>
              {t("dougCentral.retry")}
            </Button>
          }
        >
          {t("dougCentral.loadFailed")}
        </SettingNote>
      )}
      {board.data && (
        <div className="dgc-council">
          {current ? (
            <article key={current.id} className="dgc-council__card vd-card">
              <div className="ac-actline">
                <span className="dgc-council__status ac-iconline" role="status">
                  <Spinner size={14} /> {t(`centralTools.status.${current.status}`)}
                </span>
                <Button size="sm" icon="stop" loading={cancel.isPending} onClick={() => cancel.mutate(current.id)}>
                  {t("centralTools.cancel")}
                </Button>
              </div>
              {cancel.isError && cancel.variables === current.id && (
                <SettingNote icon="alert" live danger>
                  {t("centralTools.cancelFailed")}
                </SettingNote>
              )}
              <h2 className="dgc-tool__title">{current.question}</h2>
              <Report council={current} workspaces={workspaces} />
            </article>
          ) : candidates.length < 2 ? (
            <p className="dgc-tool__empty vd-card">{t("centralTools.insufficient")}</p>
          ) : (
            <div className="dgc-council__card vd-card">
              <Field label={t("centralTools.question")}>
                <Textarea
                  rows={3}
                  autoGrow
                  limit={limit}
                  value={question}
                  placeholder={t("centralTools.placeholder")}
                  disabled={start.isPending}
                  onChange={(e) => {
                    setQuestion(e.target.value);
                    setShare(false);
                    if (start.isError) start.reset();
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      submit();
                    }
                  }}
                />
              </Field>
              <Participants
                workspaces={workspaces}
                candidates={candidates}
                chosen={chosen}
                disabled={start.isPending}
                onChange={(next) => {
                  setChosen(next);
                  setShare(false);
                  if (start.isError) start.reset();
                }}
              />
              <SettingNote icon="lock">{t("centralTools.privacy")}</SettingNote>
              {across && (
                <label className="dgc-council__share" htmlFor={shareId}>
                  <Checkbox
                    id={shareId}
                    checked={share && !changed}
                    onCheckedChange={setShare}
                    disabled={start.isPending}
                  />
                  <span>{t("centralTools.share")}</span>
                </label>
              )}
              {start.isError && (
                <SettingNote icon="alert" live danger>
                  {t("centralTools.submitFailed")}
                </SettingNote>
              )}
              <Button variant="primary" block disabled={!ready} loading={start.isPending} onClick={submit}>
                {t("centralTools.start")}
              </Button>
            </div>
          )}
          {history.length > 0 && (
            <section aria-label={t("centralTools.history")}>
              <GroupHeading title={t("centralTools.history")} />
              <div className="ac-list vd-card">
                {history.map((c, i) => (
                  <PastReport key={c.id} council={c} workspaces={workspaces} first={!current && i === 0} />
                ))}
              </div>
            </section>
          )}
        </div>
      )}
    </section>
  );
}

function Participants({
  candidates,
  chosen,
  workspaces,
  onChange,
  disabled,
}: {
  candidates: CouncilMember[];
  chosen: string[];
  workspaces: LocalWorkspaces;
  onChange: (seats: string[]) => void;
  disabled: boolean;
}) {
  const { t } = useTranslation();
  const id = useId();
  const [search, setSearch] = useState("");
  const searchable = candidates.length > 6;
  const matches = (m: CouncilMember) =>
    !searchable || matchesWords([m.name, m.model, workspaces.get(m.orgId)?.name].join(" "), search);
  const chosenSet = useMemo(() => new Set(chosen), [chosen]);
  // A search never conceals a recipient of the question.
  const visible = candidates.filter((m) => chosenSet.has(seat(m)) || matches(m));
  return (
    <fieldset className="dgc-council__choices" disabled={disabled}>
      <legend>{t("centralTools.select")}</legend>
      {searchable && (
        <SearchField
          size="sm"
          aria-label={t("aiCockpit.assignment.searchAgents")}
          placeholder={t("aiCockpit.assignment.searchAgents")}
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          clearLabel={t("filters.clearSearch")}
          onClear={() => setSearch("")}
        />
      )}
      <div className="dgc-council__agents">
        {visible.map((member) => {
          const key = seat(member);
          const inputId = `${id}-${member.orgId}-${member.agentId}`;
          const checked = chosenSet.has(key);
          const full = !checked && chosen.length >= 3;
          return (
            <label key={key} className="dgc-council__agent" htmlFor={inputId} data-checked={checked} data-full={full}>
              <Member member={member} workspaces={workspaces} lead={chosen[0] === key} />
              <Checkbox
                id={inputId}
                checked={checked}
                disabled={disabled || full}
                onCheckedChange={(on) => onChange(on ? [...chosen, key] : chosen.filter((other) => other !== key))}
              />
            </label>
          );
        })}
        {!visible.some(matches) && (
          <p className="dgc-hint" role="status">
            {t("aiCockpit.assignment.noMatches")}
          </p>
        )}
      </div>
    </fieldset>
  );
}

function Member({ member, workspaces, lead }: { member: CouncilMember; workspaces: LocalWorkspaces; lead: boolean }) {
  const { t } = useTranslation();
  const workspace = workspaces.get(member.orgId);
  return (
    <span className="dgc-council__member">
      <span className="dgc-council__name">
        <strong title={shownName(member.name)}>{shownName(member.name)}</strong>
        {lead && <Chip>{t("centralTools.lead")}</Chip>}
      </span>
      <span className="dgc-tool__workspace dgc-council__source">
        {workspace && (
          <span className="ac-iconline">
            <DougTileLogo color={workspace.color} size={16} />
            {workspace.name}
          </span>
        )}
        <span className="dgc-council__model" title={member.model}>
          {member.model}
        </span>
      </span>
    </span>
  );
}

type ReportProps = { council: CentralCouncil; workspaces: LocalWorkspaces };

function PastReport({ council, workspaces, first }: ReportProps & { first: boolean }) {
  const { t, i18n } = useTranslation();
  return (
    <FoldRow
      defaultOpen={first}
      title={<strong>{council.question}</strong>}
      body={
        <span className="dgc-council__when">
          <Chip>{t(`centralTools.status.${council.status}`)}</Chip>
          <time dateTime={council.createdAt}>{formatFullDate(i18n.language, council.createdAt)}</time>
        </span>
      }
    >
      <Report council={council} workspaces={workspaces} />
    </FoldRow>
  );
}

function Report({ council, workspaces }: ReportProps) {
  const { t } = useTranslation();
  const answered = council.members.filter((m) => m.answer).length;
  return (
    <div className="dgc-council__report">
      {(["conclusion", "agreement", "disagreement"] as const).map(
        (part) =>
          council[part] && (
            <div key={part}>
              <h3 className="dgc-label">{t(`centralTools.${part}`)}</h3>
              <p dir="auto">{council[part]}</p>
            </div>
          ),
      )}
      <FoldRow
        className="dgc-council__opinions"
        defaultOpen={active(council)}
        title={<strong>{t("centralTools.opinions")}</strong>}
        end={
          <span aria-live="polite">
            {answered}/{council.members.length}
          </span>
        }
      >
        {council.members.map((member, index) => (
          <div className="dgc-council__opinion" key={seat(member)}>
            <Member member={member} workspaces={workspaces} lead={index === 0} />
            {member.answer ? (
              <p dir="auto">{member.answer}</p>
            ) : (
              <p className="dgc-hint">{t(active(council) ? "centralTools.pending" : "centralTools.missing")}</p>
            )}
            {member.revision && (
              <>
                <h4 className="dgc-label">{t("centralTools.revision")}</h4>
                <p dir="auto">{member.revision}</p>
              </>
            )}
          </div>
        ))}
      </FoldRow>
    </div>
  );
}
