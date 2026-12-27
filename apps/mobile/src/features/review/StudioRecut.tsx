import { useApi, type VideoReview } from "@dougbot/client";
import { recutInput } from "@dougbot/client/lib/film-review";
import { can } from "@dougbot/client/lib/permissions";
import { useState } from "react";
import { useOrg } from "@/providers/org";
import { Button } from "@/ui";
import { router } from "@/ui/navigation";
import { useErrorToast } from "../shared/hooks";
import { pickOne } from "../shared/PickerSheet";
import { useStudioWords } from "./StudioFields";

export function StudioRecut({ review, busy }: { review: VideoReview; busy: boolean }) {
  const { org, orgId } = useOrg();
  const { studio } = useApi();
  const { pt } = useStudioWords();
  const [saving, setSaving] = useState(false);
  const failed = useErrorToast();
  if (
    !studio ||
    !review.artifactId ||
    review.status === "archived" ||
    !can(org, "assign_work") ||
    !can(org, "upload_files")
  )
    return null;
  const create = async () => {
    const aspect = await pickOne({
      title: pt ? "Formato da cópia sem custo" : "Free copy format",
      options: ["16:9", "9:16", "1:1"].map((key) => ({ key, label: key })),
    });
    if (aspect !== "16:9" && aspect !== "1:1" && aspect !== "9:16") return;
    setSaving(true);
    try {
      const created = await studio.create(orgId, recutInput(review, aspect, pt));
      router.push(`/video-studio?page=production&production=${created.id}`);
    } catch (e) {
      failed(e);
    } finally {
      setSaving(false);
    }
  };
  return (
    <Button
      wide
      variant="secondary"
      disabled={busy}
      loading={saving}
      label={pt ? "Remontar uma cópia" : "Recut a copy"}
      onPress={() => void create()}
    />
  );
}
