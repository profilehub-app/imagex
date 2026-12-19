package com.example.imagex

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import androidx.core.content.FileProvider
import java.io.BufferedInputStream
import java.io.File
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import java.util.Locale
import java.util.zip.ZipInputStream

object AndroidOtaUpdater {
    const val PREFS_NAME = "imagex_prefs"
    const val KEY_OTA_WEB_VERSION = "ota_web_version"
    const val KEY_OTA_PENDING_VERIFY = "ota_pending_verify"
    const val KEY_OTA_BOOT_ATTEMPTS = "ota_boot_attempts"
    const val KEY_OTA_PREVIOUS_VERSION = "ota_previous_version"
    const val MAX_OTA_BOOT_ATTEMPTS = 2

    private const val OTA_ROOT_DIR = "web_ota"
    private const val CURRENT_DIR = "current"
    private const val STAGING_DIR = "staging"
    private const val PREVIOUS_DIR = "previous"
    private const val HEADER_BUNDLE_SHA256 = "X-ImageX-Bundle-Sha256"

    private data class DownloadResult(val sha256Hex: String, val headerSha256: String)

    fun normalizeSha256(raw: String?): String {
        val cleaned = raw?.trim()?.removePrefix("sha256:")?.removePrefix("SHA256:")?.lowercase(Locale.ROOT).orEmpty()
        return if (cleaned.length == 64 && cleaned.all { it in '0'..'9' || it in 'a'..'f' }) cleaned else ""
    }

    fun verifySha256(actualHex: String, expectedRaw: String?): Boolean {
        val expected = normalizeSha256(expectedRaw)
        if (expected.isEmpty()) return true
        val actual = normalizeSha256(actualHex)
        return actual.isNotEmpty() && MessageDigest.isEqual(actual.toByteArray(), expected.toByteArray())
    }

    private fun parseVersionParts(raw: String): List<Int> {
        val clean = raw.trim().removePrefix("v").removePrefix("V")
        val core = clean.substringBefore('-').substringBefore('+')
        return core.split('.').map { part ->
            part.takeWhile { it.isDigit() }.toIntOrNull() ?: 0
        }
    }

    fun isNewerVersion(candidate: String, current: String): Boolean {
        val a = parseVersionParts(candidate)
        val b = parseVersionParts(current)
        if (a.isEmpty()) return false
        val maxLen = maxOf(a.size, b.size)
        for (i in 0 until maxLen) {
            val av = a.getOrElse(i) { 0 }
            val bv = b.getOrElse(i) { 0 }
            if (av != bv) return av > bv
        }
        return false
    }

    /**
     * Watchdog executed before mounting the WebView.
     * If an OTA update has not confirmed a healthy boot after MAX_OTA_BOOT_ATTEMPTS,
     * rolls back automatically to the previous OTA version (or APK embedded assets/web/).
     * Never touches WebStorage / IndexedDB / localStorage.
     */
    fun prepareBootOrRollback(context: Context): Boolean {
        val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        if (!prefs.getBoolean(KEY_OTA_PENDING_VERIFY, false)) return false

        val attempts = prefs.getInt(KEY_OTA_BOOT_ATTEMPTS, 0)
        if (attempts >= MAX_OTA_BOOT_ATTEMPTS) {
            val otaRoot = File(context.filesDir, OTA_ROOT_DIR)
            val currentDir = File(otaRoot, CURRENT_DIR)
            val previousDir = File(otaRoot, PREVIOUS_DIR)
            val prevVersion = prefs.getString(KEY_OTA_PREVIOUS_VERSION, "")?.trim().orEmpty()

            if (currentDir.exists()) currentDir.deleteRecursively()
            if (previousDir.exists() && File(previousDir, "index.html").exists()) {
                previousDir.renameTo(currentDir)
                prefs.edit()
                    .putString(KEY_OTA_WEB_VERSION, prevVersion)
                    .putBoolean(KEY_OTA_PENDING_VERIFY, false)
                    .putInt(KEY_OTA_BOOT_ATTEMPTS, 0)
                    .remove(KEY_OTA_PREVIOUS_VERSION)
                    .apply()
            } else {
                if (previousDir.exists()) previousDir.deleteRecursively()
                prefs.edit()
                    .remove(KEY_OTA_WEB_VERSION)
                    .putBoolean(KEY_OTA_PENDING_VERIFY, false)
                    .putInt(KEY_OTA_BOOT_ATTEMPTS, 0)
                    .remove(KEY_OTA_PREVIOUS_VERSION)
                    .apply()
            }
            return true
        }

        prefs.edit().putInt(KEY_OTA_BOOT_ATTEMPTS, attempts + 1).apply()
        return false
    }

