import type { ComponentType } from "react";
import { Platform, type ViewProps } from "react-native";
import type { ConvoShape } from "../ListRow";

export interface NativeChatRowProps extends ViewProps {
  /** How the row is laid, `ListRow`'s `convo`. */
  shape: ConvoShape;
  title: string;
  titleColor: number;
  unread: boolean;
  timeText?: string | null;
  timeColor?: number;
  pinned?: boolean;
  freshDot?: boolean;
  overText?: string | null;
  overColor?: number;
  subIconKind?: number;
  subIconColor?: number;
  subLead?: string | null;
  subLeadColor?: number;
  subLeadMedium?: boolean;
  subText?: string | null;
  subColor?: number;
  pausedTagText?: string | null;
  pausedColor?: number;
  trailingKind?: number;
  trailingText?: string | null;
  trailingColor?: number;
  trailingPercent?: number;
  actionBgColor?: number;
  actionTopRimColor?: number;
  actionBottomRimColor?: number;
  actionTextColor?: number;
  avatarKind: "bot" | "photo" | "initials" | "channel_hash";
  avatarSize: number;
  avatarUri?: string | null;
  avatarCookie?: string | null;
  avatarText?: string | null;
  avatarFgColor?: number;
  avatarBgStart?: number;
  avatarBgEnd?: number;
  avatarCorner?: number;
  avatarBorderColor?: number;
  badgeText?: string | null;
  badgeMention?: boolean;
  presenceColor?: number;
  presenceRingColor?: number;
  presenceInset?: number;
  presenceTopCorner?: boolean;
  trackColor?: number;
  rippleColor?: number;
  isLight?: boolean;
  convoTextScale?: number;
  chromeTextScale?: number;
  longClickable?: boolean;
  a11yLabel?: string;
  onRowPress?: () => void;
  onRowPressIn?: () => void;
  onRowLongPress?: () => void;
  onRowActionPress?: () => void;
}

/**
 * Resolves the native Android single-view chat row lazily so non-Android targets, `bun test`, and builds made before
 * the local module fall back safely without throwing.
 */
function resolve(): ComponentType<NativeChatRowProps> | null {
  if (Platform.OS !== "android") return null;
  try {
    const expo = require("expo") as typeof import("expo");
    if (!expo.requireOptionalNativeModule("AndroidChatRow")) return null;
    return expo.requireNativeView<NativeChatRowProps>("AndroidChatRow");
  } catch {
    return null;
  }
}

export const NativeChatRowView = resolve();

/** True when the Android native row module is linked and ready to render in this runtime. */
export function hasNativeChatRow(): boolean {
  return NativeChatRowView !== null;
}
