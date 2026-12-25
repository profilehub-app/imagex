package com.example.imagex

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.hardware.display.DisplayManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.view.HapticFeedbackConstants
import android.view.View
import android.view.ViewGroup
import android.webkit.JavascriptInterface
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.content.ContextCompat
import androidx.webkit.WebViewAssetLoader
import com.example.imagex.ui.theme.IMAGEXTheme
import com.journeyapps.barcodescanner.ScanContract
import com.journeyapps.barcodescanner.ScanOptions
import java.io.ByteArrayInputStream
import java.io.File
import java.io.FileInputStream
import java.io.InputStream
import java.lang.ref.WeakReference
import java.util.Locale
import java.util.concurrent.Executors
import org.json.JSONObject

class MainActivity : ComponentActivity() {

    companion object {
        const val APP_ORIGIN = "https://appassets.androidplatform.net"
        const val APP_START_URL = "$APP_ORIGIN/index.html"
        private const val PREFS_NAME = "imagex_prefs"
        private const val KEY_SERVER_URL = "server_url"
    }

    private var filePathCallback: ValueCallback<Array<Uri>>? = null
    private var activeWebViewRef: WeakReference<WebView>? = null
    private var pendingNotificationUrl: String? = null
    private var hasOverlayBack by mutableStateOf(false)
    private val mainHandler = Handler(Looper.getMainLooper())
    private val updateExecutor = Executors.newSingleThreadExecutor()
    private val displayListener = object : DisplayManager.DisplayListener {
        override fun onDisplayAdded(displayId: Int) = Unit
        override fun onDisplayRemoved(displayId: Int) = Unit
        override fun onDisplayChanged(displayId: Int) {
            mainHandler.post {
                val view = activeWebViewRef?.get() ?: return@post
                if (!isFinishing && !isDestroyed && view.isAttachedToWindow) {
                    applyAdaptiveHighRefreshRate(view)
                }
            }
        }
    }

    private val activeWebView: WebView?
        get() = activeWebViewRef?.get()

    private val filePickerLauncher =
        registerForActivityResult(ActivityResultContracts.GetMultipleContents()) { uris ->
            filePathCallback?.onReceiveValue(uris.toTypedArray())
            filePathCallback = null
        }

    private val qrScanLauncher = registerForActivityResult(ScanContract()) { result ->
        val raw = result.contents?.trim().orEmpty()
        if (raw.isEmpty()) {
            dispatchQrEvent(
                JSONObject().apply {
                    put("rawValue", "")
                    put("normalizedUrl", "")
                    put("cancelled", true)
                    put("error", getString(R.string.qr_scan_cancelled))
                }
            )
            return@registerForActivityResult
        }
        val normalized = ServerUrlValidator.normalize(raw)
        dispatchQrEvent(
            JSONObject().apply {
                put("rawValue", raw)
                put("normalizedUrl", normalized)
                put("cancelled", false)
            }
        )
    }

