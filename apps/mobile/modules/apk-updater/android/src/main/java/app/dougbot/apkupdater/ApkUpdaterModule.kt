package app.dougbot.apkupdater

import android.content.Context
import android.content.Intent
import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import android.content.pm.Signature
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import androidx.core.content.FileProvider
import expo.modules.kotlin.exception.CodedException
import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.nio.charset.StandardCharsets
import java.security.MessageDigest
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import java.util.zip.Inflater

/**
 * In-app standalone APK updater for builds outside Google Play (docs/adr/doug-0170-android-apk-in-app-update.md):
 * - reads installed package + versionCode + versionName from PackageManager;
 * - probes remote HTTPS APKs via Range requests when talking to an older server without `GET /api/android/latest`;
 * - downloads over HTTPS into cache `apk-updates/`, streams progress events, verifies package name + higher
 *   versionCode + matching signing certificate before deleting/keeping, and hands the verified APK to PackageInstaller.
 */
class ApkUpdaterModule : Module() {
  private val context: Context
    get() = appContext.reactContext ?: throw Exceptions.ReactContextLost()

  private val cancelGen = AtomicLong(0L)
  private val downloading = AtomicBoolean(false)

  private fun cacheDir(): File = File(context.cacheDir, "apk-updates").apply { mkdirs() }

