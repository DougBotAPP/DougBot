package app.dougbot.androidstage

import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Matrix
import android.graphics.Paint
import android.graphics.RadialGradient
import android.graphics.Rect
import android.graphics.Shader
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.views.ExpoView
import kotlin.math.max

/**
 * The stage drawn straight on the canvas: the base color, then two elliptical radial lights (top left and bottom
 * right) that fade to exactly zero alpha, so no box edge ever shows. A full-screen SVG gradient costs an offscreen
 * layer and its overdraw on every frame; here the shaders are built only when a prop or the size changes, and a frame
 * is one color fill and two rects with nothing allocated.
 */
class AndroidStageView(context: Context, appContext: AppContext) : ExpoView(context, appContext) {
  private var baseInt = Color.BLACK

  private var topLeftColor = Color.TRANSPARENT
  private var topLeftAlpha = 0f
  private var topLeftRx = 0f
  private var topLeftRy = 0f

  private var bottomRightColor = Color.TRANSPARENT
  private var bottomRightAlpha = 0f
  private var bottomRightRx = 0f
  private var bottomRightRy = 0f

  private val topLeftPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { isDither = true }
  private val bottomRightPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { isDither = true }
  private val blitPaint = Paint(Paint.FILTER_BITMAP_FLAG)
  private val dstRect = Rect()
  private val stopColors = IntArray(OFFSETS.size)
  private val shaderMatrix = Matrix()
  private var stageBitmap: Bitmap? = null
  private var stageCanvas: Canvas? = null
  private var hasTopLeft = false
  private var hasBottomRight = false
  private var dirty = false

  init {
    setWillNotDraw(false)
    isClickable = false
    isFocusable = false
  }

  fun setBaseColor(value: String) {
    val next = parse(value) ?: Color.BLACK
    if (next == baseInt) return
    baseInt = next
    dirty = true
  }

  fun setTopLeftColor(value: String) {
    val next = parse(value) ?: Color.TRANSPARENT
    if (next == topLeftColor) return
    topLeftColor = next
    dirty = true
  }

  fun setTopLeftAlpha(value: Double) {
    val next = unit(value)
    if (next == topLeftAlpha) return
    topLeftAlpha = next
    dirty = true
  }

  fun setTopLeftRx(value: Double) {
    val next = positive(value)
    if (next == topLeftRx) return
    topLeftRx = next
    dirty = true
  }

  fun setTopLeftRy(value: Double) {
    val next = positive(value)
    if (next == topLeftRy) return
    topLeftRy = next
    dirty = true
  }

  fun setBottomRightColor(value: String) {
    val next = parse(value) ?: Color.TRANSPARENT
    if (next == bottomRightColor) return
    bottomRightColor = next
    dirty = true
  }

  fun setBottomRightAlpha(value: Double) {
    val next = unit(value)
    if (next == bottomRightAlpha) return
    bottomRightAlpha = next
    dirty = true
  }

  fun setBottomRightRx(value: Double) {
    val next = positive(value)
    if (next == bottomRightRx) return
    bottomRightRx = next
    dirty = true
  }

  fun setBottomRightRy(value: Double) {
    val next = positive(value)
    if (next == bottomRightRy) return
    bottomRightRy = next
    dirty = true
  }

  /** Coalesces every prop update in a batch into a single bitmap rebuild (called from `OnViewDidUpdateProps`). */
  fun flush() {
    if (!dirty) return
    dirty = false
    rebuild()
  }

  override fun onSizeChanged(w: Int, h: Int, oldw: Int, oldh: Int) {
    super.onSizeChanged(w, h, oldw, oldh)
    dirty = false
    rebuild()
  }

  override fun onDraw(canvas: Canvas) {
    super.onDraw(canvas)
    canvas.drawColor(baseInt)
    if (width <= 0 || height <= 0) return
    val bmp = stageBitmap
    if (bmp != null && !bmp.isRecycled) {
      dstRect.set(0, 0, width, height)
      canvas.drawBitmap(bmp, null, dstRect, blitPaint)
      return
    }
    if (hasTopLeft) canvas.drawRect(0f, 0f, width.toFloat(), height.toFloat(), topLeftPaint)
    if (hasBottomRight) canvas.drawRect(0f, 0f, width.toFloat(), height.toFloat(), bottomRightPaint)
  }

  override fun onDetachedFromWindow() {
    super.onDetachedFromWindow()
    stageBitmap?.recycle()
    stageBitmap = null
    stageCanvas = null
  }

