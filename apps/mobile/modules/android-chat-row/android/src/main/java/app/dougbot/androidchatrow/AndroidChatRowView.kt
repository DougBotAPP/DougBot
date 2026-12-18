package app.dougbot.androidchatrow

import android.content.Context
import android.content.res.ColorStateList
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.LinearGradient
import android.graphics.Matrix
import android.graphics.Paint
import android.graphics.Path
import android.graphics.RectF
import android.graphics.Shader
import android.graphics.Typeface
import android.graphics.drawable.ColorDrawable
import android.graphics.drawable.RippleDrawable
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.text.TextPaint
import android.text.TextUtils
import android.util.Base64
import android.util.LruCache
import android.view.MotionEvent
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.viewevent.EventDispatcher
import expo.modules.kotlin.views.ExpoView
import java.lang.ref.WeakReference
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

/**
 * Hardware-accelerated single-Canvas Android conversation row.
 * Zero object allocations occur inside [onDraw]: paints, paths, rects, typefaces, and bitmap caches
 * are reused across recycled binds.
 */
class AndroidChatRowView(context: Context, appContext: AppContext) : ExpoView(context, appContext) {
  internal val onRowPress by EventDispatcher<Unit>()
  internal val onRowPressIn by EventDispatcher<Unit>()
  internal val onRowLongPress by EventDispatcher<Unit>()
  internal val onRowActionPress by EventDispatcher<Unit>()

  private val density = context.resources.displayMetrics.density

  // Typography
  private val fontRegular = typefaceNamed(context, "Inter_400Regular.ttf", Typeface.DEFAULT)
  private val fontMedium = typefaceNamed(context, "Inter_500Medium.ttf", Typeface.DEFAULT)
  private val fontSemiBold = typefaceNamed(context, "Inter_600SemiBold.ttf", Typeface.DEFAULT_BOLD)
  private val fontBold = typefaceNamed(context, "Inter_700Bold.ttf", Typeface.DEFAULT_BOLD)
  private val fontManropeBold = typefaceNamed(context, "Manrope_700Bold.ttf", Typeface.DEFAULT_BOLD)
  private val fontManropeExtra = typefaceNamed(context, "Manrope_800ExtraBold.ttf", Typeface.DEFAULT_BOLD)
  private val fontMonoMedium = typefaceNamed(context, "JetBrainsMono_500Medium.ttf", Typeface.MONOSPACE)

  // State props
  private var title: String = ""
  private var titleColor: Int = 0xFFF2F3EF.toInt()
  private var unread: Boolean = false
  private var roleText: String? = null
  private var roleColor: Int = 0xFF949592.toInt()
  private var roleBgColor: Int = 0x0FFFFFFF
  private var timeText: String? = null
  private var timeColor: Int = 0xFF898A87.toInt()
  private var pinned: Boolean = false
  private var freshDot: Boolean = false
  private var overText: String? = null
  private var overColor: Int = 0xFF898A87.toInt()
  private var subIconKind: Int = 0 // 0=none, 1=orbit dot, 2=clock
  private var subIconColor: Int = 0xFF898A87.toInt()
  private var subLead: String? = null
  private var subLeadColor: Int = 0xFFDADBD7.toInt()
  private var subLeadMedium: Boolean = false
  private var subText: String? = null
  private var subColor: Int = 0xFF949592.toInt()
  private var pausedTagText: String? = null
  private var pausedColor: Int = 0xFFF5B544.toInt()

  private var trailingKind: Int = 0 // 0=none, 1=action, 2=progress, 3=ok
  private var trailingText: String? = null
  private var trailingColor: Int = 0xFFBFF36A.toInt()
  private var trailingPercent: Int = 0
  private var actionBgColor: Int = 0xFF1C1E1D.toInt()
  private var actionTopRimColor: Int = 0x4DFFFFFF
  private var actionBottomRimColor: Int = 0x10FFFFFF
  private var actionTextColor: Int = 0xFFF2F3EF.toInt()

  private var avatarKind: String = "bot"
  private var avatarSizeDp: Float = 56f
  private var avatarUri: String? = null
  private var avatarCookie: String? = null
  private var avatarText: String? = null
  private var avatarFgColor: Int = 0xFFEFEFEC.toInt()
  private var avatarBgStart: Int = 0xFF3A3A37.toInt()
  private var avatarBgEnd: Int = 0xFF2A2A28.toInt()
  private var avatarCornerDp: Float = 0f
  private var avatarBorderColor: Int = 0

  private var badgeText: String? = null
  private var badgeMention: Boolean = false
  private var presenceColor: Int = 0
  private var presenceRingColor: Int = 0xFF070807.toInt()
  private var presenceInsetDp: Float = 0f
  private var presenceTopCorner: Boolean = false

  private var hasDivider: Boolean = false
  private var dividerColor: Int = 0x12FFFFFF
  private var rippleColor: Int = 0x14FFFFFF
  private var isLight: Boolean = false
  private var convoScale: Float = 1f
  private var chromeScale: Float = 1f

