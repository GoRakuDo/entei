package org.gorakudo.entei.modules.ankidroid

/**
 * Pure matcher for Entei's two Discord OAuth redirect shapes.
 *
 * The https App Link (`https://entei.gorakudo.org/oauth/callback`) and the
 * `entei://oauth/callback` fallback deep link are different paths on different
 * hosts — sharing one `"/callback"` constant used to reject every real https
 * callback silently. Kept free of `android.net.Uri` so it is directly testable
 * on the JVM.
 */
internal object OAuthCallbackUri {
    /** Host of the https App Link redirect URI registered on Discord. */
    const val HTTPS_HOST = "entei.gorakudo.org"

    /** Path of the https App Link redirect URI registered on Discord. */
    const val HTTPS_PATH = "/oauth/callback"

    /** Host of the `entei://oauth/callback` fallback deep link. */
    const val FALLBACK_HOST = "oauth"

    /** Path of the `entei://oauth/callback` fallback deep link. */
    const val FALLBACK_PATH = "/callback"

    /** True only for Entei's https App Link or the `entei://oauth/callback` fallback. */
    fun matches(scheme: String?, host: String?, path: String?): Boolean {
        val normalizedScheme = scheme?.lowercase() ?: return false
        val normalizedHost = host?.lowercase() ?: return false
        val normalizedPath = path?.lowercase()?.trimEnd('/') ?: return false
        if (normalizedScheme == "https") {
            return normalizedHost == HTTPS_HOST && normalizedPath == HTTPS_PATH
        }
        if (normalizedScheme == "entei") {
            return normalizedHost == FALLBACK_HOST && normalizedPath == FALLBACK_PATH
        }
        return false
    }
}
