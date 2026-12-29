import { type Person, useRemovalPreview, useRemoveMember } from "@dougbot/client";
import { errorText } from "@dougbot/client/lib/errors";
import { removalLines } from "@dougbot/client/lib/removal";
import { Alert, Button, Dialog, DialogBody, DialogFooter } from "@dougbot/ui";
import { useNavigate } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { LoadingList } from "@/components/Loading";
import { useOrg } from "@/components/org-context";
import { useToast } from "@/lib/toast";

/**
 * "Remover do workspace" (or "Sair do workspace" on one's own row): says what goes with the person, as the server
 * reads it (`GET …/members/{userId}/removal`, refused as the removal would be), then removes them.
 */
export function RemoveMemberDialog({
  person,
  onClose,
}: {
  person: Pick<Person, "userId" | "name"> | null;
  onClose: () => void;
}) {
  if (!person) return null;
  return <RemoveMemberDialogBody person={person} onClose={onClose} />;
}

function RemoveMemberDialogBody({ person, onClose }: { person: Pick<Person, "userId" | "name">; onClose: () => void }) {
  const { t } = useTranslation();
  const { org, me } = useOrg();
  const toast = useToast();
  const navigate = useNavigate();
  const remove = useRemoveMember(org.id);
  const preview = useRemovalPreview(org.id, person.userId);
  const mine = person.userId === me.user.id;
  const name = person.name;
  const p = preview.data;
  const lines = p ? removalLines(t, p, { name, org: org.name, mine, meId: me.user.id }) : [];
  const confirm = () => {
    remove.mutate(person.userId, {
      onSuccess: () => {
        onClose();
        if (mine) {
          toast.show(t("members.remove.left", { org: org.name }));
          void navigate({ to: "/", replace: true });
        } else {
          // Agents left without that person's plan: the first one's "Quem pensa", one click away.
          const lost = p?.losePlan[0];
          toast.show(
            t("members.remove.done", { name, org: org.name }),
            "success",
            lost && {
              label: t("usageCard.chooseBrain"),
              run: () =>
                void navigate({
                  to: "/org/$orgId/agents/$agentId",
                  params: { orgId: org.id, agentId: lost.id },
                  search: { tab: "settings", sec: "brain", brain: "switch" },
                }),
            },
          );
        }
      },
      onError: (e) => toast.show(errorText(t, e), "error"),
    });
  };
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title={
        mine ? t("members.remove.leaveTitle", { org: org.name }) : t("members.remove.title", { name, org: org.name })
      }
      closeLabel={t("common.close")}
      width={480}
    >
      <DialogBody>
        {preview.isLoading && <LoadingList count={3} />}
        {preview.error && <Alert>{errorText(t, preview.error)}</Alert>}
        {lines.length > 0 && (
          <ul className="members-remove__lines">
            {lines.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        )}
      </DialogBody>
      <DialogFooter>
        <Button onClick={onClose}>{t("common.cancel")}</Button>
        <Button variant="danger" disabled={!p} loading={remove.isPending} onClick={confirm}>
          {mine ? t("members.remove.confirmLeave", { org: org.name }) : t("members.remove.confirm", { name })}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