  private fun installedPackageInfo(flags: Int = 0): PackageInfo =
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
      context.packageManager.getPackageInfo(context.packageName, PackageManager.PackageInfoFlags.of(flags.toLong()))
    } else {
      @Suppress("DEPRECATION")
      context.packageManager.getPackageInfo(context.packageName, flags)
    }

  private fun archivePackageInfo(path: String, flags: Int): PackageInfo? =
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
      context.packageManager.getPackageArchiveInfo(path, PackageManager.PackageInfoFlags.of(flags.toLong()))
    } else {
      @Suppress("DEPRECATION")
      context.packageManager.getPackageArchiveInfo(path, flags)
    }

  private fun versionCodeOf(info: PackageInfo): Long =
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
      info.longVersionCode
    } else {
      @Suppress("DEPRECATION")
      info.versionCode.toLong()
    }

  private fun signingDigests(info: PackageInfo, includeHistory: Boolean): Set<String> {
    val raw: List<Signature> = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
      val signing = info.signingInfo ?: return emptySet()
      val list = mutableListOf<Signature>()
      signing.apkContentsSigners?.let { list.addAll(it) }
      if (includeHistory && !signing.hasMultipleSigners()) {
        signing.signingCertificateHistory?.let { list.addAll(it) }
      }
      list
    } else {
      @Suppress("DEPRECATION")
      info.signatures?.toList() ?: emptyList()
    }
    if (raw.isEmpty()) return emptySet()
    val md = MessageDigest.getInstance("SHA-256")
    return raw.mapTo(mutableSetOf()) { sig ->
      md.digest(sig.toByteArray()).joinToString("") { "%02x".format(it) }
    }
  }

  private fun verifyDownloadedApk(apkFile: File, expectedVersionCode: Long): PackageInfo {
    if (!apkFile.isFile || apkFile.length() <= 0L) {
      throw CodedException("invalid_apk", "Downloaded APK file is missing or empty", null)
    }
    val signingFlag = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
      PackageManager.GET_SIGNING_CERTIFICATES
    } else {
      @Suppress("DEPRECATION")
      PackageManager.GET_SIGNATURES
    }
    val archiveInfo = archivePackageInfo(apkFile.absolutePath, signingFlag)
      ?: throw CodedException("invalid_apk", "Could not parse downloaded APK archive", null)

    if (archiveInfo.packageName != context.packageName) {
      throw CodedException("package_mismatch", "Downloaded APK package does not match installed app", null)
    }

    val installedInfo = installedPackageInfo(signingFlag)
    val installedVersion = versionCodeOf(installedInfo)
    val archiveVersion = versionCodeOf(archiveInfo)
    if (archiveVersion <= installedVersion || (expectedVersionCode > 0 && archiveVersion < expectedVersionCode)) {
      throw CodedException("version_not_newer", "Downloaded APK version is not newer than installed app", null)
    }

    val installedDigests = signingDigests(installedInfo, includeHistory = true)
    val archiveDigests = signingDigests(archiveInfo, includeHistory = false)
    if (installedDigests.isNotEmpty() && archiveDigests.isNotEmpty() && installedDigests.intersect(archiveDigests).isEmpty()) {
      throw CodedException("signature_mismatch", "Downloaded APK signing certificate differs from installed app", null)
    }

    return archiveInfo
  }

  private fun openHttpsConnection(rawUrl: String, method: String, rangeHeader: String? = null): HttpURLConnection {
    var current = rawUrl
    repeat(MAX_REDIRECTS + 1) {
      val parsed = try {
        URL(current)
      } catch (e: Exception) {
        throw CodedException("invalid_url", "Invalid APK URL", e)
      }
      if (!parsed.protocol.equals("https", ignoreCase = true)) {
        throw CodedException("invalid_url", "Only HTTPS APK URLs are supported", null)
      }
      val conn = (parsed.openConnection() as HttpURLConnection).apply {
        instanceFollowRedirects = false
        requestMethod = method
        connectTimeout = 10_000
        readTimeout = if (method == "GET" && rangeHeader == null) 30_000 else 10_000
        if (rangeHeader != null) setRequestProperty("Range", rangeHeader)
      }
      conn.connect()
      val code = conn.responseCode
      if (code in REDIRECT_CODES) {
        val loc = conn.getHeaderField("Location")
        conn.disconnect()
        if (loc.isNullOrBlank()) throw CodedException("invalid_redirect", "Redirect missing Location header", null)
        current = URL(parsed, loc).toString()
        return@repeat
      }
      return conn
    }
    throw CodedException("too_many_redirects", "Too many HTTP redirects while reaching APK", null)
  }

  private fun readRangeBytes(url: String, range: String): ByteArray? {
    val conn = openHttpsConnection(url, "GET", range)
    return try {
      if (conn.responseCode != HttpURLConnection.HTTP_PARTIAL) return null
      conn.inputStream.use { input ->
        val out = ByteArrayOutputStream()
        val buf = ByteArray(8192)
        var total = 0
        while (true) {
          val n = input.read(buf)
          if (n < 0) break
          total += n
          if (total > MAX_CD_BYTES) return null
          out.write(buf, 0, n)
        }
        out.toByteArray()
      }
    } finally {
      conn.disconnect()
    }
  }

  private fun cleanDirectoryExcept(dir: File, keepName: String?) {
    dir.listFiles()?.forEach { child ->
      if (child.name != keepName) child.deleteRecursively()
    }
  }

  override fun definition() = ModuleDefinition {
    Name("ApkUpdater")
    Events("onDownloadProgress")

    Function("getInstalledVersion") {
      val info = installedPackageInfo()
      mapOf(
        "packageName" to context.packageName,
        "versionCode" to versionCodeOf(info).toInt(),
        "versionName" to (info.versionName ?: ""),
      )
    }

    Function("canInstall") {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        context.packageManager.canRequestPackageInstalls()
      } else {
        true
      }
    }

    Function("openInstallPermissionSettings") {
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return@Function false
      val intent = Intent(
        Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
        Uri.parse("package:${context.packageName}"),
      ).apply {
        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      }
      context.startActivity(intent)
      true
    }

    Function("cancelDownload") {
      cancelGen.incrementAndGet()
      true
    }

    AsyncFunction("clearDownloaded") {
      cleanDirectoryExcept(cacheDir(), null)
      true
    }

    AsyncFunction("probeRemoteApk") { url: String ->
      val headConn = openHttpsConnection(url, "HEAD")
      val sizeBytes: Long?
      val lastModifiedHeader: String?
      val resolvedUrl: String
      try {
        val code = headConn.responseCode
        if (code == 404 || code == 410) return@AsyncFunction null
        sizeBytes = if (code in 200..299) {
          val len = headConn.contentLengthLong
          if (len >= 0L) len else null
        } else {
          null
        }
        lastModifiedHeader = if (code in 200..299) headConn.getHeaderField("Last-Modified") else null
        val finalUrl = headConn.url?.toString()
        resolvedUrl = if (finalUrl != null && finalUrl.startsWith("https://", ignoreCase = true)) finalUrl else url
      } finally {
        headConn.disconnect()
      }

      val tail = readRangeBytes(resolvedUrl, "bytes=-$EOCD_TAIL_BYTES") ?: return@AsyncFunction null
      val eocd = findZipEocd(tail) ?: return@AsyncFunction null
      if (eocd.cdSize <= 0L || eocd.cdSize > MAX_CD_BYTES) return@AsyncFunction null

      val cd = readRangeBytes(resolvedUrl, "bytes=${eocd.cdOffset}-${eocd.cdOffset + eocd.cdSize - 1}")
        ?: return@AsyncFunction null
      val entry = findZipEntry(cd, "AndroidManifest.xml") ?: return@AsyncFunction null
      if (entry.compressedSize <= 0L || entry.compressedSize > MAX_MANIFEST_COMPRESSED_BYTES) {
        return@AsyncFunction null
      }

      val guessEnd = entry.localHeaderOffset + 30L + 256L + entry.compressedSize - 1L
      var localBuf = readRangeBytes(resolvedUrl, "bytes=${entry.localHeaderOffset}-$guessEnd") ?: return@AsyncFunction null
      val headerSizes = zipLocalHeaderSizes(localBuf) ?: return@AsyncFunction null
      val needed = 30 + headerSizes.first + headerSizes.second + entry.compressedSize.toInt()
      if (needed > localBuf.size) {
        if (headerSizes.first + headerSizes.second > 8192) return@AsyncFunction null
        localBuf = readRangeBytes(resolvedUrl, "bytes=${entry.localHeaderOffset}-${entry.localHeaderOffset + needed - 1L}")
          ?: return@AsyncFunction null
      }

      val xml = extractZipLocalData(localBuf, entry.compressedSize.toInt(), entry.method) ?: return@AsyncFunction null
      val parsed = parseBinaryManifest(xml) ?: return@AsyncFunction null
      mapOf(
        "url" to url,
        "packageName" to parsed.packageName,
        "versionCode" to parsed.versionCode,
        "versionName" to parsed.versionName,
        "sizeBytes" to sizeBytes?.toDouble(),
        "updatedAt" to lastModifiedHeader,
      )
    }

    AsyncFunction("downloadAndVerify") { url: String, expectedVersionCode: Int ->
      if (!downloading.compareAndSet(false, true)) {
        throw CodedException("download_in_progress", "An APK update download is already in progress", null)
      }
      val startCancelGen = cancelGen.get()
      val dir = cacheDir()
      val fileName = "dougbot-update-$expectedVersionCode.apk"
      val target = File(dir, fileName)
      val part = File(dir, "$fileName.part")

      try {
        cleanDirectoryExcept(dir, fileName)
        if (target.exists()) {
          val reused = runCatching { verifyDownloadedApk(target, expectedVersionCode.toLong()) }.getOrNull()
          if (reused != null) {
            return@AsyncFunction mapOf(
              "path" to target.absolutePath,
              "versionCode" to versionCodeOf(reused).toInt(),
              "versionName" to (reused.versionName ?: ""),
            )
          }
          target.delete()
        }

        val conn = openHttpsConnection(url, "GET")
        try {
          val status = conn.responseCode
          if (status !in 200..299) {
            throw CodedException("http_error", "APK download returned HTTP $status", null)
          }
          val totalBytes = conn.contentLengthLong
          var written = 0L
          var lastEmitAt = 0L
          var lastPct = -1

          conn.inputStream.use { input ->
            FileOutputStream(part).use { out ->
              val buf = ByteArray(64 * 1024)
              while (true) {
                if (cancelGen.get() != startCancelGen) {
                  throw CodedException("cancelled", "Download cancelled", null)
                }
                val n = input.read(buf)
                if (n < 0) break
                out.write(buf, 0, n)
                written += n

                val now = System.currentTimeMillis()
                val pct = if (totalBytes > 0L) ((written * 100L) / totalBytes).toInt().coerceIn(0, 100) else -1
                if (now - lastEmitAt >= 100L || (pct >= 0 && pct != lastPct && pct == 100)) {
                  lastEmitAt = now
                  lastPct = pct
                  sendEvent(
                    "onDownloadProgress",
                    Bundle().apply {
                      putDouble("bytesWritten", written.toDouble())
                      putDouble("totalBytes", totalBytes.toDouble())
                      putInt("percent", pct)
                    },
                  )
                }
              }
            }
          }
        } catch (e: Exception) {
          part.delete()
          throw e
        } finally {
          conn.disconnect()
        }

        if (cancelGen.get() != startCancelGen) {
          part.delete()
          throw CodedException("cancelled", "Download cancelled", null)
        }
        if (target.exists()) target.delete()
        if (!part.renameTo(target)) {
          part.delete()
          throw CodedException("io_error", "Could not finalize downloaded APK file", null)
        }

        val verifiedInfo = try {
          verifyDownloadedApk(target, expectedVersionCode.toLong())
        } catch (e: Exception) {
          target.delete()
          throw e
        }

        mapOf(
          "path" to target.absolutePath,
          "versionCode" to versionCodeOf(verifiedInfo).toInt(),
          "versionName" to (verifiedInfo.versionName ?: ""),
        )
      } finally {
        downloading.set(false)
      }
    }

    Function("installDownloaded") { path: String ->
      val dirPath = cacheDir().canonicalPath + File.separator
      val file = File(path)
      val canonical = file.canonicalPath
      if (!canonical.startsWith(dirPath) || !file.isFile) {
        throw CodedException("invalid_path", "APK file is missing or outside cache directory", null)
      }
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !context.packageManager.canRequestPackageInstalls()) {
        return@Function "needs_permission"
      }
      val uri = FileProvider.getUriForFile(context, "${context.packageName}.apkupdater.fileprovider", file)
      val intent = Intent(Intent.ACTION_VIEW).apply {
        setDataAndType(uri, "application/vnd.android.package-archive")
        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      }
      context.startActivity(intent)
      "launched"
    }
  }

  private data class ZipEocd(val cdOffset: Long, val cdSize: Long)
  private data class ZipEntry(val method: Int, val compressedSize: Long, val localHeaderOffset: Long)
  private data class ManifestMeta(val packageName: String, val versionCode: Int, val versionName: String)

  private fun u16(bb: ByteBuffer, offset: Int): Int = bb.getShort(offset).toInt() and 0xFFFF
  private fun u32(bb: ByteBuffer, offset: Int): Long = bb.getInt(offset).toLong() and 0xFFFFFFFFL
  private fun u8(bytes: ByteArray, offset: Int): Int = bytes[offset].toInt() and 0xFF

  private fun findZipEocd(tail: ByteArray): ZipEocd? {
    if (tail.size < 22) return null
    val bb = ByteBuffer.wrap(tail).order(ByteOrder.LITTLE_ENDIAN)
    for (i in tail.size - 22 downTo 0) {
      if (u32(bb, i) != EOCD_SIG) continue
      val commentLen = u16(bb, i + 20)
      if (i + 22 + commentLen != tail.size) continue
      val cdSize = u32(bb, i + 12)
      val cdOffset = u32(bb, i + 16)
      if (cdSize == ZIP64_SENTINEL || cdOffset == ZIP64_SENTINEL || cdSize == 0L) return null
      return ZipEocd(cdOffset, cdSize)
    }
    return null
  }

  private fun findZipEntry(cd: ByteArray, entryName: String): ZipEntry? {
    val bb = ByteBuffer.wrap(cd).order(ByteOrder.LITTLE_ENDIAN)
    var p = 0
    while (p + 46 <= cd.size) {
      if (u32(bb, p) != CD_SIG) break
      val method = u16(bb, p + 10)
      val compSize = u32(bb, p + 20)
      val nameLen = u16(bb, p + 28)
      val extraLen = u16(bb, p + 30)
      val commLen = u16(bb, p + 32)
      val localOffset = u32(bb, p + 42)
      if (p + 46 + nameLen > cd.size) break
      val name = String(cd, p + 46, nameLen, StandardCharsets.UTF_8)
      if (name == entryName) {
        if (compSize == ZIP64_SENTINEL || localOffset == ZIP64_SENTINEL) return null
        return ZipEntry(method, compSize, localOffset)
      }
      p += 46 + nameLen + extraLen + commLen
    }
    return null
  }

  private fun zipLocalHeaderSizes(buf: ByteArray): Pair<Int, Int>? {
    if (buf.size < 30) return null
    val bb = ByteBuffer.wrap(buf).order(ByteOrder.LITTLE_ENDIAN)
    if (u32(bb, 0) != LOCAL_SIG) return null
    return u16(bb, 26) to u16(bb, 28)
  }

  private fun extractZipLocalData(buf: ByteArray, compSize: Int, method: Int): ByteArray? {
    val sizes = zipLocalHeaderSizes(buf) ?: return null
    val dataOff = 30 + sizes.first + sizes.second
    if (compSize < 0 || dataOff + compSize > buf.size) return null
    return when (method) {
      0 -> if (compSize <= MAX_MANIFEST_UNCOMPRESSED_BYTES) buf.copyOfRange(dataOff, dataOff + compSize) else null
      8 -> {
        val inflater = Inflater(true)
        try {
          inflater.setInput(buf, dataOff, compSize)
          val out = ByteArrayOutputStream()
          val chunk = ByteArray(8192)
          while (!inflater.finished()) {
            val n = inflater.inflate(chunk)
            if (n == 0) {
              if (inflater.needsInput() || inflater.needsDictionary()) break
            } else {
              if (out.size() + n > MAX_MANIFEST_UNCOMPRESSED_BYTES) return null
              out.write(chunk, 0, n)
            }
          }
          out.toByteArray()
        } catch (_: Exception) {
          null
        } finally {
          inflater.end()
        }
      }
      else -> null
    }
  }

  /**
   * Lazy view over an Android binary AXML string pool chunk: decodes only the specific string indices accessed by
   * `<manifest>` (`readStringAt`) instead of eagerly allocating all ~1,800 manifest strings.
   */
  private inner class StringPoolView(
    private val xml: ByteArray,
    private val bb: ByteBuffer,
    private val pos: Int,
    private val headerSize: Int,
    chunkSize: Int,
  ) {
    private val valid = chunkSize >= 28
    private val count = if (valid) u32(bb, pos + 8).toInt().coerceAtLeast(0) else 0
    private val utf8 = valid && (u32(bb, pos + 16) and FLAG_UTF8) != 0L
    private val stringsStart = if (valid) u32(bb, pos + 20).toInt() else 0
    private val chunkEnd = pos + chunkSize

    fun readStringAt(index: Int): String? {
      if (!valid || index < 0 || index >= count) return null
      val idxOff = pos + headerSize + index * 4
      if (idxOff + 4 > chunkEnd) return null
      var off = pos + stringsStart + u32(bb, idxOff).toInt()
      if (off < pos || off >= chunkEnd) return ""
      return if (utf8) {
        if ((u8(xml, off++) and 0x80) != 0) off++
        if (off >= chunkEnd) return ""
        var byteLen = u8(xml, off++)
        if ((byteLen and 0x80) != 0) {
          if (off >= chunkEnd) return ""
          byteLen = ((byteLen and 0x7F) shl 8) or u8(xml, off++)
        }
        if (off + byteLen > chunkEnd) return ""
        String(xml, off, byteLen, StandardCharsets.UTF_8)
      } else {
        if (off + 2 > chunkEnd) return ""
        var charLen = u16(bb, off)
        off += 2
        if ((charLen and 0x8000) != 0) {
          if (off + 2 > chunkEnd) return ""
          charLen = ((charLen and 0x7FFF) shl 16) or u16(bb, off)
          off += 2
        }
        val byteLen = charLen * 2
        if (off + byteLen > chunkEnd) return ""
        String(xml, off, byteLen, StandardCharsets.UTF_16LE)
      }
    }
  }

  private fun parseBinaryManifest(xml: ByteArray): ManifestMeta? {
    if (xml.size < 8) return null
    val bb = ByteBuffer.wrap(xml).order(ByteOrder.LITTLE_ENDIAN)
    if (u16(bb, 0) != RES_XML_TYPE) return null
    val rootHeaderSize = u16(bb, 2)
    if (rootHeaderSize < 8 || rootHeaderSize > xml.size) return null

    var pool: StringPoolView? = null
    val resIds = ArrayList<Long>()
    var pos = rootHeaderSize

    while (pos + 8 <= xml.size) {
      val type = u16(bb, pos)
      val headerSize = u16(bb, pos + 2)
      val size = u32(bb, pos + 4).toInt()
      if (size < 8 || headerSize < 8 || pos + size > xml.size) break

      when (type) {
        RES_STRING_POOL_TYPE -> pool = StringPoolView(xml, bb, pos, headerSize, size)
        RES_XML_RESOURCE_MAP_TYPE -> {
          val n = (size - headerSize) / 4
          for (i in 0 until n) resIds.add(u32(bb, pos + headerSize + i * 4))
        }
        RES_XML_START_ELEMENT_TYPE -> {
          val ext = pos + headerSize
          if (ext + 20 > pos + size) break
          val nameIdx = u32(bb, ext + 4).toInt()
          if (pool?.readStringAt(nameIdx) == "manifest") {
            val attrStart = u16(bb, ext + 8)
            val attrSize = u16(bb, ext + 10)
            val attrCount = u16(bb, ext + 12)
            if (attrSize < 20) return null

            var pkg = ""
            var verName = ""
            var verCodeLow = 0L

            for (i in 0 until attrCount) {
              val a = ext + attrStart + i * attrSize
              if (a + 20 > pos + size) break
              val aNameIdx = u32(bb, a + 4).toInt()
              val rawStrIdx = bb.getInt(a + 8)
              val valType = u8(xml, a + 15)
              val valData = u32(bb, a + 16)
              val resId = resIds.getOrNull(aNameIdx) ?: 0L

              fun asString(): String =
                when {
                  valType == TYPE_STRING -> pool?.readStringAt(valData.toInt()) ?: ""
                  rawStrIdx >= 0 -> pool?.readStringAt(rawStrIdx) ?: ""
                  else -> ""
                }

              when {
                resId == ATTR_VERSION_CODE ->
                  if (valType == TYPE_INT_DEC || valType == TYPE_INT_HEX) verCodeLow = valData
                resId == ATTR_VERSION_NAME ->
                  verName = asString().trim()
                resId == 0L -> when (pool?.readStringAt(aNameIdx)) {
                  "versionCode" ->
                    if (valType == TYPE_INT_DEC || valType == TYPE_INT_HEX) verCodeLow = valData
                  "versionName" ->
                    verName = asString().trim()
                  "package" ->
                    if (pkg.isEmpty()) pkg = asString().trim()
                }
                pkg.isEmpty() && pool?.readStringAt(aNameIdx) == "package" ->
                  pkg = asString().trim()
              }
            }

            if (pkg.isEmpty() || verName.isEmpty() || verCodeLow <= 0L || verCodeLow > Int.MAX_VALUE) return null
            return ManifestMeta(pkg, verCodeLow.toInt(), verName)
          }
        }
      }
      pos += size
    }
    return null
  }

  private companion object {
    const val MAX_REDIRECTS = 5
    val REDIRECT_CODES = setOf(301, 302, 303, 307, 308)
    const val EOCD_SIG = 0x06054B50L
    const val CD_SIG = 0x02014B50L
    const val LOCAL_SIG = 0x04034B50L
    const val ZIP64_SENTINEL = 0xFFFFFFFFL
    const val EOCD_TAIL_BYTES = 65_557
    const val MAX_CD_BYTES = 4 * 1024 * 1024
    const val MAX_MANIFEST_COMPRESSED_BYTES = 512 * 1024
    const val MAX_MANIFEST_UNCOMPRESSED_BYTES = 2 * 1024 * 1024
    const val RES_XML_TYPE = 0x0003
    const val RES_STRING_POOL_TYPE = 0x0001
    const val RES_XML_RESOURCE_MAP_TYPE = 0x0180
    const val RES_XML_START_ELEMENT_TYPE = 0x0102
    const val FLAG_UTF8 = 1L shl 8
    const val TYPE_STRING = 0x03
    const val TYPE_INT_DEC = 0x10
    const val TYPE_INT_HEX = 0x11
    const val ATTR_VERSION_CODE = 0x0101021BL
    const val ATTR_VERSION_NAME = 0x0101021CL
  }
}
