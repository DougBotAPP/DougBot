package app.dougbot.devicefiles

import android.content.ContentValues
import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Color
import android.graphics.pdf.PdfRenderer
import android.media.ExifInterface
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.os.ParcelFileDescriptor
import android.provider.MediaStore
import com.google.mlkit.vision.common.InputImage
import com.google.mlkit.vision.text.TextRecognition
import com.google.mlkit.vision.text.TextRecognizer
import com.google.mlkit.vision.text.latin.TextRecognizerOptions
import expo.modules.kotlin.Promise
import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.File
import java.io.IOException

/**
 * Baixar (src/features/files/device-files.ts): a copy of the file in the phone's Downloads, through MediaStore, which
 * asks no permission from Android 10 on (before it the app falls back to the share sheet, `canSave`). And the pages of
 * a PDF as pictures, since Android's WebView draws none. iOS has its own "Save to Files" and draws PDFs itself.
 */
class DeviceFilesModule : Module() {
  private val context: Context
    get() = appContext.reactContext ?: throw Exceptions.ReactContextLost()

  private val pdfLock = Any()
  private var cachedPdfKey: String? = null
  private var cachedPdfDescriptor: ParcelFileDescriptor? = null
  private var cachedPdfRenderer: PdfRenderer? = null

  private val recognizerLock = Any()
  private var cachedRecognizer: TextRecognizer? = null

  private fun fileOf(uri: String): File =
    File(requireNotNull(Uri.parse(uri).path) { "not a file" })

  private fun closeCachedPdfLocked() {
    try {
      cachedPdfRenderer?.close()
    } catch (_: Exception) {
    }
    try {
      cachedPdfDescriptor?.close()
    } catch (_: Exception) {
    }
    cachedPdfRenderer = null
    cachedPdfDescriptor = null
    cachedPdfKey = null
  }

  private fun getRecognizer(): TextRecognizer = synchronized(recognizerLock) {
    cachedRecognizer ?: TextRecognition.getClient(TextRecognizerOptions.DEFAULT_OPTIONS).also {
      cachedRecognizer = it
    }
  }

  private fun closeRecognizer() = synchronized(recognizerLock) {
    try {
      cachedRecognizer?.close()
    } catch (_: Exception) {
    }
    cachedRecognizer = null
  }

