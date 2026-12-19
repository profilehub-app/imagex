package com.example.imagex

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ServerUrlValidatorTest {

    @Test
    fun normalize_addsHttpWhenMissing() {
        assertEquals("http://192.168.1.15:8100", ServerUrlValidator.normalize("192.168.1.15:8100"))
    }

    @Test
    fun normalize_removesTrailingSlash() {
        assertEquals("http://192.168.1.15:8100", ServerUrlValidator.normalize("http://192.168.1.15:8100///"))
    }

    @Test
    fun normalize_preservesHttpsTailscaleAndCloudflare() {
        assertEquals(
            "https://my-pc.tail12345.ts.net",
            ServerUrlValidator.normalize("https://my-pc.tail12345.ts.net/")
        )
        assertEquals(
            "https://tunnel.trycloudflare.com",
            ServerUrlValidator.normalize("https://tunnel.trycloudflare.com/")
        )
    }

    @Test
    fun normalize_extractsUrlFromQrPayload() {
        assertEquals(
            "https://my-pc.tail12345.ts.net:8443",
            ServerUrlValidator.normalize("IMAGEX Server: https://my-pc.tail12345.ts.net:8443/")
        )
        assertEquals(
            "http://192.168.0.42:8100",
            ServerUrlValidator.normalize("{\"url\":\"http://192.168.0.42:8100/\"}")
        )
    }

    @Test
    fun normalize_handlesEmptyAndInvalid() {
        assertEquals("", ServerUrlValidator.normalize(""))
        assertEquals("", ServerUrlValidator.normalize("   "))
        assertEquals("", ServerUrlValidator.normalize("javascript:alert(1)"))
        assertEquals("", ServerUrlValidator.normalize("file:///etc/passwd"))
        assertEquals("", ServerUrlValidator.normalize("not a valid url"))
    }

    @Test
    fun isValid_validatesCorrectly() {
        assertTrue(ServerUrlValidator.isValid("192.168.1.15:8100"))
        assertTrue(ServerUrlValidator.isValid("https://secure-tunnel.domain.com"))
        assertTrue(ServerUrlValidator.isValid("http://192.168.1.15:8100"))
        assertFalse(ServerUrlValidator.isValid("   "))
        assertFalse(ServerUrlValidator.isValid("javascript:alert(1)"))
    }

    @Test
    fun versionCompare_detectsNewerSemver() {
        assertTrue(AndroidOtaUpdater.isNewerVersion("6.5.0", "6.4.0"))
        assertTrue(AndroidOtaUpdater.isNewerVersion("v6.4.1", "6.4.0"))
        assertTrue(AndroidOtaUpdater.isNewerVersion("7.0.0", "6.9.9"))
        assertFalse(AndroidOtaUpdater.isNewerVersion("6.4.0", "6.4.0"))
        assertFalse(AndroidOtaUpdater.isNewerVersion("6.3.9", "6.4.0"))
    }

    @Test
    fun sha256Verification_validatesHashesCorrectly() {
        val sample = "a".repeat(64)
        val upperWithPrefix = "sha256:" + "A".repeat(64)
        val wrong = "b".repeat(64)

        assertEquals(sample, AndroidOtaUpdater.normalizeSha256(upperWithPrefix))
        assertEquals("", AndroidOtaUpdater.normalizeSha256("not-a-hash"))
        assertTrue(AndroidOtaUpdater.verifySha256(sample, upperWithPrefix))
        assertTrue(AndroidOtaUpdater.verifySha256(sample, ""))
        assertFalse(AndroidOtaUpdater.verifySha256(sample, wrong))
    }
}