    /**
     * Called by the frontend once React mounts cleanly to confirm the active OTA bundle
     * is healthy. Clears rollback staging to reclaim disk space.
     */
    fun markBootHealthy(context: Context) {
        val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        if (prefs.getBoolean(KEY_OTA_PENDING_VERIFY, false) || prefs.getInt(KEY_OTA_BOOT_ATTEMPTS, 0) > 0) {
            prefs.edit()
                .putBoolean(KEY_OTA_PENDING_VERIFY, false)
                .putInt(KEY_OTA_BOOT_ATTEMPTS, 0)
                .remove(KEY_OTA_PREVIOUS_VERSION)
                .apply()
        }
        val previousDir = File(File(context.filesDir, OTA_ROOT_DIR), PREVIOUS_DIR)
        if (previousDir.exists()) {
            previousDir.deleteRecursively()
        }
    }

    fun getInstalledWebVersion(context: Context): String {
        val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        val otaVersion = prefs.getString(KEY_OTA_WEB_VERSION, "")?.trim().orEmpty()
        val apkVersion = BuildConfig.WEB_BUNDLE_VERSION
        val currentDir = File(File(context.filesDir, OTA_ROOT_DIR), CURRENT_DIR)
        val hasOtaIndex = File(currentDir, "index.html").exists()
        return if (hasOtaIndex && otaVersion.isNotBlank() && isNewerVersion(otaVersion, apkVersion)) {
            otaVersion
        } else {
            apkVersion
        }
    }

    /**
     * Returns the OTA directory when it holds a valid web bundle newer than the APK's
     * embedded BuildConfig.WEB_BUNDLE_VERSION; otherwise returns null so the app serves
     * directly from APK assets/web/.
     */
    fun resolveActiveWebDir(context: Context): File? {
        val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        val otaVersion = prefs.getString(KEY_OTA_WEB_VERSION, "")?.trim().orEmpty()
        val apkVersion = BuildConfig.WEB_BUNDLE_VERSION
        val currentDir = File(File(context.filesDir, OTA_ROOT_DIR), CURRENT_DIR)
        if (!File(currentDir, "index.html").exists()) return null
        if (otaVersion.isBlank() || !isNewerVersion(otaVersion, apkVersion)) {
            return null
        }
        return currentDir
    }

