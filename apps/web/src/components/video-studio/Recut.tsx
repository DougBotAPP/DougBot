import type { VideoReview } from "@dougbot/client";
import { errorText } from "@dougbot/client/lib/errors";
import { recutInput } from "@dougbot/client/lib/film-review";
import { can } from "@dougbot/client/lib/permissions";
import { Button, Dialog, DialogBody, DialogFooter, Field, Select } from "@dougbot/ui";
import type { StudioAspect } from "@dougbot/ui/app-api";
import { useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useApi } from "@/api/context";
import { useOrg } from "@/components/org-context";
import { useToast } from "@/lib/toast";

export function Recut({ review, video, busy }: { review: VideoReview; video: HTMLVideoElement | null; busy: boolean }) {
  const { org } = useOrg();
  const { studio } = useApi();
  const { i18n, t } = useTranslation();
  const pt = i18n.language.startsWith("pt");
  const toast = useToast();
  const navigate = useNavigate();
  const [format, setFormat] = useState<StudioAspect>();
  const [saving, setSaving] = useState(false);
  if (
    !studio ||
    !review.artifactId ||
    review.status === "archived" ||
    !can(org, "assign_work") ||
    !can(org, "upload_files")
  )
    return null;
  const title = pt ? "Remontar uma cópia" : "Recut a copy";
  const create = async () => {
    if (!format || saving) return;
    setSaving(true);
    try {
      const created = await studio.create(org.id, recutInput(review, format, pt));
      await navigate({ to: "/org/$orgId/video-studio", params: { orgId: org.id }, search: { project: created.id } });
    } catch (e) {
      toast.show(errorText(t, e), "error");
    } finally {
      setSaving(false);
    }
  };
  return (
    <div className="vr-extras">
      <div>
        <Button
          icon="layers"
          size="sm"
          disabled={busy}
          onClick={() => {
            video?.pause();
            const ratio = video?.videoHeight ? video.videoWidth / video.videoHeight : 16 / 9;
            setFormat(ratio < 0.8 ? "9:16" : ratio > 1.25 ? "16:9" : "1:1");
          }}
        >
          {title}
        </Button>
      </div>
      {format && (
        <Dialog
          open
          title={title}
          width={440}
          closeLabel={pt ? "Cancelar" : "Cancel"}
          onOpenChange={(v) => {
            if (!saving && !v) setFormat(undefined);
          }}
        >
          <DialogBody>
            <p>
              {pt
                ? `A V${review.version} e suas aprovações ficam intactas. O novo projeto usa o vídeo já montado e os capítulos salvos. Criar a cópia não consome créditos.`
                : `V${review.version} and its approvals stay intact. The new project uses the rendered video and saved chapters. Creating this copy costs no credits.`}
            </p>
            <Field label={pt ? "Formato" : "Aspect ratio"}>
              <Select
                value={format}
                onValueChange={(v) => setFormat(v as StudioAspect)}
                options={["16:9", "9:16", "1:1"].map((value) => ({ value, label: value }))}
              />
            </Field>
          </DialogBody>
          <DialogFooter>
            <Button disabled={saving} onClick={() => setFormat(undefined)}>
              {pt ? "Cancelar" : "Cancel"}
            </Button>
            <Button variant="primary" loading={saving} onClick={() => void create()}>
              {pt ? "Criar cópia" : "Create copy"}
            </Button>
          </DialogFooter>
        </Dialog>
      )}
    </div>
  );
}
