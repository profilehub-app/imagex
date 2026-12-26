package com.example.imagex

import android.app.AlarmManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.SystemClock
import java.io.BufferedReader
import java.io.InputStreamReader
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import org.json.JSONArray
import org.json.JSONObject

/**
 * Lightweight background notification poller using standard Android AlarmManager +
 * BroadcastReceiver (zero extra Gradle dependencies). Polls `/api/notifications/feed`
 * against the saved `server_url` while the app is backgrounded and posts unseen
 * notifications natively through [NotificationBridge].
 */
class ImagexNotificationWorker : BroadcastReceiver() {

    companion object {
        const val ACTION_POLL_FEED = "com.example.imagex.ACTION_POLL_NOTIFICATIONS"
        private const val REQUEST_CODE_POLL = 4107
        private const val DEFAULT_INTERVAL_MS = AlarmManager.INTERVAL_FIFTEEN_MINUTES
        private const val APP_PREFS_NAME = "imagex_prefs"
        private const val KEY_SERVER_URL = "server_url"
        private const val WORKER_PREFS_NAME = "imagex_notif_worker_prefs"
        private const val KEY_INITIALIZED = "seen_initialized"
        private const val KEY_SEEN_IDS = "seen_ids_json"
        private const val MAX_SEEN_IDS = 200
        private const val HTTP_TIMEOUT_MS = 6000

        private val appInForeground = AtomicBoolean(false)
        private val pollExecutor = Executors.newSingleThreadExecutor()

        fun setAppInForeground(inForeground: Boolean) {
            appInForeground.set(inForeground)
        }

        fun schedule(context: Context, intervalMs: Long = DEFAULT_INTERVAL_MS) {
            val appCtx = context.applicationContext
            val serverUrl = readSavedServerUrl(appCtx)
            if (serverUrl.isEmpty()) {
                cancel(appCtx)
                return
            }
            val alarmManager = appCtx.getSystemService(Context.ALARM_SERVICE) as? AlarmManager
                ?: return
            val safeInterval = intervalMs.coerceAtLeast(60_000L)
            val triggerAt = SystemClock.elapsedRealtime() + safeInterval
            alarmManager.setInexactRepeating(
                AlarmManager.ELAPSED_REALTIME_WAKEUP,
                triggerAt,
                safeInterval,
                buildPollPendingIntent(appCtx)
            )
        }

        fun cancel(context: Context) {
            val appCtx = context.applicationContext
            val alarmManager = appCtx.getSystemService(Context.ALARM_SERVICE) as? AlarmManager
                ?: return
            alarmManager.cancel(buildPollPendingIntent(appCtx))
        }

        fun pollOnceAsync(context: Context) {
            val appCtx = context.applicationContext
            pollExecutor.execute {
                pollFeed(appCtx)
            }
        }

        private fun buildPollPendingIntent(context: Context): PendingIntent {
            val intent = Intent(context, ImagexNotificationWorker::class.java).apply {
                action = ACTION_POLL_FEED
            }
            return PendingIntent.getBroadcast(
                context,
                REQUEST_CODE_POLL,
                intent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )
        }

        private fun readSavedServerUrl(context: Context): String {
            val prefs = context.getSharedPreferences(APP_PREFS_NAME, Context.MODE_PRIVATE)
            val raw = prefs.getString(KEY_SERVER_URL, "").orEmpty()
            return ServerUrlValidator.normalize(raw)
        }

        private fun resolveOpenKind(contentKind: String?): String {
            return when (contentKind?.trim()?.lowercase()) {
                "video", "short" -> "video"
                "album", "photo", "gif", "pin" -> "album"
                "forum_thread", "forum_post" -> "forum_thread"
                else -> "profile"
            }
        }

        private fun isHttpUrl(raw: String): Boolean {
            return raw.startsWith("http://", ignoreCase = true) || raw.startsWith("https://", ignoreCase = true)
        }

        private fun buildTargetUrl(item: JSONObject, discreetLockScreen: Boolean = false): String {
            if (discreetLockScreen) {
                return "/#/timeline-preview"
            }
            val settingsSection = item.optString("settingsSection", "").trim()
            if (settingsSection.isNotEmpty()) {
                return "/#/settings?section=${Uri.encode(settingsSection)}"
            }
            val musicRoute = item.optString("musicRoute", "").trim()
            if (musicRoute.isNotEmpty()) {
                return if (musicRoute.startsWith("/#/") || musicRoute.startsWith("#/")) {
                    NotificationBridge.normalizeTargetUrl(musicRoute)
                } else {
                    "/#/music-lab?${musicRoute.trimStart('?')}"
                }
            }
            val watchUrl = item.optString("watchUrl", "").trim()
                .ifEmpty { item.optString("actionUrl", "").trim() }
            val creatorUrl = item.optString("creatorUrl", "").trim()
            if (isHttpUrl(watchUrl)) {
                val openKind = resolveOpenKind(item.optString("contentKind", ""))
                val params = mutableListOf(
                    "open=${Uri.encode(openKind)}",
                    "url=${Uri.encode(watchUrl)}"
                )
                if (isHttpUrl(creatorUrl)) {
                    params.add("creator=${Uri.encode(creatorUrl)}")
                }
                val itemTitle = item.optString("itemTitle", "").trim()
                    .ifEmpty { item.optString("title", "").trim() }
                if (itemTitle.isNotEmpty()) {
                    params.add("title=${Uri.encode(itemTitle)}")
                }
                val sourceId = item.optString("sourceId", "").trim()
                if (sourceId.isNotEmpty()) {
                    params.add("source=${Uri.encode(sourceId)}")
                }
                return "/#/timeline-preview?${params.joinToString("&")}"
            }
            if (isHttpUrl(creatorUrl)) {
                return "/#/timeline-preview?open=profile&url=${Uri.encode(creatorUrl)}"
            }
            val linkViewId = item.optString("linkViewId", "").trim()
            if (linkViewId.isNotEmpty()) {
                return "/#/$linkViewId"
            }
            return "/#/"
        }

        private fun fetchDiscreetLockScreen(serverUrl: String): Boolean {
            var connection: HttpURLConnection? = null
            return try {
                connection = (URL("$serverUrl/api/notifications/config").openConnection() as? HttpURLConnection)
                    ?: return false
                connection.requestMethod = "GET"
                connection.connectTimeout = HTTP_TIMEOUT_MS
                connection.readTimeout = HTTP_TIMEOUT_MS
                connection.setRequestProperty("Accept", "application/json")

                val status = connection.responseCode
                if (status == HttpURLConnection.HTTP_NOT_FOUND) return false
                if (status !in 200..299) return true

                val body = BufferedReader(InputStreamReader(connection.inputStream, Charsets.UTF_8)).use {
                    it.readText()
                }
                JSONObject(body).optBoolean("discreetLockScreen", false)
            } catch (_: Exception) {
                true
            } finally {
                try {
                    connection?.disconnect()
                } catch (_: Exception) {
                    // Ignore disconnect errors.
                }
            }
        }

        internal fun pollFeed(context: Context) {
            if (appInForeground.get()) return
            if (!NotificationBridge.hasNotificationPermission(context)) return

            val serverUrl = readSavedServerUrl(context)
            if (serverUrl.isEmpty()) return

            val endpoint = "$serverUrl/api/notifications/feed"
            var connection: HttpURLConnection? = null
            try {
                connection = (URL(endpoint).openConnection() as? HttpURLConnection) ?: return
                connection.requestMethod = "GET"
                connection.connectTimeout = HTTP_TIMEOUT_MS
                connection.readTimeout = HTTP_TIMEOUT_MS
                connection.setRequestProperty("Accept", "application/json")

                val status = connection.responseCode
                if (status !in 200..299) return

                val body = BufferedReader(InputStreamReader(connection.inputStream, Charsets.UTF_8)).use {
                    it.readText()
                }
                val root = JSONObject(body)
                val items = root.optJSONArray("notifications") ?: return
                val discreetLockScreen = fetchDiscreetLockScreen(serverUrl)
                processFeedItems(context, items, discreetLockScreen)
            } catch (_: Exception) {
                // Network may be unreachable on LAN/Tailscale while device sleeps; retry on next alarm.
            } finally {
                try {
                    connection?.disconnect()
                } catch (_: Exception) {
                    // Ignore disconnect errors.
                }
            }
        }

        private fun processFeedItems(
            context: Context,
            items: JSONArray,
            discreetLockScreen: Boolean = false
        ) {
            val workerPrefs = context.getSharedPreferences(WORKER_PREFS_NAME, Context.MODE_PRIVATE)
            val initialized = workerPrefs.getBoolean(KEY_INITIALIZED, false)
            val seenOrdered = loadSeenIds(workerPrefs.getString(KEY_SEEN_IDS, "[]"))
            val seenSet = seenOrdered.toMutableSet()

            val unseenItems = mutableListOf<JSONObject>()
            for (i in 0 until items.length()) {
                val item = items.optJSONObject(i) ?: continue
                val id = item.optString("id", "").trim()
                if (id.isEmpty()) continue
                if (seenSet.add(id)) {
                    seenOrdered.add(0, id)
                    if (initialized && !item.optBoolean("isRead", false) && !item.optBoolean("silent", false)) {
                        unseenItems.add(item)
                    }
                }
            }

            val trimmedSeen = seenOrdered.take(MAX_SEEN_IDS)
            val outArray = JSONArray()
            for (id in trimmedSeen) {
                outArray.put(id)
            }
            workerPrefs.edit()
                .putBoolean(KEY_INITIALIZED, true)
                .putString(KEY_SEEN_IDS, outArray.toString())
                .apply()

            // Post oldest-first so the newest notification sits on top of the shade.
            for (item in unseenItems.asReversed()) {
                val id = item.optString("id", "").trim()
                val title = if (discreetLockScreen) "ImageX" else item.optString("title", "ImageX")
                val message = if (discreetLockScreen) "New update available" else item.optString("message", "")
                val category = item.optString("category", "system")
                val tag = item.optString("tag", "").trim().ifEmpty { "imagex-$id" }
                val targetUrl = buildTargetUrl(item, discreetLockScreen)
                NotificationBridge.postNotification(
                    context = context,
                    title = title,
                    body = message,
                    category = category,
                    tag = tag,
                    targetUrl = targetUrl
                )
            }
        }

        private fun loadSeenIds(rawJson: String?): MutableList<String> {
            val result = mutableListOf<String>()
            if (rawJson.isNullOrBlank()) return result
            try {
                val arr = JSONArray(rawJson)
                for (i in 0 until arr.length()) {
                    val id = arr.optString(i, "").trim()
                    if (id.isNotEmpty()) result.add(id)
                }
            } catch (_: Exception) {
                // Reset malformed state safely.
            }
            return result
        }
    }

    override fun onReceive(context: Context, intent: Intent?) {
        val appCtx = context.applicationContext
        when (intent?.action) {
            Intent.ACTION_BOOT_COMPLETED -> {
                schedule(appCtx)
            }
            else -> {
                val pendingResult = goAsync()
                pollExecutor.execute {
                    try {
                        pollFeed(appCtx)
                    } finally {
                        pendingResult.finish()
                    }
                }
            }
        }
    }
}