    private val cameraPermissionLauncher =
        registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
            if (granted) {
                launchQrScanner()
            } else {
                dispatchQrEvent(
                    JSONObject().apply {
                        put("rawValue", "")
                        put("normalizedUrl", "")
                        put("cancelled", true)
                        put("error", getString(R.string.qr_permission_denied))
                    }
                )
            }
        }

    private val notificationPermissionLauncher =
        registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
            dispatchCustomEvent(
                "imagex:android-notification-permission",
                JSONObject().apply {
                    put("granted", granted)
                }
            )
        }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        // Auto-rollback broken OTA bundles before the WebView mounts.
        AndroidOtaUpdater.prepareBootOrRollback(applicationContext)
        NotificationBridge.ensureChannels(applicationContext)
        ImagexNotificationWorker.schedule(applicationContext)
        extractNotificationTargetUrl(intent)?.let { target ->
            pendingNotificationUrl = target
        }
        enableEdgeToEdge()
        (getSystemService(Context.DISPLAY_SERVICE) as? DisplayManager)
            ?.registerDisplayListener(displayListener, mainHandler)

        val notificationBridge = createNotificationBridge()

        setContent {
            IMAGEXTheme {
                Surface(
                    modifier = Modifier.fillMaxSize(),
                    color = MaterialTheme.colorScheme.background
                ) {
                    EmbeddedAppShell(
                        hasOverlayBack = hasOverlayBack,
                        onWebViewReady = { webView ->
                            activeWebViewRef = WeakReference(webView)
                            scheduleAdaptiveHighRefreshRate(webView)
                        },
                        onWebViewDisposed = {
                            activeWebViewRef = null
                            hasOverlayBack = false
                        },
                        onPageFinished = {
                            flushPendingNotificationUrl()
                        },
                        onOpenFilePicker = { callback ->
                            filePathCallback?.onReceiveValue(null)
                            filePathCallback = callback
                            filePickerLauncher.launch("*/*")
                        },
                        bridge = createJsBridge(),
                        notificationBridge = notificationBridge
                    )
                }
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        val target = extractNotificationTargetUrl(intent) ?: return
        if (activeWebView != null) {
            dispatchNotificationNavigate(target)
        } else {
            pendingNotificationUrl = target
        }
    }

    override fun onResume() {
        super.onResume()
        ImagexNotificationWorker.setAppInForeground(true)
    }

    override fun onPause() {
        ImagexNotificationWorker.setAppInForeground(false)
        super.onPause()
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        activeWebViewRef?.get()?.let { scheduleAdaptiveHighRefreshRate(it) }
    }

    override fun onDestroy() {
        (getSystemService(Context.DISPLAY_SERVICE) as? DisplayManager)
            ?.unregisterDisplayListener(displayListener)
        updateExecutor.shutdownNow()
        mainHandler.removeCallbacksAndMessages(null)
        activeWebViewRef = null
        super.onDestroy()
    }

    /**
     * Schedules adaptive high refresh rate after window attach (so `display` is valid
     * on API 26-36 without crashing or silently no-oping during `onCreate`).
     */
    private fun scheduleAdaptiveHighRefreshRate(webView: WebView) {
        if (webView.isAttachedToWindow) {
            webView.post {
                if (!isFinishing && !isDestroyed && webView.isAttachedToWindow) {
                    applyAdaptiveHighRefreshRate(webView)
                }
            }
            return
        }
        val tagKey = R.id.imagex_refresh_rate_listener_attached
        if (webView.getTag(tagKey) == true) return
        webView.setTag(tagKey, true)
        webView.addOnAttachStateChangeListener(object : View.OnAttachStateChangeListener {
            override fun onViewAttachedToWindow(v: View) {
                if (!isFinishing && !isDestroyed) {
                    applyAdaptiveHighRefreshRate(webView)
                }
            }

            override fun onViewDetachedFromWindow(v: View) = Unit
        })
    }

    /**
     * Enables adaptive high refresh rate (60Hz / 90Hz / 120Hz / VRR) across Android API levels:
     * - API 35+ (Android 15+): Adaptive Refresh Rate vote via REQUESTED_FRAME_RATE_CATEGORY_HIGH.
     * - API 30-34: preferredRefreshRate matching current resolution's highest supported mode.
     * - API 26-29: preferredDisplayModeId matching current resolution's highest supported mode.
     */
    private fun applyAdaptiveHighRefreshRate(webView: WebView) {
        if (isFinishing || isDestroyed || !webView.isAttachedToWindow) return
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.VANILLA_ICE_CREAM) {
                // On Android 15+, delegate dynamic/adaptive VRR (60/90/120Hz) to ARR without locking window preferredRefreshRate.
                webView.setRequestedFrameRate(View.REQUESTED_FRAME_RATE_CATEGORY_HIGH)
                return
            }
            val currentDisplay = webView.display ?: if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                display
            } else {
                @Suppress("DEPRECATION")
                windowManager.defaultDisplay
            } ?: return
            val currentMode = currentDisplay.mode ?: return
            val bestMode = currentDisplay.supportedModes
                .filter {
                    it.physicalWidth == currentMode.physicalWidth &&
                        it.physicalHeight == currentMode.physicalHeight
                }
                .maxByOrNull { it.refreshRate }
                ?: return

            val attrs = window.attributes ?: return
            var changed = false
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                if (attrs.preferredRefreshRate != bestMode.refreshRate) {
                    attrs.preferredRefreshRate = bestMode.refreshRate
                    changed = true
                }
            } else if (attrs.preferredDisplayModeId != bestMode.modeId) {
                attrs.preferredDisplayModeId = bestMode.modeId
                changed = true
            }
            if (changed) {
                window.attributes = attrs
            }
        } catch (_: Exception) {
            // Leave system refresh-rate defaults untouched on restricted/virtual displays.
        }
    }

    private fun createJsBridge(): ImageXAndroidBridge = ImageXAndroidBridge(
        context = this,
        onStartQrScan = {
            runOnUiThread {
                val hasPermission = ContextCompat.checkSelfPermission(
                    this,
                    Manifest.permission.CAMERA
                ) == PackageManager.PERMISSION_GRANTED
                if (hasPermission) {
                    launchQrScanner()
                } else {
                    cameraPermissionLauncher.launch(Manifest.permission.CAMERA)
                }
            }
        },
        onApplyUpdate = { downloadUrl, targetVersion, mode, expectedSha256 ->
            val safeUrl = ServerUrlValidator.normalize(downloadUrl)
            if (safeUrl.isBlank()) {
                dispatchUpdateEvent("error", 0, "error", "URL de atualização inválida.", mode, targetVersion)
                return@ImageXAndroidBridge
            }
            updateExecutor.execute {
                if (mode.equals("apk", ignoreCase = true)) {
                    AndroidOtaUpdater.applyApkUpdate(
                        context = applicationContext,
                        downloadUrl = safeUrl,
                        expectedSha256 = expectedSha256,
                        onProgress = { progress, step, message ->
                            dispatchUpdateEvent("in_progress", progress, step, message, "apk", targetVersion)
                        },
                        onComplete = {
                            dispatchUpdateEvent(
                                "completed",
                                100,
                                "installing",
                                "Instalador do Android aberto.",
                                "apk",
                                targetVersion
                            )
                        },
                        onError = { message ->
                            dispatchUpdateEvent("error", 0, "error", message, "apk", targetVersion)
                        }
                    )
                } else {
                    AndroidOtaUpdater.applyZipUpdate(
                        context = applicationContext,
                        downloadUrl = safeUrl,
                        targetVersion = targetVersion,
                        expectedSha256 = expectedSha256,
                        onProgress = { progress, step, message ->
                            dispatchUpdateEvent("in_progress", progress, step, message, "zip", targetVersion)
                        },
                        onComplete = { appliedVersion ->
                            dispatchUpdateEvent(
                                "completed",
                                100,
                                "completed",
                                "Atualização aplicada! Reiniciando...",
                                "zip",
                                appliedVersion
                            )
                            mainHandler.postDelayed({
                                if (!isFinishing && !isDestroyed) {
                                    activeWebView?.clearCache(true)
                                    activeWebView?.loadUrl(APP_START_URL)
                                }
                            }, 1200L)
                        },
                        onError = { message ->
                            dispatchUpdateEvent("error", 0, "error", message, "zip", targetVersion)
                        }
                    )
                }
            }
        },
        onReloadApp = {
            runOnUiThread {
                activeWebView?.clearCache(true)
                activeWebView?.loadUrl(APP_START_URL)
            }
        },
        onPerformHaptic = { kind ->
            mainHandler.post {
                if (isFinishing || isDestroyed) return@post
                val view = activeWebViewRef?.get() ?: return@post
                if (!view.isAttachedToWindow) return@post
                val constant = when (kind) {
                    "tick" -> HapticFeedbackConstants.CLOCK_TICK
                    "confirm" -> if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                        HapticFeedbackConstants.CONFIRM
                    } else {
                        HapticFeedbackConstants.VIRTUAL_KEY
                    }
                    "gesture_end" -> if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                        HapticFeedbackConstants.GESTURE_END
                    } else {
                        HapticFeedbackConstants.CONTEXT_CLICK
                    }
                    else -> return@post
                }
                // Honor OS-level haptic preferences (never pass FLAG_IGNORE_*).
                view.performHapticFeedback(constant)
            }
        },
        onSetOverlayBackActive = { active ->
            mainHandler.post {
                if (!isFinishing && !isDestroyed) {
                    hasOverlayBack = active
                }
            }
        }
    )

    private fun launchQrScanner() {
        val options = ScanOptions().apply {
            setDesiredBarcodeFormats(ScanOptions.QR_CODE)
            setPrompt(getString(R.string.qr_scan_prompt))
            setBeepEnabled(false)
            setBarcodeImageEnabled(false)
            setOrientationLocked(false)
        }
        qrScanLauncher.launch(options)
    }

    private fun createNotificationBridge(): NotificationBridge = NotificationBridge(
        context = this,
        onRequestPermission = {
            runOnUiThread {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                    if (NotificationBridge.hasNotificationPermission(applicationContext)) {
                        dispatchCustomEvent(
                            "imagex:android-notification-permission",
                            JSONObject().apply { put("granted", true) }
                        )
                    } else {
                        notificationPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
                    }
                } else {
                    dispatchCustomEvent(
                        "imagex:android-notification-permission",
                        JSONObject().apply {
                            put("granted", NotificationBridge.hasNotificationPermission(applicationContext))
                        }
                    )
                }
            }
        }
    )

    private fun extractNotificationTargetUrl(intent: Intent?): String? {
        val raw = intent?.getStringExtra(NotificationBridge.EXTRA_TARGET_URL)?.trim().orEmpty()
        if (raw.isEmpty()) return null
        return NotificationBridge.normalizeTargetUrl(raw)
    }

    private fun flushPendingNotificationUrl() {
        val target = pendingNotificationUrl ?: return
        pendingNotificationUrl = null
        dispatchNotificationNavigate(target)
    }

    private fun dispatchNotificationNavigate(targetUrl: String) {
        val payloadLiteral = JSONObject().apply {
            put("type", "IMAGEX_NOTIFICATION_NAVIGATE")
            put("url", targetUrl)
        }.toString()
        val script = "(function(){try{window.postMessage($payloadLiteral,'*');window.dispatchEvent(new CustomEvent('imagex:notification-navigate',{detail:$payloadLiteral}));}catch(e){}})();"
        runOnUiThread {
            activeWebView?.evaluateJavascript(script, null)
        }
    }

    private fun dispatchCustomEvent(eventName: String, detailJson: JSONObject) {
        val payloadLiteral = detailJson.toString()
        val script = "(function(){try{window.dispatchEvent(new CustomEvent('$eventName',{detail:$payloadLiteral}));}catch(e){}})();"
        runOnUiThread {
            activeWebView?.evaluateJavascript(script, null)
        }
    }

    private fun dispatchQrEvent(detailJson: JSONObject) {
        dispatchCustomEvent("imagex:android-qr-scanned", detailJson)
    }

    private fun dispatchUpdateEvent(
        status: String,
        progress: Int,
        step: String,
        message: String,
        mode: String,
        version: String
    ) {
        val payload = JSONObject().apply {
            put("status", status)
            put("progress", progress)
            put("step", step)
            put("message", message)
            put("mode", mode)
            put("version", version)
        }
        dispatchCustomEvent("imagex:android-update-progress", payload)
    }

    class ImageXAndroidBridge(
        private val context: Context,
        private val onStartQrScan: () -> Unit,
        private val onApplyUpdate: (downloadUrl: String, targetVersion: String, mode: String, expectedSha256: String) -> Unit,
        private val onReloadApp: () -> Unit,
        private val onPerformHaptic: (kind: String) -> Unit,
        private val onSetOverlayBackActive: (active: Boolean) -> Unit
    ) {
        private val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        private val hapticLock = Any()
        private var lastGlobalHapticAt = 0L
        private val lastHapticByKind = mutableMapOf<String, Long>()

        @JavascriptInterface
        fun isAndroidApp(): Boolean = true

        @JavascriptInterface
        fun getServerUrl(): String {
            val saved = prefs.getString(KEY_SERVER_URL, "") ?: ""
            return ServerUrlValidator.normalize(saved)
        }

        @JavascriptInterface
        fun setServerUrl(url: String): String {
            val normalized = if (url.trim().isEmpty()) "" else ServerUrlValidator.normalize(url)
            prefs.edit().putString(KEY_SERVER_URL, normalized).apply()
            if (normalized.isNotEmpty()) {
                ImagexNotificationWorker.schedule(context.applicationContext)
            } else {
                ImagexNotificationWorker.cancel(context.applicationContext)
            }
            return normalized
        }

        @JavascriptInterface
        fun getInstalledWebVersion(): String {
            return AndroidOtaUpdater.getInstalledWebVersion(context)
        }

        @JavascriptInterface
        fun startQrScan() {
            onStartQrScan()
        }

        @JavascriptInterface
        fun applyWebUpdate(downloadUrl: String, targetVersion: String, mode: String) {
            onApplyUpdate(downloadUrl, targetVersion, mode, "")
        }

        @JavascriptInterface
        fun applyWebUpdateWithSha256(
            downloadUrl: String,
            targetVersion: String,
            mode: String,
            expectedSha256: String
        ) {
            onApplyUpdate(downloadUrl, targetVersion, mode, expectedSha256)
        }

        @JavascriptInterface
        fun reloadApp() {
            onReloadApp()
        }

        @JavascriptInterface
        fun markBootHealthy() {
            AndroidOtaUpdater.markBootHealthy(context.applicationContext)
        }

        @JavascriptInterface
        fun performHaptic(kind: String?) {
            val normalized = kind?.trim()?.lowercase(Locale.ROOT) ?: return
            val minKindIntervalMs = when (normalized) {
                "tick" -> 55L
                "confirm" -> 80L
                "gesture_end" -> 65L
                else -> return
            }
            val now = SystemClock.elapsedRealtime()
            val allowed = synchronized(hapticLock) {
                if (now - lastGlobalHapticAt < 25L) {
                    false
                } else {
                    val prevKind = lastHapticByKind[normalized] ?: 0L
                    if (now - prevKind < minKindIntervalMs) {
                        false
                    } else {
                        lastGlobalHapticAt = now
                        lastHapticByKind[normalized] = now
                        true
                    }
                }
            }
            if (allowed) {
                onPerformHaptic(normalized)
            }
        }

        @JavascriptInterface
        fun setOverlayBackActive(active: Boolean) {
            onSetOverlayBackActive(active)
        }
    }
}

