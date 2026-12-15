# doug-0195: The delivery kit and QR codes in pictures

Status: accepted, 2026-12-15. This instance's own.

## Context

Files an agent makes leave DougBot under their tool's name ("output.png", "generated-image-3.webp"), with no version,
and sometimes with an extension that doesn't match their bytes. A person who reviews a delivery in versions has no way
to say which ones are good, nor to take the good ones home together. Pictures people receive often carry a QR code that
nobody can read without a second device, and a link opened from a picture is a common way in for phishing.

## Decision

1. **The copy's name, never the stored file's.** `deliveryFileName` (`packages/client/src/lib/delivery-kit.ts`) names
   what a person saves: an agent's file by its title, else a telling original name, else the conversation's context,
   else "entrega"; "v2", "v3" once a file has more than one version ("v1" too then); the extension its content type
   really has, an agreeing one kept, an asked format first. A person's upload keeps its own name. The web passes the
   name as `?name=` to `…/artifacts/{id}/file` (the server only sanitizes it into `Content-Disposition`); the phone
   names its local copy. The stored file and its `fileName` never change.
2. **Approvals are per version.** `artifact_approvals` (one row per `artifact_id` + `version`, `EXTRA_COLUMNS`,
   erased by a workspace reset) holds what a person approved, several versions of one file allowed. Only `kind = file`
   (uploaded or generated files): their stored bytes are what leaves, never a rendering of a live file. Anyone who
   opens the file may approve or take back (`packages/engine/src/delivery-approvals.ts`, routes in
   `apps/server/src/routes/app/delivery-approvals.ts`).
3. **The kit is only approved versions, in delivery order.** `GET …/channels/{id}/approved-deliveries` lists them for
   a reader of the conversation (files in the trash and expired drafts left out, at most 500). `approvedKit` numbers
   and names them ("01 - Logo Acme v2.png") under a folder named after the conversation, names unique whatever their
   case. The web and the desktop write one ZIP in the browser (`zip-store.ts`: stored, UTF-8 names, CRC-32, no zip64;
   past 4 GB or 65,535 files they save the files one by one). The phone adds pictures and clips to Fotos one after
   another, so the gallery shows them in sequence, and offers everything else through the share sheet, in order.
4. **QR codes are read on the device and opened only on confirmation.** The web uses the browser's `BarcodeDetector`
   with a local jsQR fallback. The phone uses `expo-camera`'s `scanFromURLAsync` on the picture's light copy.
   Nothing is sent anywhere. `readQr` (`qr-safety.ts`) says what a code holds (link, e-mail, phone, SMS, Wi-Fi, Pix,
   text) and what calls for care (http, a bare IP, a lookalike name, credentials before an @, shorteners, odd ports,
   invisible characters); `javascript:`, `data:`, `file:` and app schemes never open. A link opens only after a second
   press ("Abrir mesmo assim" when it carries a warning); Wi-Fi and Pix only copy.

## Consequences

The server learns one table and four routes; naming and ordering are pure functions both apps share and test. A file
approved and later trashed leaves the kit. An older app shows no approvals (the client methods are optional).
