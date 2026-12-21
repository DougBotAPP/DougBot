import { errorText } from "@dougbot/client/lib/errors";
import { Alert, Button, Textarea } from "@dougbot/ui";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useToast } from "@/lib/toast";

export function DocNote({ send, cancel }: { send: (note: string) => Promise<void>; cancel: () => void }) {
  const { t } = useTranslation();
  const toast = useToast();
  const [note, setNote] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();
  const label = t("approval.googleDoc.changes.note");
  return (
    <div className="gdoc-note">
      <Textarea
        rows={2}
        aria-label={label}
        placeholder={label}
        maxLength={2000}
        value={note}
        disabled={pending}
        onChange={(e) => setNote(e.currentTarget.value)}
      />
      {error && <Alert tone="danger">{error}</Alert>}
      <div className="gdoc-action__acts">
        <Button size="sm" onClick={cancel} disabled={pending}>
          {t("common.cancel")}
        </Button>
        <Button
          size="sm"
          variant="primary"
          disabled={pending || !note.trim()}
          loading={pending}
          onClick={async () => {
            setPending(true);
            try {
              await send(note.trim());
              toast.show(t("approval.googleDoc.changes.sent"));
            } catch (e) {
              setError(errorText(t, e));
              setPending(false);
            }
          }}
        >
          {t("channel.send")}
        </Button>
      </div>
    </div>
  );
}