private fun mimeTypeForPath(path: String): String {
    val ext = path.substringAfterLast('.', "").lowercase(Locale.ROOT)
    return when (ext) {
        "html", "htm" -> "text/html"
        "js", "mjs", "cjs" -> "application/javascript"
        "css" -> "text/css"
        "json" -> "application/json"
        "webmanifest" -> "application/manifest+json"
        "svg" -> "image/svg+xml"
        "png" -> "image/png"
        "jpg", "jpeg" -> "image/jpeg"
        "webp" -> "image/webp"
        "gif" -> "image/gif"
        "ico" -> "image/x-icon"
        "woff" -> "font/woff"
        "woff2" -> "font/woff2"
        "ttf" -> "font/ttf"
        "otf" -> "font/otf"
        "wasm" -> "application/wasm"
        "mp3" -> "audio/mpeg"
        "m4a", "mp4" -> "video/mp4"
        "webm" -> "video/webm"
        "ogg" -> "audio/ogg"
        "txt", "map" -> "text/plain"
        else -> "application/octet-stream"
    }
}

private fun openAssetOrOtaStream(context: Context, rawPath: String): Pair<String, InputStream>? {
    val trimmed = rawPath.trimStart('/')
    val cleanPath = if (trimmed.isEmpty() || trimmed == "/") "index.html" else trimmed
    if (cleanPath.contains("..")) return null

    // 1. Check OTA web directory if newer than APK embedded bundle.
    val otaDir = AndroidOtaUpdater.resolveActiveWebDir(context)
    if (otaDir != null) {
        val candidate = File(otaDir, cleanPath)
        val canonicalRoot = otaDir.canonicalPath + File.separator
        if (candidate.exists() && candidate.isFile && candidate.canonicalPath.startsWith(canonicalRoot)) {
            return cleanPath to FileInputStream(candidate)
        }
    }

    // 2. Fallback to embedded APK assets/web/.
    return try {
        val assetPath = "web/$cleanPath"
        cleanPath to context.assets.open(assetPath)
    } catch (_: Exception) {
        null
    }
}

