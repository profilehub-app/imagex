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
        assertEquals("http://192.168.1.15:8100", ServerUrlValidator.normalize("http://192.168.1.15:8100/"))
    }

    @Test
    fun normalize_preservesHttps() {
        assertEquals("https://tunnel.trycloudflare.com", ServerUrlValidator.normalize("https://tunnel.trycloudflare.com/"))
    }

    @Test
    fun normalize_handlesEmpty() {
        assertEquals("", ServerUrlValidator.normalize("   "))
    }

    @Test
    fun isValid_validatesCorrectly() {
        assertTrue(ServerUrlValidator.isValid("192.168.1.15:8100"))
        assertTrue(ServerUrlValidator.isValid("https://secure-tunnel.domain.com"))
        assertFalse(ServerUrlValidator.isValid("   "))
    }
}
