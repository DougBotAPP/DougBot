import {
  type Artifact,
  useApi,
  useArtifacts,
  useCreateWhatsAppQuickReply,
  useDeleteWhatsAppQuickReply,
  useSendWhatsAppDriveFile,
  useUpdateWhatsAppQuickReply,
  type WhatsAppQuickReply,
} from "@dougbot/client";
import { clockAt } from "@dougbot/client/lib/format";
import {
  Button,
  Dialog,
  DialogBody,
  DialogFooter,
  Field,
  FormStack,
  Icon,
  type IconName,
  Input,
  SearchInput,
  Spinner,
  Textarea,
} from "@dougbot/ui";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/components/org-context";
import { useWhatsAppError } from "@/components/whatsapp/whatsapp-errors";
import type { WhatsAppWords } from "@/components/whatsapp/words";
import { useToast } from "@/lib/toast";

function artifactIcon(kind: Artifact["kind"]): IconName {
  switch (kind) {
    case "document":
      return "document";
    case "table":
    case "spreadsheet":
      return "spreadsheet";
    case "slides":
      return "slides";
    case "canvas":
      return "canvas";
    case "diagram":
      return "diagram";
    case "diff":
      return "code";
    case "html":
      return "page";
    default:
      return "file";
  }
}

/** Dialog to create, edit and delete workspace/account quick replies. */
export function QuickRepliesDialog({
  accountId,
  replies,
  onClose,
  w,
}: {
  accountId: string;
  replies: WhatsAppQuickReply[];
  onClose: () => void;
  w: WhatsAppWords;
}) {
  const { org } = useOrg();
  const create = useCreateWhatsAppQuickReply(org.id);
  const update = useUpdateWhatsAppQuickReply(org.id);
  const remove = useDeleteWhatsAppQuickReply(org.id);
  const toast = useToast();
  const say = useWhatsAppError();

  const [editingId, setEditingId] = useState<string | null>(null);
  const [shortcut, setShortcut] = useState("");
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");

  const resetForm = () => {
    setEditingId(null);
    setShortcut("");
    setTitle("");
    setBody("");
  };

  const startEdit = (reply: WhatsAppQuickReply) => {
    setEditingId(reply.id);
    setShortcut(reply.shortcut);
    setTitle(reply.title);
    setBody(reply.body);
  };

  const saving = create.isPending || update.isPending;
  const cleanShortcut = shortcut.trim().replace(/^\/+/, "");
  const canSave = cleanShortcut.length > 0 && body.trim().length > 0 && !saving;

  const submit = () => {
    if (!canSave) return;
    if (editingId) {
      update.mutate(
        { replyId: editingId, shortcut: cleanShortcut, title: title.trim() || cleanShortcut, body: body.trim() },
        {
          onSuccess: () => resetForm(),
          onError: (e) => toast.show(say(e), "error"),
        },
      );
    } else {
      create.mutate(
        { accountId, shortcut: cleanShortcut, title: title.trim() || cleanShortcut, body: body.trim() },
        {
          onSuccess: () => resetForm(),
          onError: (e) => toast.show(say(e), "error"),
        },
      );
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={w.extras.manageReplies}
      closeLabel={w.connectDialog.close}
      width={560}
    >
      <DialogBody>
        <div className="wa-qr-mgr">
          <FormStack className="wa-qr-mgr__form">
            <div className="wa-qr-mgr__row">
              <Field label={w.extras.shortcut}>
                <Input
                  value={shortcut}
                  placeholder={w.extras.shortcutPlaceholder}
                  onChange={(e) => setShortcut(e.target.value)}
                />
              </Field>
              <Field label={w.extras.title}>
                <Input
                  value={title}
                  placeholder={w.extras.titlePlaceholder}
                  onChange={(e) => setTitle(e.target.value)}
                />
              </Field>
            </div>
            <Field label={w.extras.body} example={w.extras.bodyHint}>
              <Textarea
                rows={3}
                value={body}
                placeholder={w.extras.bodyPlaceholder}
                onChange={(e) => setBody(e.target.value)}
              />
            </Field>
            <div className="wa-qr-mgr__actions">
              {editingId && (
                <Button variant="ghost" size="sm" onClick={resetForm}>
                  {w.extras.cancel}
                </Button>
              )}
              <Button variant="primary" size="sm" loading={saving} disabled={!canSave} onClick={submit}>
                {editingId ? w.extras.save : w.extras.newReply}
              </Button>
            </div>
          </FormStack>

          <div className="wa-qr-mgr__list">
            {replies.length === 0 ? (
              <p className="wa-qr-mgr__empty">{w.extras.quickRepliesEmpty}</p>
            ) : (
              replies.map((reply) => (
                <div key={reply.id} className="wa-qr-mgr__item">
                  <div className="wa-qr-mgr__item-text">
                    <div className="wa-qr-mgr__item-head">
                      <code className="ac-inlinecode">/{reply.shortcut}</code>
                      <strong>{reply.title}</strong>
                    </div>
                    <p>{reply.body}</p>
                  </div>
                  <div className="wa-qr-mgr__item-btns">
                    <Button
                      variant="ghost"
                      size="sm"
                      iconOnly
                      icon="edit"
                      aria-label={w.extras.editReply}
                      onClick={() => startEdit(reply)}
                    />
                    <Button
                      variant="ghost"
                      size="sm"
                      iconOnly
                      icon="trash"
                      aria-label={w.extras.deleteReply}
                      loading={remove.isPending && remove.variables === reply.id}
                      onClick={() =>
                        remove.mutate(reply.id, {
                          onSuccess: () => {
                            if (editingId === reply.id) resetForm();
                          },
                          onError: (e) => toast.show(say(e), "error"),
                        })
                      }
                    />
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      </DialogBody>
      <DialogFooter>
        <Button variant="default" onClick={onClose}>
          {w.connectDialog.close}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}

/** Dialog to pick an existing Drive file and send it into the WhatsApp conversation. */
export function DrivePickerDialog({
  accountId,
  chatId,
  onClose,
  w,
}: {
  accountId: string;
  chatId: string;
  onClose: () => void;
  w: WhatsAppWords;
}) {
  const { i18n } = useTranslation();
  const { org } = useOrg();
  const api = useApi();
  const toast = useToast();
  const say = useWhatsAppError();
  const [search, setSearch] = useState("");
  const filters = useMemo(() => (search.trim() ? { q: search.trim() } : {}), [search]);
  const drive = useArtifacts(org.id, filters, Boolean(api.artifacts?.page));
  const sendDrive = useSendWhatsAppDriveFile(org.id, accountId);
  const [sendingId, setSendingId] = useState<string | null>(null);

  const items = drive.artifacts ?? [];

  const handlePick = async (artifact: Artifact) => {
    if (sendingId) return;
    setSendingId(artifact.id);
    try {
      await sendDrive.mutateAsync({ chatId, artifactId: artifact.id });
      toast.show(w.extras.driveSent);
      onClose();
    } catch (e) {
      toast.show(say(e), "error");
      setSendingId(null);
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={w.extras.driveTitle}
      closeLabel={w.connectDialog.close}
      width={480}
    >
      <DialogBody>
        <div className="wa-drive">
          <SearchInput
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={w.extras.driveSearch}
            aria-label={w.extras.driveSearch}
          />
          <div className="wa-drive-list">
            {drive.isPending ? (
              <span className="wa-side__wait" role="status">
                <Spinner />
              </span>
            ) : items.length === 0 ? (
              <p className="wa-drive__empty">{w.extras.driveEmpty}</p>
            ) : (
              items.map((file) => (
                <button
                  key={file.id}
                  type="button"
                  className="wa-drive-list__item"
                  disabled={sendingId !== null}
                  onClick={() => void handlePick(file)}
                >
                  <Icon name={artifactIcon(file.kind)} size={16} />
                  <span className="wa-drive-list__info">
                    <strong>{file.title}</strong>
                    <small>{clockAt(i18n.language, file.updatedAt)}</small>
                  </span>
                  {sendingId === file.id ? <Spinner size={14} /> : <Icon name="send" size={14} />}
                </button>
              ))
            )}
            {drive.hasNextPage && (
              <Button
                className="wa-side__more"
                variant="ghost"
                size="sm"
                loading={drive.isFetchingNextPage}
                onClick={() => void drive.fetchNextPage()}
              >
                {w.loadMoreChats}
              </Button>
            )}
          </div>
        </div>
      </DialogBody>
      <DialogFooter>
        <Button variant="default" onClick={onClose}>
          {w.connectDialog.cancel}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
