import { type PortalBrandSettings, useApi } from "@dougbot/client";
import { Button, Dialog, DialogBody, DialogFooter, Field, Input, Select } from "@dougbot/ui";
import { isHexColor } from "@dougbot/ui/agent/engine";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/components/org-context";
import { useToast } from "@/lib/toast";
import { portalColors } from "@/pages/client-portal/brand";
import "@/pages/portal-clients.css";

type Brand = PortalBrandSettings["brand"];

// Only a small raster goes to the server. Re-encoding also discards the original's location and camera information.
async function logoOf(file: File) {
  if (!["image/jpeg", "image/png", "image/webp"].includes(file.type) || file.size > 5 * 1024 * 1024) throw new Error();
  const bitmap = await createImageBitmap(file);
  try {
    const canvas = document.createElement("canvas");
    const scale = Math.min(1, 128 / Math.max(bitmap.width, bitmap.height));
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error();
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL("image/png");
  } finally {
    bitmap.close();
  }
}

export function PortalBrandButton() {
  const { t } = useTranslation();
  const { org } = useOrg();
  const portal = useApi().portal;
  const [open, setOpen] = useState(false);
  const settings = useQuery({
    queryKey: ["portal-brand", org.id],
    queryFn: () => (portal as NonNullable<typeof portal>).brandSettings(org.id),
    enabled: open && Boolean(portal),
    retry: false,
  });
  return (
    <>
      <Button onClick={() => setOpen(true)}>{t("portalClients.brand.title")}</Button>
      <Dialog
        open={open}
        title={t("portalClients.brand.title")}
        closeLabel={t("common.close")}
        onOpenChange={setOpen}
        width={480}
      >
        {open && settings.data ? (
          <BrandForm key={org.id} settings={settings.data} close={() => setOpen(false)} />
        ) : (
          <DialogBody>
            {settings.isError ? (
              <>
                <p role="alert">{t("portalClients.brand.readError")}</p>
                <Button onClick={() => void settings.refetch()}>{t("common.retry")}</Button>
              </>
            ) : (
              <p>{t("common.loading")}</p>
            )}
          </DialogBody>
        )}
      </Dialog>
    </>
  );
}

function BrandForm({ settings, close }: { settings: PortalBrandSettings; close: () => void }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const api = useApi();
  const portal = api.portal as NonNullable<typeof api.portal>;
  const toast = useToast();
  const qc = useQueryClient();
  const input = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState(settings.brand);
  const change = (patch: Partial<Brand>) => setDraft((old) => ({ ...old, ...patch }));
  const image = useMutation({
    mutationFn: logoOf,
    onSuccess: (logo) => change({ logo }),
    onError: () => toast.show(t("portalClients.brand.logoError"), "error"),
  });
  const save = useMutation({
    mutationFn: (brand: Brand) => portal.saveBrand(org.id, brand),
    onSuccess: async () => {
      await Promise.all(
        ["portal-clients", "portal-brand"].map((key) => qc.invalidateQueries({ queryKey: [key, org.id] })),
      );
      toast.show(t("portalClients.brand.saved"));
      close();
    },
    onError: () => toast.show(t("portalClients.brand.writeError"), "error"),
  });
  const invalid = (value: string | null) => value !== null && !isHexColor(value);
  const name = draft.name?.trim() || org.name;
  return (
    <>
      <DialogBody>
        <div className="portal-brand__preview" style={portalColors(draft)}>
          {draft.logo && <img src={draft.logo} alt="" />}
          <strong>{name}</strong>
          <span>{t("portalClients.brand.preview")}</span>
        </div>
        <Field label={t("portalClients.brand.name")}>
          <Input
            maxLength={80}
            placeholder={org.name}
            value={draft.name ?? ""}
            onChange={(e) => change({ name: e.target.value || null })}
          />
        </Field>
        <div className="portal-clients__link">
          <input
            ref={input}
            hidden
            type="file"
            accept="image/png,image/jpeg,image/webp"
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = "";
              if (file) image.mutate(file);
            }}
          />
          <Button loading={image.isPending} onClick={() => input.current?.click()}>
            {t("portalClients.brand.logo")}
          </Button>
          {draft.logo && (
            <Button variant="ghost" onClick={() => change({ logo: null })}>
              {t("portalClients.brand.remove")}
            </Button>
          )}
        </div>
        <div className="portal-brand__colors">
          {(["primary", "accent"] as const).map((key) => (
            <Field
              key={key}
              label={t(`portalClients.brand.${key}`)}
              error={invalid(draft[key]) ? t("portalClients.brand.hex") : null}
            >
              <Input
                value={draft[key] ?? ""}
                maxLength={7}
                placeholder={key === "primary" ? "#174A45" : "#FBD377"}
                onChange={(e) => change({ [key]: e.target.value.trim() || null })}
              />
            </Field>
          ))}
        </div>
        <Field label={t("portalClients.brand.domain")}>
          <Select
            value={draft.domain ?? "default"}
            onValueChange={(host) => change({ domain: host === "default" ? null : host })}
            options={[
              { value: "default", label: t("portalClients.brand.defaultHost", { host: settings.defaultHost }) },
              ...settings.domains.map((host) => ({ value: host, label: host })),
            ]}
          />
        </Field>
        <details className="portal-brand__dns">
          <summary>{t("portalClients.brand.setup")}</summary>
          <ol>
            <li>{t("portalClients.brand.dns", { host: settings.defaultHost })}</li>
            <li>{t("portalClients.brand.tls")}</li>
            <li>{t("portalClients.brand.allow")}</li>
          </ol>
          <code>APPROVAL_PORTAL_DOMAINS={org.id}=portal.example.com</code>
        </details>
      </DialogBody>
      <DialogFooter>
        <Button onClick={close} disabled={save.isPending}>
          {t("common.cancel")}
        </Button>
        <Button
          variant="primary"
          loading={save.isPending}
          disabled={image.isPending || invalid(draft.primary) || invalid(draft.accent)}
          onClick={() => save.mutate({ ...draft, name: draft.name?.trim() || null })}
        >
          {t("common.save")}
        </Button>
      </DialogFooter>
    </>
  );
}
