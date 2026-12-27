import { keys, type SkillInput, useApi } from "@dougbot/client";
import { errorCode, errorText } from "@dougbot/client/lib/errors";
import { TEACH_FRAMES } from "@dougbot/client/lib/files";
import { usePrintQueue } from "@dougbot/client/lib/use-print-review";
import { appLocale } from "@dougbot/i18n/locale";
import {
  Alert,
  Button,
  Checkbox,
  Dialog,
  DialogBody,
  DialogFooter,
  Field,
  Input,
  Spinner,
  Textarea,
} from "@dougbot/ui";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/components/org-context";
import { PrintReview } from "@/components/PrintReview";
import { canShareScreen } from "@/hooks/useScreenRecorder";
import { useToast } from "@/lib/toast";
import { captureLesson, readScreenshots } from "./capture";
import "./teach-skill.css";

type Phase = "start" | "waiting" | "recording" | "select" | "drafting" | "review" | "saving";
type Draft = Pick<SkillInput, "name" | "description" | "body"> & { canEnable: boolean };

export interface TeachSkillDialogProps {
  onClose: () => void;
  onSaved: (id: string) => void;
}

function Choice({
  checked,
  change,
  disabled,
  label,
}: {
  checked: boolean;
  change: (value: boolean) => void;
  disabled?: boolean;
  label: string;
}) {
  const id = useId();
  return (
    <div className="teach-skill__choice">
      <Checkbox id={id} checked={checked} onCheckedChange={change} disabled={disabled} />
      <label htmlFor={id}>{label}</label>
    </div>
  );
}

async function reviewAndEncodeFrame(
  data: string,
  review: (file: File) => Promise<File | null>,
  signal: AbortSignal,
): Promise<string | null> {
  const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
  const source = new File([bytes], "screen.jpg", { type: "image/jpeg" });
  const image = await review(source);
  if (!image || image === source || signal.aborted) return null;
  const [copy] = await readScreenshots([image], signal);
  return copy && !signal.aborted ? copy : null;
}

function isAborted(job: { current: AbortController | null }) {
  return job.current?.signal.aborted === true;
}