  private fun <T> withPdf(uri: String, use: (PdfRenderer) -> T): T = synchronized(pdfLock) {
    val file = fileOf(uri)
    val key = "${file.absolutePath}:${file.lastModified()}:${file.length()}"
    val renderer = if (cachedPdfKey == key && cachedPdfRenderer != null) {
      cachedPdfRenderer!!
    } else {
      closeCachedPdfLocked()
      val descriptor = ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_ONLY)
      try {
        val opened = PdfRenderer(descriptor)
        cachedPdfDescriptor = descriptor
        cachedPdfRenderer = opened
        cachedPdfKey = key
        opened
      } catch (e: Exception) {
        try {
          descriptor.close()
        } catch (_: Exception) {
        }
        throw e
      }
    }
    try {
      use(renderer)
    } catch (e: Exception) {
      closeCachedPdfLocked()
      throw e
    }
  }

  private fun readExifRotation(ctx: Context, source: Uri): Int {
    val orientation = try {
      when (source.scheme) {
        "file" -> source.path?.let { ExifInterface(it).getAttributeInt(ExifInterface.TAG_ORIENTATION, ExifInterface.ORIENTATION_NORMAL) }
        "content" -> if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
          ctx.contentResolver.openInputStream(source)?.use {
            ExifInterface(it).getAttributeInt(ExifInterface.TAG_ORIENTATION, ExifInterface.ORIENTATION_NORMAL)
          }
        } else {
          null
        }
        else -> null
      }
    } catch (_: Exception) {
      null
    } ?: ExifInterface.ORIENTATION_NORMAL
    return when (orientation) {
      ExifInterface.ORIENTATION_ROTATE_90 -> 90
      ExifInterface.ORIENTATION_ROTATE_180 -> 180
      ExifInterface.ORIENTATION_ROTATE_270 -> 270
      else -> 0
    }
  }

  private fun openImageStream(ctx: Context, source: Uri) =
    if (source.scheme == "file") fileOf(source.toString()).inputStream()
    else ctx.contentResolver.openInputStream(source)

  private fun decodeDownsampledForOcr(ctx: Context, source: Uri): Pair<InputImage, Bitmap?> {
    try {
      val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
      openImageStream(ctx, source)?.use { BitmapFactory.decodeStream(it, null, bounds) }
      val maxDim = maxOf(bounds.outWidth, bounds.outHeight)
      if (maxDim > OCR_MAX_SIDE) {
        var sampleSize = 1
        while (maxDim / (sampleSize * 2) >= OCR_MAX_SIDE) {
          sampleSize *= 2
        }
        val opts = BitmapFactory.Options().apply { inSampleSize = sampleSize }
        val bitmap = openImageStream(ctx, source)?.use { BitmapFactory.decodeStream(it, null, opts) }
        if (bitmap != null) {
          val rotation = readExifRotation(ctx, source)
          return Pair(InputImage.fromBitmap(bitmap, rotation), bitmap)
        }
      }
    } catch (_: Exception) {
      // Fall back to ML Kit's built-in file loader on formats BitmapFactory cannot probe directly.
    }
    return Pair(InputImage.fromFilePath(ctx, source), null)
  }

  override fun definition() = ModuleDefinition {
    Name("DeviceFiles")

    OnDestroy {
      synchronized(pdfLock) { closeCachedPdfLocked() }
      closeRecognizer()
    }

    AsyncFunction("printLines") { uri: String, promise: Promise ->
      val source = Uri.parse(uri)
      require(source.scheme == "file" || source.scheme == "content")
      val (image, ownedBitmap) = decodeDownsampledForOcr(context, source)
      val rotated = image.rotationDegrees == 90 || image.rotationDegrees == 270
      val uprightWidth = (if (rotated) image.height else image.width).toDouble().coerceAtLeast(1.0)
      val uprightHeight = (if (rotated) image.width else image.height).toDouble().coerceAtLeast(1.0)
      val recognizer = getRecognizer()
      recognizer.process(image).addOnSuccessListener { result ->
        promise.resolve(result.textBlocks.flatMap { it.lines }.mapNotNull { line ->
          val box = line.boundingBox ?: return@mapNotNull null
          mapOf("text" to line.text, "left" to box.left.toDouble() / uprightWidth,
            "right" to box.right.toDouble() / uprightWidth, "top" to box.top.toDouble() / uprightHeight,
            "bottom" to box.bottom.toDouble() / uprightHeight)
        })
      }.addOnFailureListener { error ->
        promise.reject("ERR_PRINT_LINES", "Could not read the image", error)
      }.addOnCompleteListener {
        ownedBitmap?.recycle()
      }
    }

    Function("canSave") { Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q }

    // True once it is in Downloads. MediaStore renames one that repeats a name ("file (1).pdf").
    AsyncFunction("save") { uri: String, name: String, mime: String ->
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return@AsyncFunction false
      val resolver = context.contentResolver
      val values = ContentValues().apply {
        put(MediaStore.MediaColumns.DISPLAY_NAME, name)
        put(MediaStore.MediaColumns.MIME_TYPE, mime)
        put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS)
        // Hidden from other apps until whole.
        put(MediaStore.MediaColumns.IS_PENDING, 1)
      }
      val target = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
        ?: throw IOException("Downloads refused the file")
      try {
        val out = resolver.openOutputStream(target) ?: throw IOException("Downloads refused the file")
        out.use { sink -> fileOf(uri).inputStream().use { it.copyTo(sink) } }
        val done = ContentValues().apply { put(MediaStore.MediaColumns.IS_PENDING, 0) }
        // Still pending, no one would find it: not saved.
        if (resolver.update(target, done, null, null) < 1) throw IOException("Downloads did not take the file")
      } catch (e: Exception) {
        resolver.delete(target, null, null)
        throw e
      }
      true
    }

    // Each page's height over its width. Throws on a PDF with a password or one it can't read.
    AsyncFunction("pdfPages") { uri: String ->
      withPdf(uri) { pdf ->
        (0 until pdf.pageCount).map { i -> pdf.openPage(i).use { it.height.toDouble() / it.width } }
      }
    }

    // One page drawn `width` pixels wide, as a picture beside the PDF (kept: the same page isn't drawn twice).
    AsyncFunction("pdfPage") { uri: String, index: Int, width: Int ->
      val source = fileOf(uri)
      val picture = File(source.parentFile, "${source.name}.$index.$width.jpg")
      if (!picture.exists()) {
        withPdf(uri) { pdf ->
          pdf.openPage(index).use { page ->
            // A very tall page is drawn smaller, never past what memory holds.
            var w = width
            var h = (w.toLong() * page.height / page.width).coerceAtLeast(1).toInt()
            if (h > MAX_SIDE) {
              w = (w.toLong() * MAX_SIDE / h).coerceAtLeast(1).toInt()
              h = MAX_SIDE
            }
            val bitmap = Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888)
            try {
              // A PDF's own paper is see-through.
              bitmap.eraseColor(Color.WHITE)
              page.render(bitmap, null, null, PdfRenderer.Page.RENDER_MODE_FOR_DISPLAY)
              val part = File(source.parentFile, "${picture.name}.${System.nanoTime()}.part")
              part.outputStream().use { bitmap.compress(Bitmap.CompressFormat.JPEG, 92, it) }
              if (!part.renameTo(picture)) throw IOException("The page was not kept")
            } finally {
              bitmap.recycle()
            }
          }
        }
      }
      Uri.fromFile(picture).toString()
    }
  }

  private companion object {
    const val MAX_SIDE = 6000
    const val OCR_MAX_SIDE = 1600
  }
}
