import { lazy, type ReactNode, Suspense, useState } from "react";
import { useOpenParam } from "@/lib/open-param";

const LazyDeleteAccountDialog = lazy(() =>
  import("./DeleteAccountDialog").then((m) => ({ default: m.DeleteAccountDialogContent })),
);

/**
 * Deleting my account (Configurações › Sua conta): lazily loads the dialog chunk only once opened.
 */
export function DeleteAccountDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [mounted, setMounted] = useState(open);
  if (open && !mounted) setMounted(true);
  if (!mounted) return null;
  return (
    <Suspense fallback={null}>
      <LazyDeleteAccountDialog open={open} onClose={onClose} />
    </Suspense>
  );
}

/**
 * "Apagar conta" where Sua conta is out of reach (`accountOutOfReach`): a closed workspace's screen and the onboarding,
 * for someone with no workspace that opens. `trigger` draws the button; the dialog is kept in the address
 * (`?account=delete`), so a sign-in again (adding a password may ask for one) comes back to it.
 */
export function DeleteAccountEntry({ trigger }: { trigger: (open: () => void) => ReactNode }) {
  const [account, setAccount] = useOpenParam("account");
  return (
    <>
      {trigger(() => setAccount("delete"))}
      {account === "delete" && <DeleteAccountDialog open onClose={() => setAccount(null)} />}
    </>
  );
}