export function TeachSkillDialogBody({ onClose, onSaved }: TeachSkillDialogProps) {
  const { t, i18n } = useTranslation();
  const { org } = useOrg();
  const api = useApi();
  const qc = useQueryClient();
  const toast = useToast();
  const [phase, setPhase] = useState<Phase>("start");
  const [consent, setConsent] = useState(false);
  const [latest, setLatest] = useState<{ frame: string; count: number } | null>(null);
  const [frames, setFrames] = useState<{ n: number; data: string; selected: boolean }[]>([]);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [reviewed, setReviewed] = useState(false);
  const [enable, setEnable] = useState(false);
  const prints = usePrintQueue<File>(org.id);
  const [masking, setMasking] = useState<number | null>(null);
  const [error, setError] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const job = useRef<AbortController | null>(null);
  const stop = useRef<(() => void) | null>(null);
  const max = TEACH_FRAMES.count;
  const sharing = canShareScreen();
  const saving = phase === "saving";
  const picked = frames.filter((frame) => frame.selected).map((frame) => frame.data);

  useEffect(() => () => job.current?.abort(), []);
  const discard = () => {
    if (saving) return;
    job.current?.abort();
    onClose();
  };

  function showFrames(images: string[]) {
    stop.current = null;
    setLatest(null);
    setFrames(images.map((data, i) => ({ n: i + 1, data, selected: false })));
    setPhase("select");
  }

  async function start(files?: File[]) {
    if (!consent || phase !== "start") return;
    setError("");
    setPhase("waiting");
    const controller = new AbortController();
    job.current = controller;
    const { signal } = controller;
    if (files) {
      try {
        const images = await readScreenshots(files, signal);
        if (!signal.aborted) showFrames(images);
      } catch {
        if (signal.aborted) return;
        setError(t("skills.teach.invalid", { max }));
        setPhase("start");
      }
      return;
    }
    stop.current = captureLesson(signal, {
      onFrame(frame, count) {
        setLatest({ frame, count });
        setPhase("recording");
      },
      onStop: showFrames,
      onError() {
        setPhase("start");
        setError(t("skills.teach.failed"));
      },
    });
  }

  async function mask(n: number, data: string) {
    const signal = job.current?.signal;
    if (!signal || masking !== null) return;
    setMasking(n);
    // Canceling or failing a blur must never leave the unmasked picture approved.
    setFrames((prev) => prev.map((item) => (item.n === n ? { ...item, selected: false } : item)));
    setError("");
    try {
      const copy = await reviewAndEncodeFrame(data, prints.review, signal);
      if (copy) {
        setFrames((prev) => prev.map((item) => (item.n === n ? { ...item, data: copy, selected: false } : item)));
      }
    } catch {
      if (!signal.aborted) setError(t("printPrivacy.failed"));
    }
    if (!signal.aborted) setMasking(null);
  }

  async function analyze() {
    if (phase !== "select" || !picked.length || !consent || masking !== null) return;
    if (!api.skills.draftTaught) return setError(t("skills.unavailable"));
    const controller = new AbortController();
    job.current = controller;
    setPhase("drafting");
    setError("");
    const language = appLocale([i18n.language]) ?? "en";
    try {
      // Keep screen data out of query/mutation caches, including during cancellation.
      const result = await api.skills.draftTaught(
        org.id,
        {
          consent: true,
          frames: picked,
          language,
        },
        controller.signal,
      );
      if (controller.signal.aborted) return;
      setFrames([]);
      setDraft({ ...result, body: `${t("skills.teach.safety")}\n\n${result.body}` });
      setPhase("review");
    } catch (e) {
      if (controller.signal.aborted) return;
      setPhase("select");
      const code = errorCode(e);
      if (code === "skill.teach_sensitive") setError(t("skills.teach.sensitive"));
      else if (code === "skill.teach_vision") setError(t("skills.teach.vision"));
      else if (code === "skill.teach_unclear") setError(t("skills.teach.unclear"));
      else if (code) setError(errorText(t, e));
      else setError(t("skills.teach.retry"));
    }
  }

  function edit(patch: Partial<SkillInput>) {
    if (!draft || saving) return;
    setReviewed(false);
    setError("");
    setDraft({ ...draft, ...patch });
  }
  const validName = draft && /^[a-z0-9]+(-[a-z0-9]+)*$/.test(draft.name);
  const ready = reviewed && validName && draft.description.trim() && draft.body.trim();
  async function save() {
    if (phase !== "review" || !ready || !draft) return;
    if (!api.skills.saveTaught) return setError(t("skills.unavailable"));
    setPhase("saving");
    setError("");
    try {
      const { name, description, body } = draft;
      const saved = await api.skills.saveTaught(org.id, { name, description, body, enable, reviewed: true });
      void qc.invalidateQueries({ queryKey: keys.skills(org.id) });
      if (isAborted(job)) return;
      toast.show(t("skills.installed", { name: saved.name }));
      onSaved(saved.id);
    } catch (e) {
      if (isAborted(job)) return;
      setPhase("review");
      setError(errorCode(e) === "skill.teach_sensitive" ? t("skills.teach.sensitive") : errorText(t, e));
    }
  }

  return (
    <Dialog
      open
      title={t("skills.teach.title")}
      onOpenChange={(open) => {
        if (!open) discard();
      }}
      closeLabel={t("common.close")}
      unsaved={!!draft}
    >
      <DialogBody key={phase} className="teach-skill">
        {error && <Alert>{error}</Alert>}
        {phase === "start" && (
          <>
            <p>{t("skills.teach.intro")}</p>
            <p className="small muted">{t("skills.teach.privacy")}</p>
            <Choice checked={consent} change={setConsent} label={t("skills.teach.consent")} />
            {sharing && (
              <Button variant="primary" icon="computer" disabled={!consent} onClick={() => void start()}>
                {t("skills.teach.share")}
              </Button>
            )}
            <input
              ref={input}
              hidden
              type="file"
              accept="image/jpeg,image/png,image/webp"
              multiple
              onChange={(e) => {
                const files = Array.from(e.currentTarget.files ?? []);
                e.currentTarget.value = "";
                if (files.length) void start(files);
              }}
            />
            <Button icon="image" disabled={!consent} onClick={() => input.current?.click()}>
              {t("skills.teach.choose")}
            </Button>
            <p className="small muted">{t(sharing ? "skills.teach.limit" : "skills.teach.files", { max })}</p>
          </>
        )}
        {(phase === "waiting" || phase === "drafting") && (
          <p className="ac-iconline" role="status">
            <Spinner size={16} />
            {t(phase === "waiting" ? "skills.teach.waiting" : "skills.teach.drafting")}
          </p>
        )}
        {phase === "recording" && latest && (
          <>
            <p role="status">{t("skills.teach.recording", { count: latest.count, max })}</p>
            <img alt={t("skills.teach.frame", { n: latest.count })} src={`data:image/jpeg;base64,${latest.frame}`} />
            <p className="small muted">{t("skills.teach.limit", { max })}</p>
          </>
        )}
        {phase === "select" && (
          <>
            <p>{t("skills.teach.select")}</p>
            {frames.map(({ n, data, selected }) => (
              <div className="teach-skill__frame" key={n}>
                <img src={`data:image/jpeg;base64,${data}`} alt={t("skills.teach.frame", { n })} />
                <div className="ac-actline">
                  <Choice
                    checked={selected}
                    disabled={masking !== null}
                    label={t("skills.teach.frame", { n })}
                    change={(value) =>
                      setFrames((prev) => prev.map((item) => (item.n === n ? { ...item, selected: value } : item)))
                    }
                  />
                  <Button icon="eyeOff" size="sm" disabled={masking !== null} onClick={() => void mask(n, data)}>
                    {t("printPrivacy.title")}
                  </Button>
                </div>
              </div>
            ))}
          </>
        )}
        {draft && (
          <>
            <p>{t("skills.teach.preview")}</p>
            <Field label={t("skills.name")} error={!validName && t("skills.teach.slug")}>
              <Input
                value={draft.name}
                maxLength={64}
                disabled={saving}
                onChange={(e) => edit({ name: e.target.value })}
              />
            </Field>
            <Field label={t("skills.description")}>
              <Textarea
                rows={2}
                maxLength={1024}
                value={draft.description}
                disabled={saving}
                onChange={(e) => edit({ description: e.target.value })}
              />
            </Field>
            <Field label={t("skills.body")}>
              <Textarea
                rows={9}
                maxLength={20_000}
                value={draft.body}
                disabled={saving}
                onChange={(e) => edit({ body: e.target.value })}
              />
            </Field>
            {draft.canEnable ? (
              <Choice
                label={t("skills.teach.enable")}
                checked={enable}
                disabled={saving}
                change={(value) => {
                  setEnable(value);
                  setReviewed(false);
                }}
              />
            ) : (
              <p className="small muted">{t("skills.teach.private")}</p>
            )}
            <Choice label={t("skills.teach.confirm")} checked={reviewed} change={setReviewed} disabled={saving} />
          </>
        )}
        {prints.current && <PrintReview key={prints.current.id} request={prints.current} />}
      </DialogBody>
      {phase !== "start" && (
        <DialogFooter>
          <Button onClick={discard} disabled={saving}>
            {t("skills.teach.discard")}
          </Button>
          {phase === "recording" && (
            <Button variant="primary" icon="stop" onClick={() => stop.current?.()}>
              {t("skills.teach.stop")}
            </Button>
          )}
          {phase === "select" && (
            <Button variant="primary" disabled={!picked.length || masking !== null} onClick={() => void analyze()}>
              {t("skills.teach.send", { count: picked.length })}
            </Button>
          )}
          {draft && (
            <Button variant="primary" loading={saving} disabled={!ready} onClick={() => void save()}>
              {t("skills.teach.save")}
            </Button>
          )}
        </DialogFooter>
      )}
    </Dialog>
  );
}
