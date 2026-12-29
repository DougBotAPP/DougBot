/** Doug Wallet (docs/adr/doug-0135-doug-wallet.md): one prepaid wallet for every AI that isn't an agent's brain. */
export {
  createWalletAlerts,
  noteWalletLevel,
  WALLET_CREDITS_GROUP,
  WALLET_LOW_CREDITS,
  type WalletAlerts,
  type WalletLevel,
  walletLevel,
} from "./alerts";
export {
  BALANCE_STALE_MS,
  createWalletCharges,
  creditsAt,
  refusedForGood,
  WALLET_DEFAULT_PRICING,
  type WalletCharges,
} from "./charges";
export { createDougWallet, type DougWallet, type WalletPricing, type WalletReady } from "./doug-wallet";
export {
  noteWalletRecovery,
  type ReclaimDeps,
  type ReclaimedCredits,
  reclaimByHand,
  reclaimWalletRelayCredits,
  resweepReclaimedCredits,
  walletRecoveryKey,
} from "./reclaim";
export {
  authenticateWalletRelay,
  forgetUnusedWalletRelayRegistrations,
  isUuid,
  noteCraftUnlock,
  noteWalletRelayWorkspace,
  type RelayPassthrough,
  reattachWalletRelay,
  registerWalletRelay,
  relayPassthrough,
  relayWalletKey,
  setWalletRelayBlocked,
  usedEarlierAt,
  WALLET_RELAY_LIMITS,
  WALLET_RELAY_UNUSED_MS,
  WALLET_RELAY_UNUSED_QUIET_MS,
  type WalletRelayInstallation,
  type WalletRelayInstallationFacts,
  walletKeyId,
  walletRelayInstallationFacts,
  walletRelayRequestAllowed,
} from "./relay";
export { walletRelayCredentials } from "./relay-credentials";
export { isWalletService, WALLET_SERVICES, type WalletServiceId } from "./services";
export {
  setWalletService,
  type WalletHistory,
  type WalletOtherSpend,
  type WalletPaidBy,
  type WalletPrice,
  type WalletServiceView,
  type WalletView,
  type WalletViewDeps,
  walletHistory,
  walletView,
} from "./view";
