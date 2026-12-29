import { hostParts, type QrPayload, qrCopyText, qrOpenUrl, readQr } from "@dougbot/client/lib/qr-safety";
import { Alert, Button, Dialog, DialogBody, DialogFooter } from "@dougbot/ui";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { copyText } from "@/lib/context-menu";
import "./delivery-kit.css";

/** What a code holds, before anything opens: loaded lazily only when the person opens the QR preview dialog. */
export function QrPeekDialogBody({ text, open, onClose }: { text: string; open: boolean; onClose: () => void }) {
  const { t } = useTranslation();
  const [confirming, setConfirming] = useState(false);
  const [copied, setCopied] = useState(false);
  const payload = readQr(text);
  const url = qrOpenUrl(payload);
  const close = () => {
    setConfirming(false);
    setCopied(false);
    onClose();
  };
  const openLabel =
    payload.kind === "phone"
      ? t("deliveryKit.qr.call")
      : payload.kind === "email"
        ? t("deliveryKit.qr.write")
        : payload.kind === "sms"
          ? t("deliveryKit.qr.sendSms")
          : t("deliveryKit.qr.open");
  const copyLabel =
    payload.kind === "wifi" && payload.password
      ? t("deliveryKit.qr.copyPassword")
      : payload.kind === "pix"
        ? t("deliveryKit.qr.copyCode")
        : t("deliveryKit.qr.copy");
  const risky = payload.warnings.length > 0;
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => !o && close()}
      title={confirming ? t("deliveryKit.qr.confirmTitle") : t("deliveryKit.qr.title")}
      description={confirming ? t("deliveryKit.qr.confirmBody") : t("deliveryKit.qr.local")}
      closeLabel={t("common.close")}
      width={480}
    >
      <DialogBody className="qr-peek">
        <QrWhat payload={payload} />
        {payload.warnings.length > 0 && (
          <ul className="qr-peek__warnings">
            {payload.warnings.map((w) => (
              <li key={w}>
                <Alert icon="shield">{t(`deliveryKit.qr.warning.${w}`)}</Alert>
              </li>
            ))}
          </ul>
        )}
        {payload.kind === "pix" && <p className="small qr-peek__note">{t("deliveryKit.qr.pixNote")}</p>}
        {payload.kind === "blocked" && <p className="small qr-peek__note">{t("deliveryKit.qr.blockedNote")}</p>}
      </DialogBody>
      <DialogFooter>
        {confirming ? (
          <>
            <Button onClick={() => setConfirming(false)}>{t("common.cancel")}</Button>
            <Button
              variant={risky ? "danger" : "primary"}
              icon="external"
              onClick={() => {
                if (url) window.open(url, "_blank", "noopener,noreferrer");
                close();
              }}
            >
              {risky ? t("deliveryKit.qr.openAnyway") : openLabel}
            </Button>
          </>
        ) : (
          <>
            <Button
              icon={copied ? "checks" : "copy"}
              onClick={() => void copyText(qrCopyText(payload), () => setCopied(true))}
            >
              {copied ? t("deliveryKit.qr.copied") : copyLabel}
            </Button>
            {url && (
              <Button variant="primary" icon="external" onClick={() => setConfirming(true)}>
                {openLabel}
              </Button>
            )}
          </>
        )}
      </DialogFooter>
    </Dialog>
  );
}

function QrWhat({ payload }: { payload: QrPayload }) {
  const { t } = useTranslation();
  const kind = <span className="ac-eyebrow">{String(t(`deliveryKit.qr.kind.${payload.kind}`))}</span>;
  switch (payload.kind) {
    case "link": {
      const { lead, site } = hostParts(payload.host);
      return (
        <div className="qr-peek__what">
          {kind}
          <span className="small muted">{t("deliveryKit.qr.opensSite")}</span>
          <span className="qr-peek__host">
            <span className="qr-peek__lead">{lead}</span>
            <span className="qr-peek__site">{site}</span>
          </span>
          <span className="qr-peek__raw">{payload.url}</span>
        </div>
      );
    }
    case "email":
      return (
        <div className="qr-peek__what">
          {kind}
          <span className="qr-peek__host">{payload.address}</span>
          {payload.subject && <span className="small muted">{payload.subject}</span>}
        </div>
      );
    case "phone":
    case "sms":
      return (
        <div className="qr-peek__what">
          {kind}
          <span className="qr-peek__host">{payload.number}</span>
          {payload.kind === "sms" && payload.body && <span className="qr-peek__raw">{payload.body}</span>}
        </div>
      );
    case "wifi":
      return (
        <div className="qr-peek__what">
          {kind}
          <dl className="qr-peek__facts">
            {payload.ssid && (
              <>
                <dt>{t("deliveryKit.qr.network")}</dt>
                <dd>{payload.ssid}</dd>
              </>
            )}
            {payload.security && (
              <>
                <dt>{t("deliveryKit.qr.security")}</dt>
                <dd>{payload.security}</dd>
              </>
            )}
            {payload.password && (
              <>
                <dt>{t("deliveryKit.qr.password")}</dt>
                <dd className="qr-peek__raw">{payload.password}</dd>
              </>
            )}
          </dl>
          {payload.hidden && <span className="small muted">{t("deliveryKit.qr.hiddenNetwork")}</span>}
        </div>
      );
    case "pix":
      return (
        <div className="qr-peek__what">
          {kind}
          <dl className="qr-peek__facts">
            {payload.receiver && (
              <>
                <dt>{t("deliveryKit.qr.receiver")}</dt>
                <dd>{payload.receiver}</dd>
              </>
            )}
            {payload.amount && (
              <>
                <dt>{t("deliveryKit.qr.amount")}</dt>
                <dd>{payload.amount}</dd>
              </>
            )}
          </dl>
          <span className="qr-peek__raw">{payload.code}</span>
        </div>
      );
    case "blocked":
    case "text":
      return (
        <div className="qr-peek__what">
          {kind}
          <span className="qr-peek__raw">{payload.text}</span>
        </div>
      );
  }
}