    fun applyZipUpdate(
        context: Context,
        downloadUrl: String,
        targetVersion: String,
        expectedSha256: String = "",
        onProgress: (progress: Int, step: String, message: String) -> Unit,
        onComplete: (version: String) -> Unit,
        onError: (message: String) -> Unit,
    ) {
        val otaRoot = File(context.filesDir, OTA_ROOT_DIR)
        val stagingDir = File(otaRoot, STAGING_DIR)
        val currentDir = File(otaRoot, CURRENT_DIR)
        val previousDir = File(otaRoot, PREVIOUS_DIR)
        val tempZip = File(context.cacheDir, "imagex-web-update.zip")

        try {
            if (!otaRoot.exists()) otaRoot.mkdirs()
            if (stagingDir.exists()) stagingDir.deleteRecursively()
            stagingDir.mkdirs()
            if (tempZip.exists()) tempZip.delete()

            onProgress(5, "downloading", "Baixando pacote de atualização do front-end...")
            val downloadResult = downloadFileWithRedirects(downloadUrl, tempZip) { pct ->
                val mapped = 5 + (pct * 0.65).toInt()
                onProgress(mapped.coerceIn(5, 70), "downloading", "Baixando atualização ($pct%)...")
            }

            val effectiveExpectedSha = normalizeSha256(expectedSha256)
                .ifEmpty { normalizeSha256(downloadResult.headerSha256) }
            if (effectiveExpectedSha.isNotEmpty()) {
                onProgress(72, "verifying", "Verificando integridade SHA-256...")
                if (!verifySha256(downloadResult.sha256Hex, effectiveExpectedSha)) {
                    throw SecurityException("Falha na verificação de integridade SHA-256 do pacote.")
                }
            }

            onProgress(74, "extracting", "Verificando e extraindo arquivos...")
            val canonicalStaging = stagingDir.canonicalPath + File.separator
            var extractedCount = 0
            var hasJsAsset = false

            ZipInputStream(BufferedInputStream(tempZip.inputStream())).use { zis ->
                var entry = zis.nextEntry
                while (entry != null) {
                    val safeName = entry.name.replace('\\', '/').trimStart('/')
                    if (safeName.isNotBlank() && !safeName.contains("..")) {
                        val outFile = File(stagingDir, safeName)
                        val outCanonical = outFile.canonicalPath
                        if (!outCanonical.startsWith(canonicalStaging) && outCanonical != stagingDir.canonicalPath) {
                            throw SecurityException("Zip Slip blocked: $safeName")
                        }
                        if (entry.isDirectory) {
                            outFile.mkdirs()
                        } else {
                            outFile.parentFile?.mkdirs()
                            FileOutputStream(outFile).use { fos ->
                                zis.copyTo(fos)
                            }
                            if (safeName.endsWith(".js", ignoreCase = true) || safeName.endsWith(".mjs", ignoreCase = true)) {
                                hasJsAsset = true
                            }
                            extractedCount++
                        }
                    }
                    zis.closeEntry()
                    entry = zis.nextEntry
                }
            }

            val indexFile = File(stagingDir, "index.html")
            if (extractedCount == 0 || !indexFile.exists() || !hasJsAsset) {
                throw IllegalStateException("Pacote ZIP inválido: index.html ou bundle JS ausente.")
            }

            onProgress(90, "applying", "Aplicando atualização...")
            val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            val oldVersion = prefs.getString(KEY_OTA_WEB_VERSION, "")?.trim().orEmpty()

            if (previousDir.exists()) previousDir.deleteRecursively()
            if (currentDir.exists()) {
                if (!currentDir.renameTo(previousDir)) {
                    currentDir.deleteRecursively()
                }
            }
            if (!stagingDir.renameTo(currentDir)) {
                // Rollback immediately if swap failed
                if (previousDir.exists()) previousDir.renameTo(currentDir)
                throw IllegalStateException("Não foi possível ativar a nova versão.")
            }

            // Keep previousDir and mark pending verify so watchdog can auto-rollback if boot fails.
            val cleanVersion = targetVersion.trim().removePrefix("v").removePrefix("V")
                .ifBlank { BuildConfig.WEB_BUNDLE_VERSION }
            prefs.edit()
                .putString(KEY_OTA_PREVIOUS_VERSION, oldVersion)
                .putString(KEY_OTA_WEB_VERSION, cleanVersion)
                .putBoolean(KEY_OTA_PENDING_VERIFY, true)
                .putInt(KEY_OTA_BOOT_ATTEMPTS, 0)
                .apply()

            onProgress(100, "completed", "Atualização concluída! Reiniciando aplicativo...")
            onComplete(cleanVersion)
        } catch (e: Exception) {
            if (stagingDir.exists()) stagingDir.deleteRecursively()
            onError(e.message ?: "Falha ao atualizar front-end.")
        } finally {
            if (tempZip.exists()) tempZip.delete()
        }
    }

