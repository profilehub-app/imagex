package com.example.imagex

import java.net.URI

object ServerUrlValidator {
    private val embeddedHttpUrlRegex = Regex("""https?://[^\s"'<>]+""", RegexOption.IGNORE_CASE)

    /**
     * Normalizes a user-provided server URL or QR Code payload:
     * - Trims whitespace and returns "" when blank (used to clear/disconnect).
     * - Extracts the first http/https URL if wrapped inside QR text/payload.
     * - Adds http:// when no protocol is supplied and the input looks like a host/IP.
     * - Removes trailing slashes.
     * - Returns "" for invalid URLs or unsupported schemes.
     */
    fun normalize(input: String): String {
        val trimmed = input.trim()
        if (trimmed.isBlank()) return ""

        val embedded = embeddedHttpUrlRegex.find(trimmed)?.value
        val candidate = embedded ?: trimmed

        // Reject explicit non-http(s) schemes like javascript:, file:, ftp:, data:
        val schemeMatch = Regex("""^([a-zA-Z][a-zA-Z0-9+.\-]*):""").find(candidate)
        val hasProtocol = candidate.startsWith("http://", ignoreCase = true) ||
            candidate.startsWith("https://", ignoreCase = true)
        if (schemeMatch != null && !hasProtocol) {
            val possibleHostPort = Regex("""^[a-zA-Z0-9.\-]+:\d+(?:/.*)?$""").matches(candidate)
            if (!possibleHostPort) return ""
        }

        val withProtocol = if (hasProtocol) candidate else "http://$candidate"
        val cleaned = withProtocol.trimEnd('/')

        return try {
            val uri = URI(cleaned)
            val scheme = uri.scheme?.lowercase() ?: return ""
            if (scheme != "http" && scheme != "https") return ""
            val host = uri.host ?: return ""
            if (host.isBlank() || host.contains(' ')) return ""
            cleaned
        } catch (_: Exception) {
            ""
        }
    }

    /**
     * Validates whether the normalized URL has an http/https scheme and a non-empty host.
     */
    fun isValid(url: String): Boolean = normalize(url).isNotBlank()
}
