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
import java.io.ByteArrayOutputStream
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
  private val fontMono = typefaceNamed(context, "JetBrainsMono_400Regular.ttf", Typeface.MONOSPACE)
  private val fontMonoMedium = typefaceNamed(context, "JetBrainsMono_500Medium.ttf", Typeface.MONOSPACE)

  // State props
  /** How the row is laid, `ListRow`'s `convo`: "group" (two lines), "direct" (one) or "stacked" (a direct one on two). */
  private var shape: String = "group"
  private var title: String = ""
  private var titleColor: Int = 0xFFF2F3EF.toInt()
  private var unread: Boolean = false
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
  private var avatarSizeDp: Float = 42f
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

  private var trackColor: Int = 0x12FFFFFF
  private var rippleColor: Int = 0x14FFFFFF
  private var isLight: Boolean = false
  private var convoScale: Float = 1f
  private var chromeScale: Float = 1f

  // Pre-allocated paints & geometries (zero allocations inside onDraw)
  private val titlePaint = TextPaint(Paint.ANTI_ALIAS_FLAG)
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

  // Dirty flags flushed once per prop batch in flushPropUpdates() via Expo OnViewDidUpdateProps
  private var dirtyPaints = false
  private var dirtyAvatar = false
  private var dirtyAvatarGradient = false
  private var dirtyTextLayout = false
  private var dirtyDraw = false

  // Cached ellipsized CharSequences + measured widths (0 TextUtils.ellipsize allocations in steady-state onDraw)
  private var cachedTitleText: String? = null
  private var cachedTitleRoom: Float = -1f
  private var cachedTitleShown: CharSequence = ""
  private var cachedTitleShownW: Float = 0f

  private var cachedOverText: String? = null
  private var cachedOverRoom: Float = -1f
  private var cachedOverShown: CharSequence = ""

  private var cachedPausedText: String? = null
  private var cachedPausedRoom: Float = -1f
  private var cachedPausedShown: CharSequence = ""
  private var cachedPausedShownW: Float = 0f

  private var cachedSubLeadText: String? = null
  private var cachedSubLeadRoom: Float = -1f
  private var cachedSubLeadShown: CharSequence = ""
  private var cachedSubLeadShownW: Float = 0f

  private var cachedSubBodyText: String? = null
  private var cachedSubBodyRoom: Float = -1f
  private var cachedSubBodyShown: CharSequence = ""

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

  // Property setters (mark dirty flags; flushed once per commit in flushPropUpdates() via OnViewDidUpdateProps)
  fun setShape(v: String?) { val k = v ?: "group"; if (k != shape) { shape = k; dirtyPaints = true; dirtyTextLayout = true; dirtyDraw = true } }
  fun setTitle(v: String?) { val s = v ?: ""; if (s != title) { title = s; dirtyTextLayout = true; dirtyDraw = true } }
  fun setTitleColor(v: Int?) { val c = v ?: 0xFFF2F3EF.toInt(); if (c != titleColor) { titleColor = c; dirtyPaints = true; dirtyDraw = true } }
  fun setUnread(v: Boolean?) { val b = v == true; if (b != unread) { unread = b; dirtyPaints = true; dirtyTextLayout = true; dirtyDraw = true } }
  fun setTimeText(v: String?) { val s = v?.takeIf { it.isNotEmpty() }; if (s != timeText) { timeText = s; dirtyTextLayout = true; dirtyDraw = true } }
  fun setTimeColor(v: Int?) { val c = v ?: 0xFF898A87.toInt(); if (c != timeColor) { timeColor = c; dirtyPaints = true; dirtyDraw = true } }
  fun setPinned(v: Boolean?) { val b = v == true; if (b != pinned) { pinned = b; dirtyTextLayout = true; dirtyDraw = true } }
  fun setFreshDot(v: Boolean?) { val b = v == true; if (b != freshDot) { freshDot = b; dirtyTextLayout = true; dirtyDraw = true } }
  fun setOverText(v: String?) { val s = v?.takeIf { it.isNotEmpty() }; if (s != overText) { overText = s; dirtyTextLayout = true; dirtyDraw = true } }
  fun setOverColor(v: Int?) { val c = v ?: 0xFF898A87.toInt(); if (c != overColor) { overColor = c; dirtyPaints = true; dirtyDraw = true } }
  fun setSubIconKind(v: Int?) { val k = v ?: 0; if (k != subIconKind) { subIconKind = k; dirtyTextLayout = true; dirtyDraw = true } }
  fun setSubIconColor(v: Int?) { val c = v ?: 0xFF898A87.toInt(); if (c != subIconColor) { subIconColor = c; dirtyDraw = true } }
  fun setSubLead(v: String?) { val s = v?.takeIf { it.isNotEmpty() }; if (s != subLead) { subLead = s; dirtyTextLayout = true; dirtyDraw = true } }
  fun setSubLeadColor(v: Int?) { val c = v ?: 0xFFDADBD7.toInt(); if (c != subLeadColor) { subLeadColor = c; dirtyPaints = true; dirtyDraw = true } }
  fun setSubLeadMedium(v: Boolean?) { val b = v == true; if (b != subLeadMedium) { subLeadMedium = b; dirtyPaints = true; dirtyTextLayout = true; dirtyDraw = true } }
  fun setSubText(v: String?) { val s = v?.takeIf { it.isNotEmpty() }; if (s != subText) { subText = s; dirtyTextLayout = true; dirtyDraw = true } }
  fun setSubColor(v: Int?) { val c = v ?: 0xFF949592.toInt(); if (c != subColor) { subColor = c; dirtyPaints = true; dirtyDraw = true } }
  fun setPausedTagText(v: String?) { val s = v?.takeIf { it.isNotEmpty() }; if (s != pausedTagText) { pausedTagText = s; dirtyTextLayout = true; dirtyDraw = true } }
  fun setPausedColor(v: Int?) { val c = v ?: 0xFFF5B544.toInt(); if (c != pausedColor) { pausedColor = c; dirtyPaints = true; dirtyDraw = true } }
  fun setTrailingKind(v: Int?) {
    val k = v ?: 0
    if (k != trailingKind) {
      trailingKind = k
      if (k != 1) actionRect.setEmpty()
      dirtyTextLayout = true
      dirtyDraw = true
    }
  }
  fun setTrailingText(v: String?) { val s = v?.takeIf { it.isNotEmpty() }; if (s != trailingText) { trailingText = s; dirtyTextLayout = true; dirtyDraw = true } }
  fun setTrailingColor(v: Int?) { val c = v ?: 0xFFBFF36A.toInt(); if (c != trailingColor) { trailingColor = c; dirtyDraw = true } }
  fun setTrailingPercent(v: Int?) { val p = (v ?: 0).coerceIn(0, 100); if (p != trailingPercent) { trailingPercent = p; dirtyDraw = true } }
  fun setActionBgColor(v: Int?) { val c = v ?: 0xFF1C1E1D.toInt(); if (c != actionBgColor) { actionBgColor = c; dirtyDraw = true } }
  fun setActionTopRimColor(v: Int?) { val c = v ?: 0x4DFFFFFF; if (c != actionTopRimColor) { actionTopRimColor = c; dirtyDraw = true } }
  fun setActionBottomRimColor(v: Int?) { val c = v ?: 0x10FFFFFF; if (c != actionBottomRimColor) { actionBottomRimColor = c; dirtyDraw = true } }
  fun setActionTextColor(v: Int?) { val c = v ?: 0xFFF2F3EF.toInt(); if (c != actionTextColor) { actionTextColor = c; dirtyPaints = true; dirtyDraw = true } }

  fun setAvatarKind(v: String?) { val k = v ?: "bot"; if (k != avatarKind) { avatarKind = k; dirtyDraw = true } }
  fun setAvatarSize(v: Double?) { val s = (v ?: 42.0).toFloat().coerceAtLeast(16f); if (s != avatarSizeDp) { avatarSizeDp = s; dirtyPaints = true; dirtyDraw = true } }
  fun setAvatarUri(v: String?) {
    val u = v?.takeIf { it.isNotEmpty() }
    if (u != avatarUri) {
      avatarUri = u
      dirtyAvatar = true
      dirtyDraw = true
    }
  }
  fun setAvatarCookie(v: String?) {
    val c = v?.takeIf { it.isNotEmpty() }
    if (c != avatarCookie) {
      avatarCookie = c
      dirtyAvatar = true
      if (!avatarUri.isNullOrEmpty()) dirtyDraw = true
    }
  }
  fun setAvatarText(v: String?) { val s = v?.takeIf { it.isNotEmpty() }; if (s != avatarText) { avatarText = s; dirtyDraw = true } }
  fun setAvatarFgColor(v: Int?) { val c = v ?: 0xFFEFEFEC.toInt(); if (c != avatarFgColor) { avatarFgColor = c; dirtyPaints = true; dirtyDraw = true } }
  fun setAvatarBgStart(v: Int?) { val c = v ?: 0xFF3A3A37.toInt(); if (c != avatarBgStart) { avatarBgStart = c; dirtyAvatarGradient = true; dirtyDraw = true } }
  fun setAvatarBgEnd(v: Int?) { val c = v ?: 0xFF2A2A28.toInt(); if (c != avatarBgEnd) { avatarBgEnd = c; dirtyAvatarGradient = true; dirtyDraw = true } }
  fun setAvatarCorner(v: Double?) { val r = (v ?: 0.0).toFloat().coerceAtLeast(0f); if (r != avatarCornerDp) { avatarCornerDp = r; dirtyDraw = true } }
  fun setAvatarBorderColor(v: Int?) { val c = v ?: 0; if (c != avatarBorderColor) { avatarBorderColor = c; dirtyDraw = true } }

  fun setBadgeText(v: String?) { val s = v?.takeIf { it.isNotEmpty() }; if (s != badgeText) { badgeText = s; dirtyTextLayout = true; dirtyDraw = true } }
  fun setBadgeMention(v: Boolean?) { val b = v == true; if (b != badgeMention) { badgeMention = b; dirtyPaints = true; dirtyDraw = true } }
  fun setPresenceColor(v: Int?) { val c = v ?: 0; if (c != presenceColor) { presenceColor = c; dirtyDraw = true } }
  fun setPresenceRingColor(v: Int?) { val c = v ?: 0xFF070807.toInt(); if (c != presenceRingColor) { presenceRingColor = c; dirtyDraw = true } }
  fun setPresenceInset(v: Double?) { val i = (v ?: 0.0).toFloat().coerceAtLeast(0f); if (i != presenceInsetDp) { presenceInsetDp = i; dirtyDraw = true } }
  fun setPresenceTopCorner(v: Boolean?) { val b = v == true; if (b != presenceTopCorner) { presenceTopCorner = b; dirtyDraw = true } }

  fun setTrackColor(v: Int?) { val c = v ?: 0x12FFFFFF; if (c != trackColor) { trackColor = c; dirtyDraw = true } }
  fun setRippleColor(v: Int?) {
    val c = v ?: 0x14FFFFFF
    if (c != rippleColor) {
      rippleColor = c
      rippleDrawable.setColor(ColorStateList.valueOf(c))
    }
  }
  fun setIsLight(v: Boolean?) { val b = v == true; if (b != isLight) { isLight = b; dirtyPaints = true; dirtyDraw = true } }
  fun setConvoTextScale(v: Double?) { val s = (v ?: 1.0).toFloat().coerceIn(0.6f, 2f); if (s != convoScale) { convoScale = s; dirtyPaints = true; dirtyTextLayout = true; dirtyDraw = true } }
  fun setChromeTextScale(v: Double?) { val s = (v ?: 1.0).toFloat().coerceIn(0.6f, 2f); if (s != chromeScale) { chromeScale = s; dirtyPaints = true; dirtyTextLayout = true; dirtyDraw = true } }
  fun setRowLongClickable(v: Boolean?) { isLongClickable = v == true }
  fun setA11yLabel(v: String?) { contentDescription = v }

  /** Batched commit hook called once after Expo applies all updated props for this view. */
  fun flushPropUpdates() {
    if (dirtyPaints) {
      dirtyPaints = false
      syncPaints()
    }
    if (dirtyAvatarGradient) {
      dirtyAvatarGradient = false
      rebuildAvatarGradient()
    }
    if (dirtyAvatar) {
      dirtyAvatar = false
      refreshAvatarBitmap()
    }
    if (dirtyTextLayout) {
      dirtyTextLayout = false
      invalidateTextLayoutCache()
    }
    if (dirtyDraw) {
      dirtyDraw = false
      invalidate()
    }
  }

  private fun invalidateTextLayoutCache() {
    cachedTitleText = null
    cachedTitleRoom = -1f
    cachedOverText = null
    cachedOverRoom = -1f
    cachedPausedText = null
    cachedPausedRoom = -1f
    cachedSubLeadText = null
    cachedSubLeadRoom = -1f
    cachedSubBodyText = null
    cachedSubBodyRoom = -1f
  }

  private fun dp(v: Float): Float = v * density

  private fun syncPaints() {
    val group = shape == "group"
    val subSp = if (group) 15f else 14f
    titlePaint.typeface = if (unread) fontManropeBold else fontMedium
    titlePaint.textSize = dp((if (group) 17f else 16f) * convoScale)
    titlePaint.color = titleColor

    // The code face, as every other row of the list has its time (ui-polish rule 48).
    timePaint.typeface = if (unread) fontMonoMedium else fontMono
    timePaint.textSize = dp(12.5f * chromeScale)
    timePaint.color = timeColor
    timePaint.fontFeatureSettings = "tnum"

    overPaint.typeface = fontRegular
    overPaint.textSize = dp(12.5f * chromeScale)
    overPaint.color = overColor

    subLeadPaint.typeface = if (subLeadMedium) fontMedium else fontRegular
    subLeadPaint.textSize = dp(subSp * convoScale)
    subLeadPaint.color = subLeadColor

    subPaint.typeface = fontRegular
    subPaint.textSize = dp(subSp * convoScale)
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
    val targetPx = max(1, dp(max(avatarSizeDp, 48f)).roundToInt())
    requestBitmapAsync(key, uri, avatarCookie, targetPx, this)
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
    if (w != oldw) invalidateTextLayoutCache()
  }

  override fun onDraw(canvas: Canvas) {
    super.onDraw(canvas)
    val w = width.toFloat()
    val h = height.toFloat()
    if (w <= 0f || h <= 0f) return

    // `ListRow`'s columns: the side, the faces' 42 (a smaller face centred in it), the gap, the words at 70.
    val sidePx = dp(16f)
    val slotPx = dp(42f)
    val contentLeft = sidePx + slotPx + dp(12f)
    val contentRight = w - sidePx
    if (contentRight <= contentLeft) return

    // 1. The face
    val avPx = dp(avatarSizeDp)
    val avLeft = sidePx + (slotPx - avPx) * 0.5f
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

    // 2. The presence on the face's corner
    if (presenceColor != 0) {
      val cell = if (avatarSizeDp <= 32f) 0.8f else if (avatarSizeDp <= 56f) 0.95f else 1.3f
      val ringDp = max(1.5f, ((cell * 1.75f * 4f).roundToInt()) / 4f)
      val sideDp = cell * 9f + 2f * ringDp
      val cx = avLeft + avPx - dp(presenceInsetDp)
      val cy = if (presenceTopCorner) avTop else avTop + avPx - dp(presenceInsetDp)
      fillPaint.color = presenceRingColor
      canvas.drawCircle(cx, cy, dp(sideDp * 0.5f), fillPaint)
      fillPaint.color = presenceColor
      canvas.drawCircle(cx, cy, dp(cell * 4.5f), fillPaint)
    }

    // 3. The words
    actionRect.setEmpty()
    if (shape == "direct") drawOneLine(canvas, contentLeft, contentRight, h * 0.5f)
    else drawTwoLines(canvas, contentLeft, contentRight, h)
  }

  /** An agent or a person: the name, what was last said in the room it leaves, how many wait, what is said of it, the time. */
  private fun drawOneLine(canvas: Canvas, left: Float, right: Float, cy: Float) {
    var end = drawTime(canvas, right, cy)
    val paused = pausedTagText
    if (!paused.isNullOrEmpty()) {
      // Why it stopped stands whole unless the name needs the room: the name keeps up to 55% of the line.
      val nameW = min(titlePaint.measureText(title), (end - left) * 0.55f)
      end = drawPaused(canvas, paused, left + nameW + dp(8f), end, cy, true) - dp(8f)
    } else {
      end = drawStatus(canvas, left, end, cy)
    }
    end = drawCount(canvas, end, cy)
    val room = max(0f, end - left)
    val shown = ellipsizedTitle(room)
    canvas.drawText(shown, 0, shown.length, left, baseline(titlePaint, cy), titlePaint)
    val subLeft = left + cachedTitleShownW + dp(8f)
    // Never a scrap of a word: under 72 what was said is left out.
    if (paused.isNullOrEmpty() && end - subLeft >= dp(72f)) drawSub(canvas, subLeft, end, cy)
  }

  private fun drawTwoLines(canvas: Canvas, left: Float, right: Float, h: Float) {
    val over = overText
    val paused = pausedTagText
    val overH = if (over.isNullOrEmpty()) 0f else dp(17f * chromeScale)
    val overGap = if (over.isNullOrEmpty()) 0f else dp(1f)
    val titleH = dp(22f * convoScale)
    val subH = dp(20f * convoScale)
    val hasSub = !paused.isNullOrEmpty() || !subLead.isNullOrEmpty() || !subText.isNullOrEmpty() ||
      trailingKind != 0 || !badgeText.isNullOrEmpty()
    val blockH = titleH + overGap + overH + (if (hasSub) dp(2f) + subH else 0f)
    var curY = (h - blockH) * 0.5f

    val titleCy = curY + titleH * 0.5f
    val titleEnd = drawTime(canvas, right, titleCy)
    val shown = ellipsizedTitle(max(0f, titleEnd - left))
    canvas.drawText(shown, 0, shown.length, left, baseline(titlePaint, titleCy), titlePaint)
    curY += titleH + overGap

    if (!over.isNullOrEmpty()) {
      val clipped = ellipsizedOver(over, right - left)
      canvas.drawText(clipped, 0, clipped.length, left, baseline(overPaint, curY + overH * 0.5f), overPaint)
      curY += overH
    }
    if (!hasSub) return
    val cy = curY + dp(2f) + subH * 0.5f
    if (!paused.isNullOrEmpty()) {
      drawPaused(canvas, paused, left, drawCount(canvas, right, cy), cy, false)
      return
    }
    val end = drawCount(canvas, drawStatus(canvas, left, right, cy), cy)
    if (end - left > dp(8f)) drawSub(canvas, left, end, cy)
  }

  private fun baseline(paint: TextPaint, cy: Float): Float = cy - (paint.descent() + paint.ascent()) * 0.5f

  /** The time, the pin and the new dot, from the right; what is left of the line ends 8 before them. */
  private fun drawTime(canvas: Canvas, right: Float, cy: Float): Float {
    var end = right
    val time = timeText
    if (!time.isNullOrEmpty()) {
      end -= timePaint.measureText(time)
      canvas.drawText(time, end, baseline(timePaint, cy), timePaint)
      end -= dp(8f)
    }
    if (pinned) {
      val pinSize = dp(10f)
      drawPinIcon(canvas, end - pinSize * 0.5f, cy, pinSize, overColor)
      end -= pinSize + dp(6f)
    }
    if (freshDot) {
      val dotR = dp(3.5f)
      fillPaint.color = if (isLight) 0xFF336B00.toInt() else 0xFF9CFA05.toInt()
      canvas.drawCircle(end - dotR, cy, dotR, fillPaint)
      end -= dotR * 2f + dp(8f)
    }
    return end
  }

  /** How many are unread, from the right. */
  private fun drawCount(canvas: Canvas, right: Float, cy: Float): Float {
    val badge = badgeText
    if (badge.isNullOrEmpty()) return right
    val pillH = dp(19f)
    val textW = badgePaint.measureText(badge)
    val pillW = max(pillH, textW + dp(12f))
    val pillR = dp(10f)
    badgeRect.set(right - pillW, cy - pillH * 0.5f, right, cy + pillH * 0.5f)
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
    canvas.drawText(badge, badgeRect.left + (pillW - textW) * 0.5f, baseline(badgePaint, cy), badgePaint)
    return badgeRect.left - dp(8f)
  }

  /** The action that waits, how far the work is, or OK, from the right. */
  private fun drawStatus(canvas: Canvas, left: Float, right: Float, cy: Float): Float {
    when (trailingKind) {
      1 -> { // Action pill
        val label = trailingText
        if (label.isNullOrEmpty()) return right
        val pillH = dp(30f)
        val padX = dp(12f)
        val pillW = actionPaint.measureText(label) + padX * 2f
        val pillLeft = max(left, right - pillW)
        actionRect.set(pillLeft, cy - pillH * 0.5f, pillLeft + pillW, cy + pillH * 0.5f)
        val r = dp(9f)
        fillPaint.color = actionBgColor
        canvas.drawRoundRect(actionRect, r, r, fillPaint)
        strokePaint.color = actionTopRimColor
        strokePaint.strokeWidth = dp(1f)
        canvas.drawRoundRect(actionRect, r, r, strokePaint)
        canvas.drawText(label, pillLeft + padX, baseline(actionPaint, cy), actionPaint)
        return pillLeft - dp(8f)
      }
      2 -> { // Progress meter
        val label = trailingText ?: "${trailingPercent}%"
        monoPaint.color = subColor
        val trackW = dp(56f)
        val trackH = dp(3f)
        val start = max(left, right - (trackW + dp(8f) + monoPaint.measureText(label)))
        trackRect.set(start, cy - trackH * 0.5f, start + trackW, cy + trackH * 0.5f)
        fillPaint.color = trackColor
        canvas.drawRoundRect(trackRect, dp(2f), dp(2f), fillPaint)
        val fw = trackW * (trailingPercent / 100f)
        if (fw > 0f) {
          fillRect.set(start, cy - trackH * 0.5f, start + fw, cy + trackH * 0.5f)
          fillPaint.color = trailingColor
          canvas.drawRoundRect(fillRect, dp(2f), dp(2f), fillPaint)
        }
        canvas.drawText(label, start + trackW + dp(8f), baseline(monoPaint, cy), monoPaint)
        return start - dp(8f)
      }
      3 -> { // OK mark
        val label = trailingText ?: "OK"
        monoPaint.color = trailingColor
        val start = max(left, right - monoPaint.measureText(label))
        canvas.drawText(label, start, baseline(monoPaint, cy), monoPaint)
        return start - dp(8f)
      }
    }
    return right
  }

  private fun ellipsizedTitle(room: Float): CharSequence {
    if (cachedTitleText != title || cachedTitleRoom != room) {
      val shown = TextUtils.ellipsize(title, titlePaint, room, TextUtils.TruncateAt.END)
      cachedTitleText = title
      cachedTitleRoom = room
      cachedTitleShown = shown
      cachedTitleShownW = titlePaint.measureText(shown, 0, shown.length)
    }
    return cachedTitleShown
  }

  private fun ellipsizedOver(over: String, room: Float): CharSequence {
    if (cachedOverText != over || cachedOverRoom != room) {
      cachedOverText = over
      cachedOverRoom = room
      cachedOverShown = TextUtils.ellipsize(over, overPaint, room, TextUtils.TruncateAt.END)
    }
    return cachedOverShown
  }

  private fun ellipsizedPaused(words: String, room: Float): CharSequence {
    if (cachedPausedText != words || cachedPausedRoom != room) {
      val shown = TextUtils.ellipsize(words, pausedPaint, room, TextUtils.TruncateAt.END)
      cachedPausedText = words
      cachedPausedRoom = room
      cachedPausedShown = shown
      cachedPausedShownW = pausedPaint.measureText(shown, 0, shown.length)
    }
    return cachedPausedShown
  }

  private fun ellipsizedSubLead(lead: String, room: Float): CharSequence {
    if (cachedSubLeadText != lead || cachedSubLeadRoom != room) {
      val shown = TextUtils.ellipsize(lead, subLeadPaint, room, TextUtils.TruncateAt.END)
      cachedSubLeadText = lead
      cachedSubLeadRoom = room
      cachedSubLeadShown = shown
      cachedSubLeadShownW = subLeadPaint.measureText(shown, 0, shown.length)
    }
    return cachedSubLeadShown
  }

  private fun ellipsizedSubBody(body: String, room: Float): CharSequence {
    if (cachedSubBodyText != body || cachedSubBodyRoom != room) {
      cachedSubBodyText = body
      cachedSubBodyRoom = room
      cachedSubBodyShown = TextUtils.ellipsize(body, subPaint, room, TextUtils.TruncateAt.END)
    }
    return cachedSubBodyShown
  }

  /** Why an agent stopped, in its amber tag between two edges: against the right one (`atEnd`) or the left. Its left edge. */
  private fun drawPaused(canvas: Canvas, words: String, left: Float, right: Float, cy: Float, atEnd: Boolean): Float {
    val padX = dp(7f)
    if (right - left <= dp(24f)) return right
    val tagH = dp(21f * convoScale)
    val shown = ellipsizedPaused(words, right - left - padX * 2f)
    val tagW = cachedPausedShownW + padX * 2f
    val start = if (atEnd) right - tagW else left
    pausedRect.set(start, cy - tagH * 0.5f, start + tagW, cy + tagH * 0.5f)
    fillPaint.color = (pausedColor and 0x00FFFFFF) or (0x14 shl 24)
    canvas.drawRoundRect(pausedRect, dp(7f), dp(7f), fillPaint)
    strokePaint.color = (pausedColor and 0x00FFFFFF) or (0x66 shl 24)
    strokePaint.strokeWidth = max(1f, dp(1f))
    canvas.drawRoundRect(pausedRect, dp(7f), dp(7f), strokePaint)
    canvas.drawText(shown, 0, shown.length, start + padX, baseline(pausedPaint, cy), pausedPaint)
    return start
  }

  /** What was last said, or what it is doing: its mark, its lead, its words, cut where the room ends. */
  private fun drawSub(canvas: Canvas, left: Float, right: Float, cy: Float) {
    var cursor = left
    if (subIconKind == 1) {
      val r = dp(4f)
      fillPaint.color = subIconColor
      canvas.drawCircle(cursor + r, cy, r, fillPaint)
      cursor += r * 2f + dp(7f)
    } else if (subIconKind == 2) {
      val r = dp(5.5f)
      strokePaint.color = subIconColor
      strokePaint.strokeWidth = dp(1.3f)
      val cx = cursor + r
      canvas.drawCircle(cx, cy, r, strokePaint)
      canvas.drawLine(cx, cy - r * 0.55f, cx, cy, strokePaint)
      canvas.drawLine(cx, cy, cx + r * 0.45f, cy + r * 0.25f, strokePaint)
      cursor += r * 2f + dp(7f)
    }
    val base = baseline(subPaint, cy)
    val lead = subLead
    if (!lead.isNullOrEmpty() && cursor < right) {
      val shown = ellipsizedSubLead(lead, right - cursor)
      canvas.drawText(shown, 0, shown.length, cursor, base, subLeadPaint)
      cursor += cachedSubLeadShownW
    }
    val body = subText
    if (!body.isNullOrEmpty() && cursor < right) {
      val shown = ellipsizedSubBody(body, right - cursor)
      canvas.drawText(shown, 0, shown.length, cursor, base, subPaint)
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

    private const val BITMAP_CACHE_MAX_BYTES = 16 * 1024 * 1024
    private const val MAX_AVATAR_DOWNLOAD_BYTES = 12 * 1024 * 1024
    private val bitmapCache = object : LruCache<String, Bitmap>(BITMAP_CACHE_MAX_BYTES) {
      override fun sizeOf(key: String, value: Bitmap): Int =
        if (value.isRecycled) 1 else max(1, value.allocationByteCount)
    }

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

    fun requestBitmapAsync(key: String, uri: String, cookie: String?, targetPx: Int, view: AndroidChatRowView) {
      val list = inflight.getOrPut(key) { mutableListOf() }
      var shouldSubmit = false
      synchronized(list) {
        list.add(WeakReference(view))
        shouldSubmit = list.size == 1
      }
      if (!shouldSubmit) return

      decodePool.execute {
        val bmp = decodeUri(uri, cookie, targetPx)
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

    private fun calculateInSampleSize(srcW: Int, srcH: Int, reqPx: Int): Int {
      if (srcW <= 0 || srcH <= 0 || reqPx <= 0) return 1
      var sample = 1
      while ((srcW / (sample * 2)) >= reqPx && (srcH / (sample * 2)) >= reqPx) {
        sample *= 2
      }
      return sample
    }

    private fun decodeFileSampled(path: String, targetPx: Int): Bitmap? {
      val opts = BitmapFactory.Options().apply { inJustDecodeBounds = true }
      BitmapFactory.decodeFile(path, opts)
      if (opts.outWidth <= 0 || opts.outHeight <= 0) return BitmapFactory.decodeFile(path)
      opts.inSampleSize = calculateInSampleSize(opts.outWidth, opts.outHeight, targetPx)
      opts.inJustDecodeBounds = false
      return BitmapFactory.decodeFile(path, opts)
    }

    private fun decodeBytesSampled(bytes: ByteArray, targetPx: Int): Bitmap? {
      val opts = BitmapFactory.Options().apply { inJustDecodeBounds = true }
      BitmapFactory.decodeByteArray(bytes, 0, bytes.size, opts)
      if (opts.outWidth <= 0 || opts.outHeight <= 0) return BitmapFactory.decodeByteArray(bytes, 0, bytes.size)
      opts.inSampleSize = calculateInSampleSize(opts.outWidth, opts.outHeight, targetPx)
      opts.inJustDecodeBounds = false
      return BitmapFactory.decodeByteArray(bytes, 0, bytes.size, opts)
    }

    private fun decodeUri(uri: String, cookie: String?, targetPx: Int): Bitmap? {
      return try {
        when {
          uri.startsWith("/") -> decodeFileSampled(uri, targetPx)
          uri.startsWith("file://") -> decodeFileSampled(uri.removePrefix("file://"), targetPx)
          uri.startsWith("data:image/") -> {
            val comma = uri.indexOf(',')
            if (comma < 0) null
            else {
              val bytes = Base64.decode(uri.substring(comma + 1), Base64.DEFAULT)
              decodeBytesSampled(bytes, targetPx)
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
              else conn.inputStream.use { stream ->
                val out = ByteArrayOutputStream()
                val buf = ByteArray(8192)
                var total = 0
                var oversized = false
                while (true) {
                  val read = stream.read(buf)
                  if (read < 0) break
                  total += read
                  if (total > MAX_AVATAR_DOWNLOAD_BYTES) {
                    oversized = true
                    break
                  }
                  out.write(buf, 0, read)
                }
                if (oversized) null else decodeBytesSampled(out.toByteArray(), targetPx)
              }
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