    fun applyApkUpdate(
        context: Context,
        downloadUrl: String,
        expectedSha256: String = "",
        onProgress: (progress: Int, step: String, message: String) -> Unit,
        onComplete: () -> Unit,
        onError: (message: String) -> Unit,
    ) {
        val updatesDir = File(context.cacheDir, "updates")
        if (!updatesDir.exists()) updatesDir.mkdirs()
        val apkFile = File(updatesDir, "imagex-update.apk")
        try {
            if (apkFile.exists()) apkFile.delete()
            onProgress(5, "downloading", "Baixando instalador APK...")
            val downloadResult = downloadFileWithRedirects(downloadUrl, apkFile) { pct ->
                val mapped = 5 + (pct * 0.90).toInt()
                onProgress(mapped.coerceIn(5, 95), "downloading", "Baixando APK ($pct%)...")
            }
            if (!apkFile.exists() || apkFile.length() == 0L) {
                throw IllegalStateException("Arquivo APK baixado está vazio.")
            }
            val effectiveExpectedSha = normalizeSha256(expectedSha256)
                .ifEmpty { normalizeSha256(downloadResult.headerSha256) }
            if (effectiveExpectedSha.isNotEmpty() && !verifySha256(downloadResult.sha256Hex, effectiveExpectedSha)) {
                apkFile.delete()
                throw SecurityException("Falha na verificação de integridade SHA-256 do APK.")
            }

            onProgress(100, "installing", "Abrindo instalador do Android...")
            val apkUri: Uri = FileProvider.getUriForFile(
                context,
                "${context.packageName}.fileprovider",
                apkFile
            )
            val installIntent = Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(apkUri, "application/vnd.android.package-archive")
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
            context.startActivity(installIntent)
            onComplete()
        } catch (e: Exception) {
            onError(e.message ?: "Falha ao baixar/instalar APK.")
        }
    }

    private fun downloadFileWithRedirects(
        initialUrl: String,
        targetFile: File,
        onPercent: (Int) -> Unit,
    ): DownloadResult {
        var currentUrl = initialUrl
        var redirects = 0
        while (redirects < 6) {
            val conn = (URL(currentUrl).openConnection() as HttpURLConnection).apply {
                instanceFollowRedirects = true
                connectTimeout = 15_000
                readTimeout = 30_000
                setRequestProperty("User-Agent", "IMAGEX-Android/${Build.VERSION.RELEASE}")
            }
            conn.connect()
            val code = conn.responseCode
            if (code in listOf(HttpURLConnection.HTTP_MOVED_PERM, HttpURLConnection.HTTP_MOVED_TEMP, 307, 308)) {
                val loc = conn.getHeaderField("Location")
                conn.disconnect()
                if (loc.isNullOrBlank()) throw IllegalStateException("Redirecionamento inválido (HTTP $code)")
                val prevScheme = URL(currentUrl).protocol.lowercase(Locale.ROOT)
                val nextUrl = URL(URL(currentUrl), loc)
                val nextScheme = nextUrl.protocol.lowercase(Locale.ROOT)
                if (prevScheme == "https" && nextScheme != "https") {
                    throw SecurityException("Bloqueado downgrade de protocolo HTTPS para $nextScheme durante atualização.")
                }
                currentUrl = nextUrl.toString()
                redirects++
                continue
            }
            if (code !in 200..299) {
                conn.disconnect()
                throw IllegalStateException("Falha no download (HTTP $code)")
            }
            val headerSha256 = conn.getHeaderField(HEADER_BUNDLE_SHA256)?.trim().orEmpty()
            val totalBytes = conn.contentLengthLong
            var readBytes = 0L
            var lastPct = -1
            val digest = MessageDigest.getInstance("SHA-256")
            conn.inputStream.use { input ->
                FileOutputStream(targetFile).use { output ->
                    val buffer = ByteArray(16 * 1024)
                    while (true) {
                        val n = input.read(buffer)
                        if (n <= 0) break
                        output.write(buffer, 0, n)
                        digest.update(buffer, 0, n)
                        readBytes += n
                        if (totalBytes > 0L) {
                            val pct = ((readBytes * 100L) / totalBytes).toInt().coerceIn(0, 100)
                            if (pct != lastPct) {
                                lastPct = pct
                                onPercent(pct)
                            }
                        }
                    }
                }
            }
            conn.disconnect()
            if (lastPct < 100) onPercent(100)
            val shaHex = digest.digest().joinToString("") { "%02x".format(Locale.ROOT, it) }
            return DownloadResult(sha256Hex = shaHex, headerSha256 = headerSha256)
        }
        throw IllegalStateException("Excesso de redirecionamentos ao baixar atualização.")
    }
}
