import {
  ApiError,
  useApi,
  useKanbanBoards,
  useSaveWhatsAppFunnelStages,
  useWhatsAppFunnel,
  type WhatsAppFunnelPage,
  type WhatsAppFunnelStage,
} from "@dougbot/client";
import { Button, Dialog, DialogBody, DialogFooter, Field, Input, Select, Spinner } from "@dougbot/ui";
import { Fragment, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { ErrorState } from "@/components/Loading";
import { useToast } from "@/lib/toast";
import { useFunnelWords } from "./funnel-words";
import { useWhatsAppError } from "./whatsapp-errors";

/** As the server takes them: the open stages, beside the win and the loss. */
const OPEN_MAX = 20;
const NAME_MAX = 60;

type Props = { orgId: string; accountId: string; label: string; onClose: () => void };

/** A number's funnel stages (docs/adr/doug-0246-whatsapp-funnel.md): names, order, where contacts enter and move. */
export function WhatsAppFunnelStagesDialog(props: Props) {
  const { t } = useTranslation();
  const w = useFunnelWords();
  // The whole funnel, never the list's search: a removed stage counts every contact in it.
  const query = useWhatsAppFunnel(props.orgId, props.accountId, {});
  return (
    <Dialog
      open
      unsaved
      title={w.edit}
      description={props.label}
      closeLabel={t("common.close")}
      onOpenChange={(open) => {
        if (!open) props.onClose();
      }}
    >
      {query.data ? (
        <StagesForm {...props} page={query.data} />
      ) : (
        <DialogBody>
          {query.isError ? <ErrorState error={query.error} onRetry={() => void query.refetch()} /> : <Spinner />}
        </DialogBody>
      )}
    </Dialog>
  );
}

function StagesForm({ orgId, accountId, onClose, page }: Props & { page: WhatsAppFunnelPage }) {
  const { t } = useTranslation();
  const w = useFunnelWords();
  const api = useApi();
  const toast = useToast();
  const say = useWhatsAppError();
  const save = useSaveWhatsAppFunnelStages(orgId, accountId);
  const [importing, setImporting] = useState(false);
  const boardsQuery = useKanbanBoards(orgId, importing);
  const boards = boardsQuery.data ?? [];
  const boardOptions = useMemo(() => boards.map((board) => ({ value: board.id, label: board.name })), [boards]);
  // What it was as this opened: a refresh behind the form never changes what is being edited.
  const [before] = useState(page.funnel);
  const [stages, setStages] = useState(before.stages);
  const [entry, setEntry] = useState(before.entry);
  const [replied, setReplied] = useState(before.replied);
  const [moves, setMoves] = useState<Record<string, string>>({});
  const [boardId, setBoardId] = useState("");

  const totalsByStage = useMemo(() => {
    const map = new Map<string, number>();
    for (const item of page.totals) {
      if (!map.has(item.stage)) map.set(item.stage, item.saved);
    }
    return map;
  }, [page.totals]);

  const open: WhatsAppFunnelStage[] = [];
  const closing: WhatsAppFunnelStage[] = [];
  const openIds = new Set<string>();
  const currentIds = new Set<string>();
  const nameCounts = new Map<string, number>();
  for (const stage of stages) {
    currentIds.add(stage.id);
    if (stage.kind === "open") {
      open.push(stage);
      openIds.add(stage.id);
    } else {
      closing.push(stage);
    }
    const normalized = w.stageLabel(stage).trim().toLowerCase();
    if (normalized) nameCounts.set(normalized, (nameCounts.get(normalized) ?? 0) + 1);
  }

  const options = open.map((stage, i) => ({
    value: stage.id,
    label: w.stageLabel(stage).trim() || w.stageName(i + 1),
  }));
  const isOpen = (id: string | undefined) => (id !== undefined ? openIds.has(id) : false);
  const enters = isOpen(entry) ? entry : (open[0]?.id ?? "");
  const answers = isOpen(replied) ? replied : enters;
  // Untouched contacts follow the entry by themselves: only the ones a person placed are asked about.
  // Group each removed stage under the nearest preceding open stage from `before` in a single pass.
  const leaving: { stage: WhatsAppFunnelStage; saved: number }[] = [];
  const leavingAfter = new Map<string | undefined, { stage: WhatsAppFunnelStage; saved: number }[]>();
  let lastOpenId: string | undefined;
  for (const stage of before.stages) {
    if (openIds.has(stage.id)) {
      lastOpenId = stage.id;
      continue;
    }
    const saved = totalsByStage.get(stage.id) ?? 0;
    if (saved > 0 && !currentIds.has(stage.id)) {
      const item = { stage, saved };
      leaving.push(item);
      const bucket = leavingAfter.get(lastOpenId);
      if (bucket) bucket.push(item);
      else leavingAfter.set(lastOpenId, [item]);
    }
  }
  const errorOf = (stage: WhatsAppFunnelStage) => {
    const name = w.stageLabel(stage).trim().toLowerCase();
    if (!name) return w.nameNeeded;
    return (nameCounts.get(name) ?? 0) > 1 ? w.nameTaken : undefined;
  };
  const invalid = stages.some(errorOf) || leaving.some(({ stage }) => !isOpen(moves[stage.id]));

  const rename = (id: string, name: string) =>
    setStages(stages.map((stage) => (stage.id === id ? { ...stage, name } : stage)));
  const move = (at: number, by: 1 | -1) => {
    const next = [...open];
    const [stage] = next.splice(at, 1);
    if (stage) next.splice(at + by, 0, stage);
    setStages([...next, ...closing]);
  };
  const add = () => {
    // Never the id of a stage removed just now: its contacts would stay in the new one.
    const taken = new Set([...before.stages, ...stages].map((stage) => stage.id));
    let n = 1;
    while (taken.has(`s${n}`)) n += 1;
    setStages([...open, { id: `s${n}`, name: "", kind: "open" }, ...closing]);
  };
  const copyBoard = async (id: string) => {
    try {
      const { lists } = await api.kanban.get(orgId, id);
      const lanes = lists.filter((list) => list.stageKind !== "won" && list.stageKind !== "lost");
      if (lanes.length === 0 || lanes.length > OPEN_MAX) {
        toast.show(w.boardTooLong, "error");
        return;
      }
      setStages([
        ...lanes.map((list) => ({ id: list.id, name: list.name.slice(0, NAME_MAX), kind: "open" as const })),
        ...closing.map((stage) => {
          const list = lists.find((item) => item.stageKind === stage.kind);
          return list ? { ...stage, name: list.name.slice(0, NAME_MAX) } : stage;
        }),
      ]);
      setEntry(lanes[0]?.id ?? "");
      setReplied(lanes[1]?.id ?? lanes[0]?.id ?? "");
      setMoves({});
      setBoardId(id);
    } catch (error) {
      toast.show(say(error), "error");
    }
  };
  const submit = () =>
    save.mutate(
      {
        version: before.version,
        stages: stages.map((stage) => ({ ...stage, name: stage.name?.trim() || null })),
        entry: enters,
        replied: answers,
        moves: Object.fromEntries(leaving.map(({ stage }) => [stage.id, moves[stage.id] ?? ""])),
        boardId: boardId || null,
      },
      {
        onSuccess: () => {
          toast.show(w.stagesSaved);
          onClose();
        },
      },
    );
  /** Where a removed stage's contacts go, asked in its place: under the stage that stood before it (none: on top). */
  const moveFields = (after: string | undefined) =>
    (leavingAfter.get(after) ?? []).map(({ stage, saved }) => (
      <Field key={stage.id} label={w.moveTo(saved, w.stageLabel(stage))}>
        <Select
          aria-label={w.moveTo(saved, w.stageLabel(stage))}
          value={isOpen(moves[stage.id]) ? (moves[stage.id] ?? "") : ""}
          placeholder={w.choose}
          options={options}
          disabled={save.isPending}
          onValueChange={(to) => setMoves({ ...moves, [stage.id]: to })}
        />
      </Field>
    ));
  const startBoardImport = (target: EventTarget | null) => {
    if (!importing && target instanceof Element && target.closest('[role="combobox"]')) setImporting(true);
  };
  const failure = !save.isError
    ? null
    : save.error instanceof ApiError && save.error.status === 409
      ? w.stagesConflict
      : save.error instanceof ApiError && save.error.code === "whatsapp.funnel_stage_in_use"
        ? w.stageInUse
        : say(save.error);

  return (
    <>
      <DialogBody>
        <div className="wa-funnel">
          {(!importing || boardsQuery.isPending || boards.length > 0) && (
            <div
              onPointerDownCapture={(event) => startBoardImport(event.target)}
              onClickCapture={(event) => startBoardImport(event.target)}
              onKeyDownCapture={(event) => {
                if (
                  event.key === "Enter" ||
                  event.key === " " ||
                  event.key === "ArrowDown" ||
                  event.key === "ArrowUp"
                ) {
                  startBoardImport(event.target);
                }
              }}
            >
              <Field label={w.fromBoard} hint={{ name: w.boardHintName, text: w.boardHint }}>
                <Select
                  aria-label={w.fromBoard}
                  value={boardId}
                  placeholder={w.chooseBoard}
                  disabled={save.isPending}
                  options={boardOptions}
                  onValueChange={(id) => void copyBoard(id)}
                />
              </Field>
            </div>
          )}
          <div className="wa-stages">
            {moveFields(undefined)}
            {open.map((stage, i) => {
              const name = w.stageLabel(stage).trim() || w.stageName(i + 1);
              return (
                <Fragment key={stage.id}>
                  <Field label={w.stageName(i + 1)} error={errorOf(stage)}>
                    <div className="wa-stages__row">
                      <Input
                        aria-label={w.stageName(i + 1)}
                        value={w.stageLabel(stage)}
                        maxLength={NAME_MAX}
                        disabled={save.isPending}
                        onChange={(event) => rename(stage.id, event.target.value)}
                      />
                      <Button
                        variant="ghost"
                        iconOnly
                        icon="chevronUp"
                        aria-label={w.up(name)}
                        disabled={i === 0 || save.isPending}
                        onClick={() => move(i, -1)}
                      />
                      <Button
                        variant="ghost"
                        iconOnly
                        icon="chevronDown"
                        aria-label={w.down(name)}
                        disabled={i === open.length - 1 || save.isPending}
                        onClick={() => move(i, 1)}
                      />
                      <Button
                        variant="ghost"
                        iconOnly
                        icon="trash"
                        aria-label={w.remove(name)}
                        disabled={open.length === 1 || save.isPending}
                        onClick={() => setStages(stages.filter((other) => other.id !== stage.id))}
                      />
                    </div>
                  </Field>
                  {moveFields(stage.id)}
                </Fragment>
              );
            })}
            <Button icon="plus" disabled={open.length >= OPEN_MAX || save.isPending} onClick={add}>
              {w.add}
            </Button>
          </div>
          {closing.map((stage) => {
            const label = stage.kind === "won" ? w.wonName : w.lostName;
            return (
              <Field key={stage.id} label={label} error={errorOf(stage)}>
                <Input
                  aria-label={label}
                  value={w.stageLabel(stage)}
                  maxLength={NAME_MAX}
                  disabled={save.isPending}
                  onChange={(event) => rename(stage.id, event.target.value)}
                />
              </Field>
            );
          })}
          <Field label={w.entry}>
            <Select
              aria-label={w.entry}
              value={enters}
              options={options}
              disabled={save.isPending}
              onValueChange={setEntry}
            />
          </Field>
          <Field label={w.replied}>
            <Select
              aria-label={w.replied}
              value={answers}
              options={options.map((option) =>
                option.value === enters ? { ...option, label: w.repliedStays } : option,
              )}
              disabled={save.isPending}
              onValueChange={setReplied}
            />
          </Field>
          {failure && <div role="alert">{failure}</div>}
        </div>
      </DialogBody>
      <DialogFooter>
        <Button disabled={save.isPending} onClick={onClose}>
          {t("common.cancel")}
        </Button>
        <Button variant="primary" loading={save.isPending} disabled={invalid} onClick={submit}>
          {w.saveStages}
        </Button>
      </DialogFooter>
    </>
  );
}