@SuppressLint("SetJavaScriptEnabled")
@Composable
fun EmbeddedAppShell(
    hasOverlayBack: Boolean,
    onWebViewReady: (WebView) -> Unit,
    onWebViewDisposed: () -> Unit,
    onPageFinished: () -> Unit,
    onOpenFilePicker: (ValueCallback<Array<Uri>>) -> Unit,
    bridge: MainActivity.ImageXAndroidBridge,
    notificationBridge: NotificationBridge
) {
    var webViewRef by remember { mutableStateOf<WebView?>(null) }
    var canGoBack by remember { mutableStateOf(false) }

    BackHandler(enabled = hasOverlayBack || canGoBack) {
        val view = webViewRef
        if (hasOverlayBack && view != null) {
            view.evaluateJavascript(
                "(function(){try{return window.__imagexHandleBack?window.__imagexHandleBack():false;}catch(e){return false;}})();"
            ) { result ->
                if (view !== webViewRef) return@evaluateJavascript
                if (result != "true") {
                    if (view.canGoBack()) {
                        view.goBack()
                    } else {
                        canGoBack = false
                        (view.context as? ComponentActivity)?.moveTaskToBack(true)
                    }
                }
            }
            return@BackHandler
        }
        if (view?.canGoBack() == true) {
            view.goBack()
        } else {
            canGoBack = false
        }
    }

    DisposableEffect(Unit) {
        onDispose {
            webViewRef?.let { view ->
                try {
                    view.stopLoading()
                    view.removeJavascriptInterface("ImageXAndroidBridge")
                    view.removeJavascriptInterface("ImageXAndroidNotifications")
                    (view.parent as? ViewGroup)?.removeView(view)
                } catch (_: Exception) {
                    // Safe teardown guard
                }
                view.destroy()
            }
            webViewRef = null
            onWebViewDisposed()
        }
    }

    Box(
        modifier = Modifier
            .fillMaxSize()
            .statusBarsPadding()
            .navigationBarsPadding()
            .imePadding()
    ) {
        AndroidView(
            modifier = Modifier.fillMaxSize(),
            factory = { ctx ->
                val assetLoader = WebViewAssetLoader.Builder()
                    .setDomain("appassets.androidplatform.net")
                    .addPathHandler("/") { path ->
                        val resolved = openAssetOrOtaStream(ctx, path)
                            ?: if (!path.substringAfterLast('/').contains('.')) {
                                openAssetOrOtaStream(ctx, "index.html")
                            } else {
                                null
                            }

                        if (resolved != null) {
                            val (resolvedPath, stream) = resolved
                            val mime = mimeTypeForPath(resolvedPath)
                            val encoding = if (
                                mime.startsWith("text/") ||
                                mime == "application/javascript" ||
                                mime == "application/json" ||
                                mime == "application/manifest+json" ||
                                mime == "image/svg+xml"
                            ) {
                                "utf-8"
                            } else {
                                null
                            }
                            WebResourceResponse(mime, encoding, stream)
                        } else {
                            WebResourceResponse(
                                "text/plain",
                                "utf-8",
                                404,
                                "Not Found",
                                emptyMap(),
                                ByteArrayInputStream(ByteArray(0))
                            )
                        }
                    }
                    .build()

                WebView(ctx).apply {
                    overScrollMode = View.OVER_SCROLL_NEVER
                    layoutParams = ViewGroup.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT,
                        ViewGroup.LayoutParams.MATCH_PARENT
                    )

                    settings.apply {
                        javaScriptEnabled = true
                        domStorageEnabled = true
                        @Suppress("DEPRECATION")
                        databaseEnabled = true
                        mediaPlaybackRequiresUserGesture = false
                        loadWithOverviewMode = true
                        useWideViewPort = true
                        setSupportZoom(false)
                        allowFileAccess = true
                        cacheMode = WebSettings.LOAD_DEFAULT
                        mixedContentMode = WebSettings.MIXED_CONTENT_ALWAYS_ALLOW
                    }

                    // Register synchronous JS bridges BEFORE loading index.html so React sees them immediately.
                    addJavascriptInterface(bridge, "ImageXAndroidBridge")
                    addJavascriptInterface(notificationBridge, "ImageXAndroidNotifications")

                    webViewClient = object : WebViewClient() {
                        override fun shouldInterceptRequest(
                            view: WebView?,
                            request: WebResourceRequest?
                        ): WebResourceResponse? {
                            val uri = request?.url ?: return null
                            if (uri.scheme == "https" && uri.host == "appassets.androidplatform.net") {
                                // Never intercept /api/* as static assets — let the network/fetch interceptor handle it.
                                if (uri.path?.startsWith("/api/") == true || uri.path == "/api") {
                                    return null
                                }
                                return assetLoader.shouldInterceptRequest(uri)
                            }
                            return null
                        }

                        override fun onPageFinished(view: WebView?, url: String?) {
                            super.onPageFinished(view, url)
                            view?.evaluateJavascript("window.__IMAGEX_ANDROID_APP__ = true;", null)
                            canGoBack = view?.canGoBack() == true
                            onPageFinished()
                        }

                        override fun doUpdateVisitedHistory(
                            view: WebView?,
                            url: String?,
                            isReload: Boolean
                        ) {
                            super.doUpdateVisitedHistory(view, url, isReload)
                            canGoBack = view?.canGoBack() == true
                        }
                    }

                    webChromeClient = object : WebChromeClient() {
                        override fun onShowFileChooser(
                            webView: WebView?,
                            filePathCallback: ValueCallback<Array<Uri>>?,
                            fileChooserParams: FileChooserParams?
                        ): Boolean {
                            filePathCallback?.let { onOpenFilePicker(it) }
                            return true
                        }
                    }

                    loadUrl(MainActivity.APP_START_URL)
                    webViewRef = this
                    onWebViewReady(this)
                }
            },
            update = { view ->
                if (webViewRef !== view) {
                    webViewRef = view
                    onWebViewReady(view)
                }
            }
        )
    }
}
