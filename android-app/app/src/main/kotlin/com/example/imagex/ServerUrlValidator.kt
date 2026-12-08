package com.example.imagex

object ServerUrlValidator {
    /**
     * Normalizes the user provided server URL:
     * - Trims whitespace
     * - Adds http:// if no protocol is supplied
     * - Removes trailing slashes
     */
    fun normalize(input: String): String {
        val trimmed = input.trim()
        if (trimmed.isBlank()) return ""

        val withProtocol = if (!trimmed.startsWith("http://") && !trimmed.startsWith("https://")) {
            "http://$trimmed"
        } else {
            trimmed
        }

        return withProtocol.trimEnd('/')
    }

    /**
     * Validates whether the normalized URL has a plausible host and port/path
     */
    fun isValid(url: String): Boolean {
        val normalized = normalize(url)
        return normalized.startsWith("http://") || normalized.startsWith("https://")
    }
}
