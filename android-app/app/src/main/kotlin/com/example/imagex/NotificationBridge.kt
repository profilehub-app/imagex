package com.example.imagex

import android.Manifest
import android.annotation.SuppressLint
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.webkit.JavascriptInterface
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import java.util.Locale

class NotificationBridge(
    private val context: Context,
    private val onRequestPermission: () -> Unit,
    private val onServerUrlChanged: (String) -> Unit = {}
) {
    companion object {
        const val CHANNEL_CREATORS = "imagex_creators"
        const val CHANNEL_MUSIC = "imagex_music"
        const val CHANNEL_DOWNLOADS = "imagex_downloads"
        const val CHANNEL_SYSTEM = "imagex_system"
        const val EXTRA_TARGET_URL = "imagex_target_url"
        private const val PREFS_NAME = "imagex_prefs"
        private const val KEY_SERVER_URL = "server_url"

        fun ensureChannels(context: Context) {
            val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
                ?: return

            val channels = listOf(
                NotificationChannel(
                    CHANNEL_CREATORS,
                    "Creators & Timeline",
                    NotificationManager.IMPORTANCE_DEFAULT
                ).apply {
                    description = "New posts and updates from watched creators"
                },
                NotificationChannel(
                    CHANNEL_MUSIC,
                    "Music & Podcasts",
                    NotificationManager.IMPORTANCE_DEFAULT
                ).apply {
                    description = "New music releases, podcast episodes, and playlist imports"
                },
                NotificationChannel(
                    CHANNEL_DOWNLOADS,
                    "Downloads & Offline",
                    NotificationManager.IMPORTANCE_DEFAULT
                ).apply {
                    description = "Completed downloads, gallery saves, and offline transfers"
                },
                NotificationChannel(
                    CHANNEL_SYSTEM,
                    "System & Updates",
                    NotificationManager.IMPORTANCE_DEFAULT
                ).apply {
                    description = "App updates, announcements, and server alerts"
                }
            )
            manager.createNotificationChannels(channels)
        }

        fun resolveChannelId(category: String?): String {
            return when (category?.trim()?.lowercase(Locale.ROOT)) {
                "creator", "creators", "timeline" -> CHANNEL_CREATORS
                "music", "podcast", "podcasts" -> CHANNEL_MUSIC
                "download", "downloads", "local" -> CHANNEL_DOWNLOADS
                else -> CHANNEL_SYSTEM
            }
        }

        fun normalizeTargetUrl(rawUrl: String?): String {
            val trimmed = rawUrl?.trim().orEmpty()
            if (trimmed.isEmpty()) return "/#/"
            if (trimmed.startsWith("#/")) return "/$trimmed"
            if (trimmed.startsWith("/")) return trimmed
            return "/#/"
        }

        fun hasNotificationPermission(context: Context): Boolean {
            return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                ContextCompat.checkSelfPermission(
                    context,
                    Manifest.permission.POST_NOTIFICATIONS
                ) == PackageManager.PERMISSION_GRANTED
            } else {
                NotificationManagerCompat.from(context).areNotificationsEnabled()
            }
        }

        @SuppressLint("MissingPermission")
        fun postNotification(
            context: Context,
            title: String?,
            body: String?,
            category: String? = null,
            tag: String? = null,
            targetUrl: String? = null
        ): Boolean {
            ensureChannels(context)
            if (!hasNotificationPermission(context)) {
                return false
            }

            val safeTitle = title?.trim().takeUnless { it.isNullOrEmpty() } ?: "ImageX"
            val safeBody = body?.trim().orEmpty()
            val channelId = resolveChannelId(category)
            val safeTag = tag?.trim().takeUnless { it.isNullOrEmpty() }
                ?: "imagex-${channelId}-${(safeTitle + safeBody).hashCode()}"
            val normalizedUrl = normalizeTargetUrl(targetUrl)
            val notificationId = safeTag.hashCode()

            val launchIntent = Intent(context, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
                putExtra(EXTRA_TARGET_URL, normalizedUrl)
            }
            val pendingIntent = PendingIntent.getActivity(
                context,
                notificationId,
                launchIntent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )

            val notification = NotificationCompat.Builder(context, channelId)
                .setSmallIcon(R.mipmap.ic_launcher)
                .setContentTitle(safeTitle)
                .setContentText(safeBody)
                .setStyle(NotificationCompat.BigTextStyle().bigText(safeBody))
                .setPriority(NotificationCompat.PRIORITY_DEFAULT)
                .setAutoCancel(true)
                .setContentIntent(pendingIntent)
                .build()

            return try {
                NotificationManagerCompat.from(context).notify(safeTag, notificationId, notification)
                true
            } catch (_: SecurityException) {
                false
            } catch (_: Exception) {
                false
            }
        }
    }

    private val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    init {
        ensureChannels(context.applicationContext)
    }

    @JavascriptInterface
    fun showNotification(
        title: String?,
        body: String?,
        category: String?,
        tag: String?,
        targetUrl: String?
    ): Boolean {
        return postNotification(
            context = context.applicationContext,
            title = title,
            body = body,
            category = category,
            tag = tag,
            targetUrl = targetUrl
        )
    }

    @JavascriptInterface
    fun hasPermission(): Boolean {
        return hasNotificationPermission(context.applicationContext)
    }

    @JavascriptInterface
    fun requestPermission() {
        onRequestPermission()
    }

    @JavascriptInterface
    fun setServerUrl(url: String?): String {
        val raw = url?.trim().orEmpty()
        val normalized = if (raw.isEmpty()) "" else ServerUrlValidator.normalize(raw)
        prefs.edit().putString(KEY_SERVER_URL, normalized).apply()
        if (normalized.isNotEmpty()) {
            ImagexNotificationWorker.schedule(context.applicationContext)
        } else {
            ImagexNotificationWorker.cancel(context.applicationContext)
        }
        onServerUrlChanged(normalized)
        return normalized
    }
}