  // Pre-allocated paints & geometries (zero allocations inside onDraw)
  private val titlePaint = TextPaint(Paint.ANTI_ALIAS_FLAG)
  private val rolePaint = TextPaint(Paint.ANTI_ALIAS_FLAG)
  private val timePaint = TextPaint(Paint.ANTI_ALIAS_FLAG)
  private val overPaint = TextPaint(Paint.ANTI_ALIAS_FLAG)
  private val subLeadPaint = TextPaint(Paint.ANTI_ALIAS_FLAG)
  private val subPaint = TextPaint(Paint.ANTI_ALIAS_FLAG)
  private val pausedPaint = TextPaint(Paint.ANTI_ALIAS_FLAG)
  private val badgePaint = TextPaint(Paint.ANTI_ALIAS_FLAG)
  private val avatarTextPaint = TextPaint(Paint.ANTI_ALIAS_FLAG).apply {
    textAlign = Paint.Align.CENTER
  }
  private val actionPaint = TextPaint(Paint.ANTI_ALIAS_FLAG)
  private val monoPaint = TextPaint(Paint.ANTI_ALIAS_FLAG)

  private val fillPaint = Paint(Paint.ANTI_ALIAS_FLAG)
  private val strokePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.STROKE }
  private val avatarTilePaint = Paint(Paint.ANTI_ALIAS_FLAG)
  private val lightBadgePaint = Paint(Paint.ANTI_ALIAS_FLAG)
  private val bitmapPaint = Paint(Paint.ANTI_ALIAS_FLAG or Paint.FILTER_BITMAP_FLAG)

  private val avatarRect = RectF()
  private val roleRect = RectF()
  private val pausedRect = RectF()
  private val badgeRect = RectF()
  private val trackRect = RectF()
  private val fillRect = RectF()
  private val actionRect = RectF()
  private val avatarClipPath = Path()
  private val shaderMatrix = Matrix()
  private val lightBadgeShader = LinearGradient(
    0.1f,
    0f,
    0.9f,
    1f,
    LIGHT_BADGE_COLORS,
    LIGHT_BADGE_POSITIONS,
    Shader.TileMode.CLAMP,
  )
  private var avatarTileShader = LinearGradient(0.3f, 0f, 0.7f, 1f, avatarBgStart, avatarBgEnd, Shader.TileMode.CLAMP)

  private var lastTouchX = -1f
  private var lastTouchY = -1f
  private var currentBitmapKey: String? = null
  private var activeBitmap: Bitmap? = null

  private val rippleDrawable = RippleDrawable(
    ColorStateList.valueOf(rippleColor),
    null,
    ColorDrawable(Color.WHITE),
  )

  init {
    setWillNotDraw(false)
    isClickable = true
    isLongClickable = false
    importantForAccessibility = IMPORTANT_FOR_ACCESSIBILITY_YES
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
      foreground = rippleDrawable
    }
    setOnClickListener {
      if (trailingKind == 1 && !actionRect.isEmpty && lastTouchX >= 0f && actionRect.contains(lastTouchX, lastTouchY)) {
        onRowActionPress(Unit)
      } else {
        onRowPress(Unit)
      }
    }
    setOnLongClickListener {
      if (isLongClickable) {
        onRowLongPress(Unit)
        true
      } else {
        false
      }
    }
    lightBadgePaint.shader = lightBadgeShader
    avatarTilePaint.shader = avatarTileShader
    syncPaints()
  }

  override fun onTouchEvent(event: MotionEvent): Boolean {
    when (event.actionMasked) {
      MotionEvent.ACTION_DOWN -> {
        lastTouchX = event.x
        lastTouchY = event.y
        onRowPressIn(Unit)
      }
      MotionEvent.ACTION_UP -> {
        lastTouchX = event.x
        lastTouchY = event.y
      }
      MotionEvent.ACTION_CANCEL -> {
        lastTouchX = -1f
        lastTouchY = -1f
      }
    }
    return super.onTouchEvent(event)
  }

  // Property setters
  fun setTitle(v: String?) { val s = v ?: ""; if (s != title) { title = s; invalidate() } }
  fun setTitleColor(v: Int?) { val c = v ?: 0xFFF2F3EF.toInt(); if (c != titleColor) { titleColor = c; syncPaints(); invalidate() } }
  fun setUnread(v: Boolean?) { val b = v == true; if (b != unread) { unread = b; syncPaints(); invalidate() } }
  fun setRoleText(v: String?) { val s = v?.takeIf { it.isNotEmpty() }; if (s != roleText) { roleText = s; invalidate() } }
  fun setRoleColor(v: Int?) { val c = v ?: 0xFF949592.toInt(); if (c != roleColor) { roleColor = c; syncPaints(); invalidate() } }
  fun setRoleBgColor(v: Int?) { val c = v ?: 0x0FFFFFFF; if (c != roleBgColor) { roleBgColor = c; invalidate() } }
  fun setTimeText(v: String?) { val s = v?.takeIf { it.isNotEmpty() }; if (s != timeText) { timeText = s; invalidate() } }
  fun setTimeColor(v: Int?) { val c = v ?: 0xFF898A87.toInt(); if (c != timeColor) { timeColor = c; syncPaints(); invalidate() } }
  fun setPinned(v: Boolean?) { val b = v == true; if (b != pinned) { pinned = b; invalidate() } }
  fun setFreshDot(v: Boolean?) { val b = v == true; if (b != freshDot) { freshDot = b; invalidate() } }
  fun setOverText(v: String?) { val s = v?.takeIf { it.isNotEmpty() }; if (s != overText) { overText = s; invalidate() } }
  fun setOverColor(v: Int?) { val c = v ?: 0xFF898A87.toInt(); if (c != overColor) { overColor = c; syncPaints(); invalidate() } }
  fun setSubIconKind(v: Int?) { val k = v ?: 0; if (k != subIconKind) { subIconKind = k; invalidate() } }
  fun setSubIconColor(v: Int?) { val c = v ?: 0xFF898A87.toInt(); if (c != subIconColor) { subIconColor = c; invalidate() } }
  fun setSubLead(v: String?) { val s = v?.takeIf { it.isNotEmpty() }; if (s != subLead) { subLead = s; invalidate() } }
  fun setSubLeadColor(v: Int?) { val c = v ?: 0xFFDADBD7.toInt(); if (c != subLeadColor) { subLeadColor = c; syncPaints(); invalidate() } }
  fun setSubLeadMedium(v: Boolean?) { val b = v == true; if (b != subLeadMedium) { subLeadMedium = b; syncPaints(); invalidate() } }
  fun setSubText(v: String?) { val s = v?.takeIf { it.isNotEmpty() }; if (s != subText) { subText = s; invalidate() } }
  fun setSubColor(v: Int?) { val c = v ?: 0xFF949592.toInt(); if (c != subColor) { subColor = c; syncPaints(); invalidate() } }
  fun setPausedTagText(v: String?) { val s = v?.takeIf { it.isNotEmpty() }; if (s != pausedTagText) { pausedTagText = s; invalidate() } }
  fun setPausedColor(v: Int?) { val c = v ?: 0xFFF5B544.toInt(); if (c != pausedColor) { pausedColor = c; syncPaints(); invalidate() } }
  fun setTrailingKind(v: Int?) {
    val k = v ?: 0
    if (k != trailingKind) {
      trailingKind = k
      if (k != 1) actionRect.setEmpty()
      invalidate()
    }
  }
  fun setTrailingText(v: String?) { val s = v?.takeIf { it.isNotEmpty() }; if (s != trailingText) { trailingText = s; invalidate() } }
  fun setTrailingColor(v: Int?) { val c = v ?: 0xFFBFF36A.toInt(); if (c != trailingColor) { trailingColor = c; invalidate() } }
  fun setTrailingPercent(v: Int?) { val p = (v ?: 0).coerceIn(0, 100); if (p != trailingPercent) { trailingPercent = p; invalidate() } }
  fun setActionBgColor(v: Int?) { val c = v ?: 0xFF1C1E1D.toInt(); if (c != actionBgColor) { actionBgColor = c; invalidate() } }
  fun setActionTopRimColor(v: Int?) { val c = v ?: 0x4DFFFFFF; if (c != actionTopRimColor) { actionTopRimColor = c; invalidate() } }
  fun setActionBottomRimColor(v: Int?) { val c = v ?: 0x10FFFFFF; if (c != actionBottomRimColor) { actionBottomRimColor = c; invalidate() } }
  fun setActionTextColor(v: Int?) { val c = v ?: 0xFFF2F3EF.toInt(); if (c != actionTextColor) { actionTextColor = c; syncPaints(); invalidate() } }

  fun setAvatarKind(v: String?) { val k = v ?: "bot"; if (k != avatarKind) { avatarKind = k; invalidate() } }
  fun setAvatarSize(v: Double?) { val s = (v ?: 56.0).toFloat().coerceAtLeast(16f); if (s != avatarSizeDp) { avatarSizeDp = s; syncPaints(); invalidate() } }
  fun setAvatarUri(v: String?) {
    val u = v?.takeIf { it.isNotEmpty() }
    if (u != avatarUri) {
      avatarUri = u
      refreshAvatarBitmap()
      invalidate()
    }
  }
  fun setAvatarCookie(v: String?) {
    val c = v?.takeIf { it.isNotEmpty() }
    if (c != avatarCookie) {
      avatarCookie = c
      refreshAvatarBitmap()
    }
  }
  fun setAvatarText(v: String?) { val s = v?.takeIf { it.isNotEmpty() }; if (s != avatarText) { avatarText = s; invalidate() } }
  fun setAvatarFgColor(v: Int?) { val c = v ?: 0xFFEFEFEC.toInt(); if (c != avatarFgColor) { avatarFgColor = c; syncPaints(); invalidate() } }
  fun setAvatarBgStart(v: Int?) { val c = v ?: 0xFF3A3A37.toInt(); if (c != avatarBgStart) { avatarBgStart = c; rebuildAvatarGradient(); invalidate() } }
  fun setAvatarBgEnd(v: Int?) { val c = v ?: 0xFF2A2A28.toInt(); if (c != avatarBgEnd) { avatarBgEnd = c; rebuildAvatarGradient(); invalidate() } }
  fun setAvatarCorner(v: Double?) { val r = (v ?: 0.0).toFloat().coerceAtLeast(0f); if (r != avatarCornerDp) { avatarCornerDp = r; invalidate() } }
  fun setAvatarBorderColor(v: Int?) { val c = v ?: 0; if (c != avatarBorderColor) { avatarBorderColor = c; invalidate() } }

  fun setBadgeText(v: String?) { val s = v?.takeIf { it.isNotEmpty() }; if (s != badgeText) { badgeText = s; invalidate() } }
  fun setBadgeMention(v: Boolean?) { val b = v == true; if (b != badgeMention) { badgeMention = b; syncPaints(); invalidate() } }
  fun setPresenceColor(v: Int?) { val c = v ?: 0; if (c != presenceColor) { presenceColor = c; invalidate() } }
  fun setPresenceRingColor(v: Int?) { val c = v ?: 0xFF070807.toInt(); if (c != presenceRingColor) { presenceRingColor = c; invalidate() } }
  fun setPresenceInset(v: Double?) { val i = (v ?: 0.0).toFloat().coerceAtLeast(0f); if (i != presenceInsetDp) { presenceInsetDp = i; invalidate() } }
  fun setPresenceTopCorner(v: Boolean?) { val b = v == true; if (b != presenceTopCorner) { presenceTopCorner = b; invalidate() } }

  fun setDivider(v: Boolean?) { val b = v == true; if (b != hasDivider) { hasDivider = b; invalidate() } }
  fun setDividerColor(v: Int?) { val c = v ?: 0x12FFFFFF; if (c != dividerColor) { dividerColor = c; invalidate() } }
  fun setRippleColor(v: Int?) {
    val c = v ?: 0x14FFFFFF
    if (c != rippleColor) {
      rippleColor = c
      rippleDrawable.setColor(ColorStateList.valueOf(c))
    }
  }
  fun setIsLight(v: Boolean?) { val b = v == true; if (b != isLight) { isLight = b; syncPaints(); invalidate() } }
  fun setConvoTextScale(v: Double?) { val s = (v ?: 1.0).toFloat().coerceIn(0.6f, 2f); if (s != convoScale) { convoScale = s; syncPaints(); invalidate() } }
  fun setChromeTextScale(v: Double?) { val s = (v ?: 1.0).toFloat().coerceIn(0.6f, 2f); if (s != chromeScale) { chromeScale = s; syncPaints(); invalidate() } }
  fun setRowLongClickable(v: Boolean?) { isLongClickable = v == true }
  fun setA11yLabel(v: String?) { contentDescription = v }

  private fun dp(v: Float): Float = v * density

  private fun syncPaints() {
    titlePaint.typeface = if (unread) fontManropeBold else fontMedium
    titlePaint.textSize = dp(18f * convoScale)
    titlePaint.color = titleColor

    rolePaint.typeface = fontMedium
    rolePaint.textSize = dp(11.5f * chromeScale)
    rolePaint.color = roleColor

    timePaint.typeface = if (unread) fontSemiBold else fontRegular
    timePaint.textSize = dp(12.5f * chromeScale)
    timePaint.color = timeColor
    timePaint.fontFeatureSettings = "tnum"

    overPaint.typeface = fontRegular
    overPaint.textSize = dp(12.5f * chromeScale)
    overPaint.color = overColor

    subLeadPaint.typeface = if (subLeadMedium) fontMedium else fontRegular
    subLeadPaint.textSize = dp(15f * convoScale)
    subLeadPaint.color = subLeadColor

    subPaint.typeface = fontRegular
    subPaint.textSize = dp(15f * convoScale)
    subPaint.color = subColor

    pausedPaint.typeface = fontMedium
    pausedPaint.textSize = dp(13f * convoScale)
    pausedPaint.color = pausedColor

    badgePaint.typeface = fontBold
    badgePaint.textSize = dp(11f * chromeScale)
    badgePaint.color = when {
      badgeMention -> 0xFFFFFFFF.toInt()
      isLight -> 0xFF1F4A00.toInt()
      else -> 0xFF0A0A0A.toInt()
    }
    badgePaint.fontFeatureSettings = "tnum"

    avatarTextPaint.typeface = fontManropeExtra
    avatarTextPaint.textSize = dp(avatarSizeDp * 0.42f)
    avatarTextPaint.color = avatarFgColor

    actionPaint.typeface = fontSemiBold
    actionPaint.textSize = dp(13f * chromeScale)
    actionPaint.color = actionTextColor

    monoPaint.typeface = fontMonoMedium
    monoPaint.textSize = dp(12f * chromeScale)
    monoPaint.fontFeatureSettings = "tnum"
  }

  private fun refreshAvatarBitmap() {
    val uri = avatarUri
    if (uri.isNullOrEmpty()) {
      currentBitmapKey = null
      activeBitmap = null
      return
    }
    val key = cacheKeyFor(uri, avatarCookie)
    currentBitmapKey = key
    val cached = bitmapCache.get(key)
    if (cached != null && !cached.isRecycled) {
      activeBitmap = cached
      return
    }
    activeBitmap = null
    requestBitmapAsync(key, uri, avatarCookie, this)
  }

  internal fun onBitmapDecoded(key: String, bmp: Bitmap) {
    if (key == currentBitmapKey && !bmp.isRecycled) {
      activeBitmap = bmp
      invalidate()
    }
  }

  private fun rebuildAvatarGradient() {
    avatarTileShader = LinearGradient(0.3f, 0f, 0.7f, 1f, avatarBgStart, avatarBgEnd, Shader.TileMode.CLAMP)
    avatarTilePaint.shader = avatarTileShader
  }

  override fun onSizeChanged(w: Int, h: Int, oldw: Int, oldh: Int) {
    super.onSizeChanged(w, h, oldw, oldh)
  }

  override fun onDraw(canvas: Canvas) {
    super.onDraw(canvas)
    val w = width.toFloat()
    val h = height.toFloat()
    if (w <= 0f || h <= 0f) return

    val sidePx = dp(16f)
    val slotPx = dp(56f)
    val gapPx = dp(12f)
    val contentLeft = sidePx + slotPx + gapPx // 84dp exact match to ListRow
    val contentRight = w - sidePx
    if (contentRight <= contentLeft) return

    // 1. Hairline top divider aligned with content column (left: 84dp)
    if (hasDivider) {
      fillPaint.color = dividerColor
      val lineH = max(1f, dp(0.5f))
      canvas.drawRect(contentLeft, 0f, w, lineH, fillPaint)
    }

    // 2. Avatar (56dp slot centered vertically)
    val slotLeft = sidePx
    val slotTop = (h - slotPx) * 0.5f
    val avPx = dp(avatarSizeDp)
    val avLeft = slotLeft + (slotPx - avPx) * 0.5f
    val avTop = (h - avPx) * 0.5f
    avatarRect.set(avLeft, avTop, avLeft + avPx, avTop + avPx)

    val cornerPx = dp(avatarCornerDp)
    val bmp = activeBitmap
    if (bmp != null && !bmp.isRecycled) {
      if (cornerPx > 0f) {
        avatarClipPath.rewind()
        avatarClipPath.addRoundRect(avatarRect, cornerPx, cornerPx, Path.Direction.CW)
        val save = canvas.save()
        canvas.clipPath(avatarClipPath)
        canvas.drawBitmap(bmp, null, avatarRect, bitmapPaint)
        canvas.restoreToCount(save)
      } else {
        canvas.drawBitmap(bmp, null, avatarRect, bitmapPaint)
      }
      if (avatarBorderColor != 0 && cornerPx > 0f) {
        strokePaint.color = avatarBorderColor
        strokePaint.strokeWidth = max(1f, dp(0.5f))
        canvas.drawRoundRect(avatarRect, cornerPx, cornerPx, strokePaint)
      }
    } else if (avatarKind == "initials" || avatarKind == "channel_hash" || avatarKind == "photo") {
      shaderMatrix.setScale(avPx, avPx)
      shaderMatrix.postTranslate(avatarRect.left, avatarRect.top)
      avatarTileShader.setLocalMatrix(shaderMatrix)
      canvas.drawRoundRect(avatarRect, cornerPx, cornerPx, avatarTilePaint)
      val text = avatarText
      if (!text.isNullOrEmpty()) {
        val textCenterY = avatarRect.centerY() - (avatarTextPaint.descent() + avatarTextPaint.ascent()) * 0.5f
        canvas.drawText(text, avatarRect.centerX(), textCenterY, avatarTextPaint)
      }
    }

    // 3. Avatar badge pill OR presence dot
    val badge = badgeText
    if (!badge.isNullOrEmpty()) {
      val pillH = dp(19f)
      val padX = dp(6f)
      val minW = dp(19f)
      val textW = badgePaint.measureText(badge)
      val pillW = max(minW, textW + padX * 2f)
      val pillR = dp(10f)
      val pillRight = slotLeft + slotPx + dp(2f)
      val pillTop = slotTop - dp(2f)
      badgeRect.set(pillRight - pillW, pillTop, pillRight, pillTop + pillH)
      if (!badgeMention && isLight) {
        shaderMatrix.setScale(pillW, pillH)
        shaderMatrix.postTranslate(badgeRect.left, badgeRect.top)
        lightBadgeShader.setLocalMatrix(shaderMatrix)
        canvas.drawRoundRect(badgeRect, pillR, pillR, lightBadgePaint)
        strokePaint.color = 0xB3FFFFFF.toInt()
        strokePaint.strokeWidth = dp(1f)
        canvas.drawRoundRect(badgeRect, pillR, pillR, strokePaint)
      } else {
        fillPaint.color = if (badgeMention) 0xFFD92D20.toInt() else 0xFF9CFA05.toInt()
        canvas.drawRoundRect(badgeRect, pillR, pillR, fillPaint)
      }
      val badgeY = badgeRect.centerY() - (badgePaint.descent() + badgePaint.ascent()) * 0.5f
      canvas.drawText(badge, badgeRect.left + (pillW - textW) * 0.5f, badgeY, badgePaint)
    } else if (presenceColor != 0) {
      val cell = if (avatarSizeDp <= 32f) 0.8f else if (avatarSizeDp <= 56f) 0.95f else 1.3f
      val ringDp = max(1.5f, ((cell * 1.75f * 4f).roundToInt()) / 4f)
      val sideDp = cell * 9f + 2f * ringDp
      val radius = dp(sideDp * 0.5f)
      val dotRadius = dp(cell * 4.5f)
      val cx = avLeft + avPx - dp(presenceInsetDp)
      val cy = if (presenceTopCorner) avTop else avTop + avPx
      fillPaint.color = presenceRingColor
      canvas.drawCircle(cx, cy, radius, fillPaint)
      fillPaint.color = presenceColor
      canvas.drawCircle(cx, cy, dotRadius, fillPaint)
    }

    // 4. Text column vertical layout
    val hasOver = !overText.isNullOrEmpty()
    val hasSub = !pausedTagText.isNullOrEmpty() || !subLead.isNullOrEmpty() || !subText.isNullOrEmpty()
    val overH = if (hasOver) dp(17f * chromeScale) else 0f
    val titleH = dp(23f * convoScale)
    val subH = if (hasSub || trailingKind != 0) dp(20f * convoScale) else 0f
    val overGap = if (hasOver) dp(1f) else 0f
    val subGap = if (hasSub || trailingKind != 0) dp(2f) else 0f
    val blockH = overH + overGap + titleH + subGap + subH
    var curY = (h - blockH) * 0.5f

    if (hasOver) {
      val overBaseline = curY + overH * 0.5f - (overPaint.descent() + overPaint.ascent()) * 0.5f
      val clippedOver = TextUtils.ellipsize(overText, overPaint, contentRight - contentLeft, TextUtils.TruncateAt.END)
      canvas.drawText(clippedOver, 0, clippedOver.length, contentLeft, overBaseline, overPaint)
      curY += overH + overGap
    }

    // Title row: [title + optional role pill] ... [optional fresh dot + pin + time]
    var rightCursor = contentRight
    val time = timeText
    if (!time.isNullOrEmpty()) {
      val tw = timePaint.measureText(time)
      val timeX = rightCursor - tw
      val timeBase = curY + titleH * 0.5f - (timePaint.descent() + timePaint.ascent()) * 0.5f
      canvas.drawText(time, timeX, timeBase, timePaint)
      rightCursor = timeX - dp(6f)
    }
    if (pinned) {
      val pinSize = dp(10f)
      val px = rightCursor - pinSize * 0.5f
      val py = curY + titleH * 0.5f
      drawPinIcon(canvas, px, py, pinSize, overColor)
      rightCursor -= pinSize + dp(5f)
    }
    if (freshDot) {
      val dotR = dp(3.5f)
      fillPaint.color = if (isLight) 0xFF336B00.toInt() else 0xFF9CFA05.toInt()
      canvas.drawCircle(rightCursor - dotR, curY + titleH * 0.5f, dotR, fillPaint)
      rightCursor -= dotR * 2f + dp(6f)
    }

    val titleAvail = max(0f, rightCursor - contentLeft - dp(6f))
    val role = roleText
    var roleReserve = 0f
    var clippedRole: CharSequence? = null
    if (!role.isNullOrEmpty() && titleAvail > dp(80f)) {
      val maxRoleW = min(titleAvail * 0.42f, dp(124f))
      val rawRoleW = rolePaint.measureText(role) + dp(10f)
      val rw = min(maxRoleW, rawRoleW)
      roleReserve = rw + dp(6f)
      clippedRole = TextUtils.ellipsize(role, rolePaint, max(0f, rw - dp(10f)), TextUtils.TruncateAt.END)
    }

    val nameMaxW = max(0f, titleAvail - roleReserve)
    val clippedTitle = TextUtils.ellipsize(title, titlePaint, nameMaxW, TextUtils.TruncateAt.END)
    val titleBaseline = curY + titleH * 0.5f - (titlePaint.descent() + titlePaint.ascent()) * 0.5f
    canvas.drawText(clippedTitle, 0, clippedTitle.length, contentLeft, titleBaseline, titlePaint)

    if (!clippedRole.isNullOrEmpty()) {
      val titleDrawnW = titlePaint.measureText(clippedTitle, 0, clippedTitle.length)
      val roleTextW = rolePaint.measureText(clippedRole, 0, clippedRole.length)
      val roleBoxW = roleTextW + dp(10f)
      val roleBoxH = dp(18f * chromeScale)
      val roleLeft = contentLeft + titleDrawnW + dp(6f)
      val roleTop = curY + (titleH - roleBoxH) * 0.5f
      if (roleLeft + roleBoxW <= rightCursor) {
        roleRect.set(roleLeft, roleTop, roleLeft + roleBoxW, roleTop + roleBoxH)
        fillPaint.color = roleBgColor
        canvas.drawRoundRect(roleRect, dp(5f), dp(5f), fillPaint)
        val roleBase = roleRect.centerY() - (rolePaint.descent() + rolePaint.ascent()) * 0.5f
        canvas.drawText(clippedRole, 0, clippedRole.length, roleLeft + dp(5f), roleBase, rolePaint)
      }
    }

    // 5. Subtitle + trailing row
    curY += titleH + subGap
    if (hasSub || trailingKind != 0) {
      var subRight = contentRight
      actionRect.setEmpty()

      when (trailingKind) {
        1 -> { // Action pill
          val label = trailingText
          if (!label.isNullOrEmpty()) {
            val pillH = dp(30f)
            val padX = dp(12f)
            val lw = actionPaint.measureText(label)
            val pillW = lw + padX * 2f
            val pillLeft = max(contentLeft, contentRight - pillW)
            val pillTop = curY + (subH - pillH) * 0.5f
            actionRect.set(pillLeft, pillTop, pillLeft + pillW, pillTop + pillH)
            val r = dp(9f)
            fillPaint.color = actionBgColor
            canvas.drawRoundRect(actionRect, r, r, fillPaint)
            strokePaint.color = actionTopRimColor
            strokePaint.strokeWidth = dp(1f)
            canvas.drawRoundRect(actionRect, r, r, strokePaint)
            val aBase = actionRect.centerY() - (actionPaint.descent() + actionPaint.ascent()) * 0.5f
            canvas.drawText(label, pillLeft + padX, aBase, actionPaint)
            subRight = pillLeft - dp(8f)
          }
        }
        2 -> { // Progress meter
          val label = trailingText ?: "${trailingPercent}%"
          monoPaint.color = subColor
          val lw = monoPaint.measureText(label)
          val trackW = dp(56f)
          val trackH = dp(3f)
          val totalW = trackW + dp(8f) + lw
          val left = max(contentLeft, contentRight - totalW)
          val cy = curY + subH * 0.5f
          trackRect.set(left, cy - trackH * 0.5f, left + trackW, cy + trackH * 0.5f)
          fillPaint.color = dividerColor
          canvas.drawRoundRect(trackRect, dp(2f), dp(2f), fillPaint)
          val fw = trackW * (trailingPercent / 100f)
          if (fw > 0f) {
            fillRect.set(left, cy - trackH * 0.5f, left + fw, cy + trackH * 0.5f)
            fillPaint.color = trailingColor
            canvas.drawRoundRect(fillRect, dp(2f), dp(2f), fillPaint)
          }
          val mBase = cy - (monoPaint.descent() + monoPaint.ascent()) * 0.5f
          canvas.drawText(label, left + trackW + dp(8f), mBase, monoPaint)
          subRight = left - dp(8f)
        }
        3 -> { // OK mark
          val label = trailingText ?: "OK"
          monoPaint.color = trailingColor
          val lw = monoPaint.measureText(label)
          val left = max(contentLeft, contentRight - lw)
          val cy = curY + subH * 0.5f
          val mBase = cy - (monoPaint.descent() + monoPaint.ascent()) * 0.5f
          canvas.drawText(label, left, mBase, monoPaint)
          subRight = left - dp(8f)
        }
      }

      val subAvail = max(0f, subRight - contentLeft)
      val paused = pausedTagText
      if (!paused.isNullOrEmpty() && subAvail > dp(24f)) {
        val padX = dp(7f)
        val tagH = dp(21f * convoScale)
        val clipped = TextUtils.ellipsize(paused, pausedPaint, max(0f, subAvail - padX * 2f), TextUtils.TruncateAt.END)
        val tw = pausedPaint.measureText(clipped, 0, clipped.length)
        val tagTop = curY + (subH - tagH) * 0.5f
        pausedRect.set(contentLeft, tagTop, contentLeft + tw + padX * 2f, tagTop + tagH)
        fillPaint.color = (pausedColor and 0x00FFFFFF) or (0x14 shl 24)
        canvas.drawRoundRect(pausedRect, dp(7f), dp(7f), fillPaint)
        strokePaint.color = (pausedColor and 0x00FFFFFF) or (0x66 shl 24)
        strokePaint.strokeWidth = max(1f, dp(1f))
        canvas.drawRoundRect(pausedRect, dp(7f), dp(7f), strokePaint)
        val pBase = pausedRect.centerY() - (pausedPaint.descent() + pausedPaint.ascent()) * 0.5f
        canvas.drawText(clipped, 0, clipped.length, contentLeft + padX, pBase, pausedPaint)
      } else if (subAvail > dp(8f)) {
        var subCursor = contentLeft
        val subCy = curY + subH * 0.5f
        if (subIconKind == 1) {
          val r = dp(4f)
          fillPaint.color = subIconColor
          canvas.drawCircle(subCursor + r, subCy, r, fillPaint)
          subCursor += r * 2f + dp(7f)
        } else if (subIconKind == 2) {
          val r = dp(5.5f)
          strokePaint.color = subIconColor
          strokePaint.strokeWidth = dp(1.3f)
          val cx = subCursor + r
          canvas.drawCircle(cx, subCy, r, strokePaint)
          canvas.drawLine(cx, subCy - r * 0.55f, cx, subCy, strokePaint)
          canvas.drawLine(cx, subCy, cx + r * 0.45f, subCy + r * 0.25f, strokePaint)
          subCursor += r * 2f + dp(7f)
        }

        val lead = subLead
        val subBase = subCy - (subPaint.descent() + subPaint.ascent()) * 0.5f
        if (!lead.isNullOrEmpty() && subCursor < subRight) {
          val remLead = max(0f, subRight - subCursor)
          val clippedLead = TextUtils.ellipsize(lead, subLeadPaint, remLead, TextUtils.TruncateAt.END)
          canvas.drawText(clippedLead, 0, clippedLead.length, subCursor, subBase, subLeadPaint)
          subCursor += subLeadPaint.measureText(clippedLead, 0, clippedLead.length)
        }
        val body = subText
        if (!body.isNullOrEmpty() && subCursor < subRight) {
          val remBody = max(0f, subRight - subCursor)
          val clippedBody = TextUtils.ellipsize(body, subPaint, remBody, TextUtils.TruncateAt.END)
          canvas.drawText(clippedBody, 0, clippedBody.length, subCursor, subBase, subPaint)
        }
      }
    }
  }

  private fun drawPinIcon(canvas: Canvas, cx: Float, cy: Float, size: Float, color: Int) {
    strokePaint.color = color
    strokePaint.strokeWidth = max(1.1f, dp(1.2f))
    val half = size * 0.35f
    canvas.drawLine(cx - half, cy + half, cx + half, cy - half, strokePaint)
    fillPaint.color = color
    canvas.drawCircle(cx + half * 0.45f, cy - half * 0.45f, dp(2.2f), fillPaint)
  }

  private companion object {
    private val LIGHT_BADGE_COLORS = intArrayOf(0xE0D6FF78.toInt(), 0xB89CFA05.toInt(), 0xCCBEFF50.toInt())
    private val LIGHT_BADGE_POSITIONS = floatArrayOf(0f, 0.55f, 1f)
    private val mainHandler = Handler(Looper.getMainLooper())
    private val decodePool = Executors.newFixedThreadPool(3)
    private val typefaceCache = ConcurrentHashMap<String, Typeface>()
    private val inflight = ConcurrentHashMap<String, MutableList<WeakReference<AndroidChatRowView>>>()

    private val bitmapCache = object : LruCache<String, Bitmap>(192) {}

    fun typefaceNamed(context: Context, fileName: String, fallback: Typeface): Typeface {
      typefaceCache[fileName]?.let { return it }
      val resolved = try {
        Typeface.createFromAsset(context.assets, "fonts/$fileName")
      } catch (_: Throwable) {
        fallback
      }
      typefaceCache.putIfAbsent(fileName, resolved)
      return resolved
    }

    fun cacheKeyFor(uri: String, cookie: String?): String =
      if (cookie.isNullOrEmpty()) uri else "$uri|$cookie"

    fun requestBitmapAsync(key: String, uri: String, cookie: String?, view: AndroidChatRowView) {
      val list = inflight.getOrPut(key) { mutableListOf() }
      var shouldSubmit = false
      synchronized(list) {
        list.add(WeakReference(view))
        shouldSubmit = list.size == 1
      }
      if (!shouldSubmit) return

      decodePool.execute {
        val bmp = decodeUri(uri, cookie)
        if (bmp != null && !bmp.isRecycled) {
          bitmapCache.put(key, bmp)
        }
        val waiters = inflight.remove(key)
        if (bmp != null && !bmp.isRecycled && waiters != null) {
          mainHandler.post {
            synchronized(waiters) {
              for (ref in waiters) {
                ref.get()?.onBitmapDecoded(key, bmp)
              }
            }
          }
        }
      }
    }

    private fun decodeUri(uri: String, cookie: String?): Bitmap? {
      return try {
        when {
          uri.startsWith("/") -> BitmapFactory.decodeFile(uri)
          uri.startsWith("file://") -> BitmapFactory.decodeFile(uri.removePrefix("file://"))
          uri.startsWith("data:image/") -> {
            val comma = uri.indexOf(',')
            if (comma < 0) null
            else {
              val bytes = Base64.decode(uri.substring(comma + 1), Base64.DEFAULT)
              BitmapFactory.decodeByteArray(bytes, 0, bytes.size)
            }
          }
          uri.startsWith("http://") || uri.startsWith("https://") -> {
            val conn = (URL(uri).openConnection() as? HttpURLConnection) ?: return null
            conn.connectTimeout = 5000
            conn.readTimeout = 8000
            // Both names (docs/adr/doug-0209-dougbot-wire-names.md): a server not yet updated reads only the second.
            conn.setRequestProperty("X-DougBot-Client", "mobile")
            conn.setRequestProperty("X-Agentes-Client", "mobile")
            if (!cookie.isNullOrEmpty()) conn.setRequestProperty("Cookie", cookie)
            try {
              if (conn.responseCode !in 200..299) null
              else conn.inputStream.use { stream -> BitmapFactory.decodeStream(stream) }
            } finally {
              conn.disconnect()
            }
          }
          else -> null
        }
      } catch (_: Throwable) {
        null
      }
    }
  }
}
