import type { Artifact } from "@dougbot/client";
import { onlyItsConversation } from "@dougbot/client/lib/drive";
import { lazy, Suspense, useState } from "react";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/components/org-context";
import { copyText } from "@/lib/context-menu";
import { useToast } from "@/lib/toast";
import { artifactLink } from "./ArtifactViewer";

const LazyShareDialogBody = lazy(() => import("./ShareDialogBody").then((m) => ({ default: m.ShareDialogBody })));

/**
 * Compartilhar, for any file (ADR 0157), and Copiar link: a link copies at once when everyone it may reach opens it;
 * one only a private conversation sees opens the dialog, which says so beside its own Copiar link.
 */
export function useFileShare() {
  const { t } = useTranslation();
  const { org } = useOrg();
  const toast = useToast();
  const [target, setTarget] = useState<Artifact | null>(null);
  return {
    open: (a: Artifact) => setTarget(a),
    copyLink: (a: Artifact, version?: number) => {
      if (onlyItsConversation(a)) setTarget(a);
      else
        void copyText(artifactLink(window.location.origin, org.id, a.id, version), () => toast.show(t("share.copied")));
    },
    dialog: target ? <ShareDialog key={target.id} artifact={target} onClose={() => setTarget(null)} /> : null,
  };
}

/**
 * The share dialog, Google Drive style (ADR 0157): self-split so file cards and actions never pull the dialog subtree
 * or avatar/directory dependencies until someone clicks Compartilhar.
 */
export function ShareDialog({ artifact, onClose }: { artifact: Artifact; onClose: () => void }) {
  return (
    <Suspense fallback={null}>
      <LazyShareDialogBody artifact={artifact} onClose={onClose} />
    </Suspense>
  );
}
