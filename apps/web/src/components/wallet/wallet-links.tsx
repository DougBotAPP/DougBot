import {
  creditsPlace,
  hasWallet,
  useAuthConfig,
  useWallet,
  type WalletServiceId,
  walletServiceOf,
} from "@dougbot/client";
import { Link } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { useOrg } from "../org-context";

/*
 * Doug Wallet's way in (docs/adr/doug-0135-doug-wallet.md §9): where this server has a wallet, every "buy credits" in
 * the product opens its page; with none, there is no "buy credits" at all (`creditsPlace`).
 */

/** This server has Doug Wallet (`AuthConfig.wallet`): its page exists and the links lead there. */
export const useWalletOn = () => hasWallet(useAuthConfig().data);

/**
 * One "buy credits" link: Doug Wallet's page where the server has it, the Mídia page (which keeps its own dialog) on a
 * server from before the wallet, and nothing where there is no wallet.
 */
export function CreditsLink({ children, className }: { children: ReactNode; className?: string }) {
  const { org } = useOrg();
  const place = creditsPlace(useAuthConfig().data);
  if (!place) return null;
  return (
    <Link
      to={place === "wallet" ? "/org/$orgId/wallet" : "/org/$orgId/media"}
      params={{ orgId: org.id }}
      className={className}
    >
      {children}
    </Link>
  );
}

/**
 * One service as Doug Wallet's view says it here, for a card with a key of one's own (GPT-Live, Jev, speech): null
 * where the server has no wallet, the wallet didn't answer the view, or doesn't offer that service. Then the card stays
 * as it was before the wallet.
 */
export function useWalletService(id: WalletServiceId) {
  const { org } = useOrg();
  const on = useWalletOn();
  const view = useWallet(org.id, on).data;
  return on ? walletServiceOf(view, id) : null;
}
