import type { ApprovalEmail, ApprovalEmailFile } from "@dougbot/client";
import { emailFileNote, emailFiles, missesFile } from "@dougbot/client/lib/approval-email";
import { fileIcon } from "@dougbot/client/lib/files";
import { Icon } from "@dougbot/ui";
import { useTranslation } from "react-i18next";
import { useMaybeArtifactViewer } from "@/components/artifacts/ArtifactViewer";
import "./email-letter.css";

/**
 * The files an email carries, each as a tile with its type and size: one kept in the Drive opens. With none while its
 * words speak of an attachment, a line says so, before anyone approves it.
 */
export function EmailFiles({ email }: { email: ApprovalEmail }) {
  const { t } = useTranslation();
  const files = emailFiles(email);
  if (missesFile(email))
    return (
      <p className="email-files__none ac-iconline">
        <Icon name="alert" size={14} />
        <span>{t("approval.email.missingFile")}</span>
      </p>
    );
  if (files.length === 0) return null;
  return (
    <ul className="email-files" aria-label={t("approval.email.attachments")}>
      {files.map((file, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: two files may share a name, and the list never moves
        <li key={i}>
          <EmailFile file={file} />
        </li>
      ))}
    </ul>
  );
}

function EmailFile({ file }: { file: ApprovalEmailFile }) {
  const { t, i18n } = useTranslation();
  const viewer = useMaybeArtifactViewer();
  const { artifactId } = file;
  const name = file.name || t("approval.email.unnamedFile");
  const note = emailFileNote(i18n.language, file);
  const inside = (
    <>
      <span className="email-file__icon" aria-hidden="true">
        <Icon name={fileIcon(file.name, file.contentType ?? "")} size={18} />
      </span>
      <span className="email-file__words">
        <span className="email-file__name">{name}</span>
        {note && <span className="email-file__note">{note}</span>}
      </span>
    </>
  );
  return artifactId && viewer ? (
    <button
      type="button"
      className="email-file"
      onClick={(e) => {
        e.stopPropagation();
        viewer.open(artifactId);
      }}
    >
      {inside}
    </button>
  ) : (
    <span className="email-file">{inside}</span>
  );
}
