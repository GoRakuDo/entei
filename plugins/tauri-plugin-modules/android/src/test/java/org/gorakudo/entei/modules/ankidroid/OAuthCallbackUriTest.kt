package org.gorakudo.entei.modules.ankidroid

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class OAuthCallbackUriTest {
    @Test
    fun acceptsTheHttpsAppLinkCallback() {
        assertTrue(
            OAuthCallbackUri.matches(
                "https",
                "entei.gorakudo.org",
                "/oauth/callback",
            )
        )
    }

    @Test
    fun acceptsTheHttpsCallbackWithATrailingSlashAndMixedCase() {
        assertTrue(
            OAuthCallbackUri.matches(
                "HTTPS",
                "Entei.GoRakudo.org",
                "/oauth/callback/",
            )
        )
        assertTrue(
            OAuthCallbackUri.matches(
                "https",
                "entei.gorakudo.org",
                "/OAUTH/CALLBACK",
            )
        )
        assertTrue(OAuthCallbackUri.matches("entei", "oauth", "/CALLBACK/"))
    }

    @Test
    fun acceptsTheCustomSchemeFallbackCallback() {
        assertTrue(OAuthCallbackUri.matches("entei", "oauth", "/callback"))
        assertTrue(OAuthCallbackUri.matches("entei", "oauth", "/callback/"))
    }

    @Test
    fun rejectsUnrelatedPathsHostsAndSchemes() {
        assertFalse(OAuthCallbackUri.matches("https", "entei.gorakudo.org", "/callback"))
        assertFalse(OAuthCallbackUri.matches("https", "evil.example", "/oauth/callback"))
        assertFalse(OAuthCallbackUri.matches("http", "entei.gorakudo.org", "/oauth/callback"))
        assertFalse(OAuthCallbackUri.matches("entei", "oauth", "/oauth/callback"))
        assertFalse(OAuthCallbackUri.matches("entei", "other", "/callback"))
        assertFalse(OAuthCallbackUri.matches("https", "entei.gorakudo.org", "/other"))
        assertFalse(OAuthCallbackUri.matches(null, "entei.gorakudo.org", "/oauth/callback"))
        assertFalse(OAuthCallbackUri.matches("https", null, "/oauth/callback"))
        assertFalse(OAuthCallbackUri.matches("https", "entei.gorakudo.org", null))
    }
}
