import type { TFunction } from "i18next";
import { useEffect, useRef, useState } from "react";
import type { useSkillAction } from "../api/feature-queries";
import { errorText } from "./errors";
import { SKILL_ZIP_BYTES, SKILL_ZIP_MB } from "./files";
import { formatPercent } from "./format";
import { hiddenRepoOf, isGithubSkillLink, pickSkills, skillPickOf } from "./skills";
import { useStepText } from "./step-text";

export function useSkillInstall(
  action: ReturnType<typeof useSkillAction>,
  t: TFunction,
  language: string,
  options: {
    personal: boolean;
    initialUrl?: string;
    agentId?: string;
    done: (skill: unknown) => void;
    many: (count: number) => void;
  },
) {
  const { personal, agentId, initialUrl, done, many } = options;
  const mine = personal ? { personal } : {};
  const [url, updateUrl] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [hidden, setHidden] = useState<ReturnType<typeof hiddenRepoOf>>(null);
  const [selection, setSelection] = useState<ReturnType<typeof skillPickOf>>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [turnOn, setTurnOn] = useState(true);
  const [sending, setSending] = useState<number | null>(null);
  const upload = useRef<AbortController | null>(null);
  useEffect(() => () => upload.current?.abort(), []);
  const busy = action.isPending || sending !== null;
  const timer = useStepText(busy && sending === null, [
    t("skills.installStep.fetching"),
    t("skills.installStep.reading"),
    t("skills.installStep.saving"),
  ]);
  const step =
    sending === null
      ? timer
      : sending < 1
        ? t("skills.zipSending", { percent: formatPercent(language, sending * 100) })
        : t("skills.installStep.saving");
  const cancel = () => {
    upload.current?.abort();
    upload.current = null;
    setSending(null);
    action.reset();
  };
  const clear = () => {
    setSelection(null);
    setPicked(new Set());
  };
  const setUrl = (value: string) => {
    updateUrl(value);
    setHidden(null);
    clear();
  };
  const forCard = !!agentId && url.trim() === initialUrl?.trim();
  const onError = (e: unknown) => setError(errorText(t, e));
  const installed = (value: unknown) => {
    const list = value as unknown[];
    if (list.length === 1) done(list[0]);
    else many(list.length);
  };
  const read = (link: string, list = false) => {
    setError(null);
    setHidden(null);
    const target = agentId && turnOn && link.trim() === initialUrl?.trim() ? { forAgentId: agentId } : {};
    action.mutate(
      { type: "import", input: { url: link, ...(list ? { list } : target), ...mine } },
      {
        onSuccess: (result) => {
          const found = skillPickOf(result);
          if (!found) return done(result);
          setSelection(found);
          setPicked(new Set());
        },
        onError: (e) => {
          const missing = hiddenRepoOf(e);
          if (missing) setHidden(missing);
          else onError(e);
        },
      },
    );
  };
  const github = () => {
    if (!isGithubSkillLink(url)) return setError(t("skills.githubInvalid"));
    if (!selection) return read(url.trim());
    const paths = selection.choices.map((c) => c.path).filter((p) => picked.has(p));
    if (!paths.length) return setError(t("skills.pickMissing"));
    action.mutate(
      { type: "importPicked", url: url.trim(), paths, forAgentId: forCard && turnOn ? agentId : undefined, ...mine },
      { onSuccess: installed, onError },
    );
  };
  const zip = async (size: number | undefined, load?: () => Promise<string>) => {
    if (!load) return setError(t("skills.zipMissing"));
    if ((size ?? 0) > SKILL_ZIP_BYTES || upload.current) return;
    const controller = new AbortController();
    upload.current = controller;
    const { signal } = controller;
    setSending(0);
    const finish = () => {
      if (signal.aborted) return;
      upload.current = null;
      setSending(null);
    };
    let zipBase64: string;
    try {
      zipBase64 = await load();
    } catch {
      if (!signal.aborted) setError(t("common.unknownError"));
      return finish();
    }
    if (signal.aborted) return;
    action.mutate(
      {
        type: "import",
        input: { zipBase64, ...mine },
        upload: {
          signal,
          onProgress: (p) => {
            if (upload.current === controller) setSending(p);
          },
        },
      },
      {
        onSuccess: (s) => {
          if (!signal.aborted) done(s);
        },
        onError: (e) => {
          if (!signal.aborted) setError(errorText(t, e, language, { maxMb: SKILL_ZIP_MB }));
        },
        onSettled: finish,
      },
    );
  };
  const write = (form: { name: string; description: string; body: string }) => {
    const name = form.name.trim(),
      description = form.description.trim();
    if (!name || !description || !form.body.trim()) return setError(t("skills.writeMissing"));
    action.mutate(
      { type: "create", input: { name, description, body: form.body, ...mine } },
      { onSuccess: done, onError },
    );
  };
  const pick = (paths: string[], on: boolean) => setPicked((current) => pickSkills(current, paths, on));
  return {
    url,
    setUrl,
    error,
    setError,
    hidden,
    setHidden,
    selection,
    picked,
    pick,
    turnOn,
    setTurnOn,
    forCard,
    busy,
    step,
    sending,
    cancel,
    clear,
    read,
    github,
    zip,
    write,
    installed,
    onError,
  };
}
