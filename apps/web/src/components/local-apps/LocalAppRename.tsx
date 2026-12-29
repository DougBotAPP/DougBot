import { type LocalApp, useUpdateLocalApp } from "@dougbot/client";
import { Button, Input } from "@dougbot/ui";
import { useState } from "react";
import { useToast } from "@/lib/toast";
import { useLocalAppError, useLocalAppsWords } from "./words";

type Rename = { app: Pick<LocalApp, "id" | "name">; close: () => void };

/** A catalog card needs a mutation only while its editor is open. */
export function CardRename({ orgId, ...props }: Rename & { orgId: string }) {
  const update = useUpdateLocalApp(orgId);
  return <LocalAppRename {...props} update={update} />;
}

/** The full view shares its pending state with the revision controls. */
export function LocalAppRename({
  app,
  update,
  close,
  notify,
}: Rename & { update: ReturnType<typeof useUpdateLocalApp>; notify?: boolean }) {
  const w = useLocalAppsWords();
  const toast = useToast();
  const say = useLocalAppError();
  const [draft, setDraft] = useState(app.name);
  const commit = () => {
    const name = draft.trim();
    if (!name || name === app.name) return close();
    update.mutate(
      { appId: app.id, input: { name } },
      {
        onSuccess: () => {
          if (notify) toast.show(w.savedName, "success");
          close();
        },
        onError: (error) => toast.show(say(error), "error"),
      },
    );
  };
  return (
    <form
      className="la-rename"
      onSubmit={(e) => {
        e.preventDefault();
        if (!update.isPending) commit();
      }}
    >
      <Input
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape") close();
        }}
        aria-label={w.rename}
        disabled={update.isPending}
        autoFocus
      />
      <Button
        type="submit"
        size="sm"
        variant="default"
        iconOnly
        icon="check"
        loading={update.isPending}
        aria-label={w.saveName}
      />
    </form>
  );
}
