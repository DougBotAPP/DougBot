package app.dougbot.androidchatrow

import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

/**
 * Single-view native conversation row for Android (`src/ui/android/NativeChatRow.ts`).
 * Replaces 10-15 React/Yoga child views per recycled row with a single Canvas-drawn Android View
 * featuring native Material ripple feedback and off-thread avatar bitmap decoding.
 */
class AndroidChatRowModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("AndroidChatRow")

    View(AndroidChatRowView::class) {
      Events("onRowPress", "onRowPressIn", "onRowLongPress", "onRowActionPress")

      Prop("title") { view: AndroidChatRowView, value: String? -> view.setTitle(value) }
      Prop("titleColor") { view: AndroidChatRowView, value: Int? -> view.setTitleColor(value) }
      Prop("unread") { view: AndroidChatRowView, value: Boolean? -> view.setUnread(value) }
      Prop("roleText") { view: AndroidChatRowView, value: String? -> view.setRoleText(value) }
      Prop("roleColor") { view: AndroidChatRowView, value: Int? -> view.setRoleColor(value) }
      Prop("roleBgColor") { view: AndroidChatRowView, value: Int? -> view.setRoleBgColor(value) }
      Prop("timeText") { view: AndroidChatRowView, value: String? -> view.setTimeText(value) }
      Prop("timeColor") { view: AndroidChatRowView, value: Int? -> view.setTimeColor(value) }
      Prop("pinned") { view: AndroidChatRowView, value: Boolean? -> view.setPinned(value) }
      Prop("freshDot") { view: AndroidChatRowView, value: Boolean? -> view.setFreshDot(value) }
      Prop("overText") { view: AndroidChatRowView, value: String? -> view.setOverText(value) }
      Prop("overColor") { view: AndroidChatRowView, value: Int? -> view.setOverColor(value) }
      Prop("subIconKind") { view: AndroidChatRowView, value: Int? -> view.setSubIconKind(value) }
      Prop("subIconColor") { view: AndroidChatRowView, value: Int? -> view.setSubIconColor(value) }
      Prop("subLead") { view: AndroidChatRowView, value: String? -> view.setSubLead(value) }
      Prop("subLeadColor") { view: AndroidChatRowView, value: Int? -> view.setSubLeadColor(value) }
      Prop("subLeadMedium") { view: AndroidChatRowView, value: Boolean? -> view.setSubLeadMedium(value) }
      Prop("subText") { view: AndroidChatRowView, value: String? -> view.setSubText(value) }
      Prop("subColor") { view: AndroidChatRowView, value: Int? -> view.setSubColor(value) }
      Prop("pausedTagText") { view: AndroidChatRowView, value: String? -> view.setPausedTagText(value) }
      Prop("pausedColor") { view: AndroidChatRowView, value: Int? -> view.setPausedColor(value) }
      Prop("trailingKind") { view: AndroidChatRowView, value: Int? -> view.setTrailingKind(value) }
      Prop("trailingText") { view: AndroidChatRowView, value: String? -> view.setTrailingText(value) }
      Prop("trailingColor") { view: AndroidChatRowView, value: Int? -> view.setTrailingColor(value) }
      Prop("trailingPercent") { view: AndroidChatRowView, value: Int? -> view.setTrailingPercent(value) }
      Prop("actionBgColor") { view: AndroidChatRowView, value: Int? -> view.setActionBgColor(value) }
      Prop("actionTopRimColor") { view: AndroidChatRowView, value: Int? -> view.setActionTopRimColor(value) }
      Prop("actionBottomRimColor") { view: AndroidChatRowView, value: Int? -> view.setActionBottomRimColor(value) }
      Prop("actionTextColor") { view: AndroidChatRowView, value: Int? -> view.setActionTextColor(value) }
      Prop("avatarKind") { view: AndroidChatRowView, value: String? -> view.setAvatarKind(value) }
      Prop("avatarSize") { view: AndroidChatRowView, value: Double? -> view.setAvatarSize(value) }
      Prop("avatarUri") { view: AndroidChatRowView, value: String? -> view.setAvatarUri(value) }
      Prop("avatarCookie") { view: AndroidChatRowView, value: String? -> view.setAvatarCookie(value) }
      Prop("avatarText") { view: AndroidChatRowView, value: String? -> view.setAvatarText(value) }
      Prop("avatarFgColor") { view: AndroidChatRowView, value: Int? -> view.setAvatarFgColor(value) }
      Prop("avatarBgStart") { view: AndroidChatRowView, value: Int? -> view.setAvatarBgStart(value) }
      Prop("avatarBgEnd") { view: AndroidChatRowView, value: Int? -> view.setAvatarBgEnd(value) }
      Prop("avatarCorner") { view: AndroidChatRowView, value: Double? -> view.setAvatarCorner(value) }
      Prop("avatarBorderColor") { view: AndroidChatRowView, value: Int? -> view.setAvatarBorderColor(value) }
      Prop("badgeText") { view: AndroidChatRowView, value: String? -> view.setBadgeText(value) }
      Prop("badgeMention") { view: AndroidChatRowView, value: Boolean? -> view.setBadgeMention(value) }
      Prop("presenceColor") { view: AndroidChatRowView, value: Int? -> view.setPresenceColor(value) }
      Prop("presenceRingColor") { view: AndroidChatRowView, value: Int? -> view.setPresenceRingColor(value) }
      Prop("presenceInset") { view: AndroidChatRowView, value: Double? -> view.setPresenceInset(value) }
      Prop("presenceTopCorner") { view: AndroidChatRowView, value: Boolean? -> view.setPresenceTopCorner(value) }
      Prop("divider") { view: AndroidChatRowView, value: Boolean? -> view.setDivider(value) }
      Prop("dividerColor") { view: AndroidChatRowView, value: Int? -> view.setDividerColor(value) }
      Prop("rippleColor") { view: AndroidChatRowView, value: Int? -> view.setRippleColor(value) }
      Prop("isLight") { view: AndroidChatRowView, value: Boolean? -> view.setIsLight(value) }
      Prop("convoTextScale") { view: AndroidChatRowView, value: Double? -> view.setConvoTextScale(value) }
      Prop("chromeTextScale") { view: AndroidChatRowView, value: Double? -> view.setChromeTextScale(value) }
      Prop("longClickable") { view: AndroidChatRowView, value: Boolean? -> view.setRowLongClickable(value) }
      Prop("a11yLabel") { view: AndroidChatRowView, value: String? -> view.setA11yLabel(value) }
    }
  }
}