  /** Both shaders pre-rendered once into a tiny reusable bitmap; nothing to draw while the view has no size yet. */
  private fun rebuild() {
    val w = width
    val h = height
    if (w <= 0 || h <= 0) {
      hasTopLeft = false
      hasBottomRight = false
      topLeftPaint.shader = null
      bottomRightPaint.shader = null
      invalidate()
      return
    }
    hasTopLeft = glow(
      topLeftPaint,
      topLeftColor,
      topLeftAlpha,
      0f,
      0f,
      max(1f, BITMAP_W * topLeftRx),
      max(1f, BITMAP_H * topLeftRy),
    )
    hasBottomRight = glow(
      bottomRightPaint,
      bottomRightColor,
      bottomRightAlpha,
      BITMAP_W.toFloat(),
      BITMAP_H.toFloat(),
      max(1f, BITMAP_W * bottomRightRx),
      max(1f, BITMAP_H * bottomRightRy),
    )
    var bmp = stageBitmap
    if (bmp == null || bmp.isRecycled) {
      bmp = Bitmap.createBitmap(BITMAP_W, BITMAP_H, Bitmap.Config.ARGB_8888)
      stageBitmap = bmp
      stageCanvas = Canvas(bmp)
    }
    val offscreen = stageCanvas
    if (offscreen != null) {
      offscreen.drawColor(baseInt)
      if (hasTopLeft) offscreen.drawRect(0f, 0f, BITMAP_W.toFloat(), BITMAP_H.toFloat(), topLeftPaint)
      if (hasBottomRight) offscreen.drawRect(0f, 0f, BITMAP_W.toFloat(), BITMAP_H.toFloat(), bottomRightPaint)
    } else {
      hasTopLeft = glow(topLeftPaint, topLeftColor, topLeftAlpha, 0f, 0f, max(1f, w * topLeftRx), max(1f, h * topLeftRy))
      hasBottomRight = glow(
        bottomRightPaint,
        bottomRightColor,
        bottomRightAlpha,
        w.toFloat(),
        h.toFloat(),
        max(1f, w * bottomRightRx),
        max(1f, h * bottomRightRy),
      )
    }
    invalidate()
  }

  /**
   * A unit-radius radial gradient at (cx, cy), stretched by a matrix to an ellipse of (rx, ry). The stops are the
   * smoothstep falloff of `stageRadialStops` (src/ui/motion/vidro-lima.ts), reaching exactly zero alpha at the rim.
   */
  private fun glow(paint: Paint, color: Int, peak: Float, cx: Float, cy: Float, rx: Float, ry: Float): Boolean {
    if (peak <= 0f || Color.alpha(color) == 0) {
      paint.shader = null
      return false
    }
    val r = Color.red(color)
    val g = Color.green(color)
    val b = Color.blue(color)
    for (i in OFFSETS.indices) {
      val offset = OFFSETS[i]
      val inv = 1f - offset
      val falloff = inv * inv * (3f - 2f * inv)
      val alpha = if (offset >= 1f) 0f else peak * falloff
      stopColors[i] = Color.argb(Math.round(alpha * 255f).coerceIn(0, 255), r, g, b)
    }
    val shader = RadialGradient(0f, 0f, 1f, stopColors, OFFSETS, Shader.TileMode.CLAMP)
    shaderMatrix.reset()
    shaderMatrix.setScale(rx, ry)
    shaderMatrix.postTranslate(cx, cy)
    shader.setLocalMatrix(shaderMatrix)
    paint.shader = shader
    return true
  }

  private fun parse(value: String): Int? =
    try {
      Color.parseColor(value.trim())
    } catch (_: IllegalArgumentException) {
      null
    }

  private fun unit(value: Double): Float = if (value.isFinite()) value.toFloat().coerceIn(0f, 1f) else 0f

  private fun positive(value: Double): Float = if (value.isFinite() && value > 0) value.toFloat() else 0f

  private companion object {
    const val BITMAP_W = 128
    const val BITMAP_H = 256
    /** The same offsets as `STAGE_STOP_OFFSETS` in src/ui/motion/vidro-lima.ts (test/android-stage.test.ts holds them equal). */
    val OFFSETS = floatArrayOf(0f, 0.12f, 0.25f, 0.38f, 0.52f, 0.66f, 0.78f, 0.9f, 1f)
  }
}
