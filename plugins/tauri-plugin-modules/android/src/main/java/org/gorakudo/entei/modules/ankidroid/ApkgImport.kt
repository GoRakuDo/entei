package org.gorakudo.entei.modules.ankidroid

import android.content.Context
import android.content.Intent
import android.net.Uri
import androidx.core.content.FileProvider
import com.ichi2.anki.api.AddContentApi
import java.io.File

/**
 * Hands a downloaded `.apkg` package to AnkiDroid's import screen.
 *
 * The ContentProvider route does not cover packages: `FlashCardsContract` can
 * insert notes and media, but importing a note-type `.apkg` is AnkiDroid's own
 * collection operation. So the package reaches it exactly the way a tapped file
 * does — an `ACTION_VIEW` intent carrying a `content://` URI — and AnkiDroid
 * shows its confirmation dialog from there. The import stays the user's
 * decision; this class only makes the file reachable.
 *
 * Under Android 11+ scoped storage the file cannot be handed over as a `file://`
 * URI (`FileUriExposedException`): it is published through the module's own
 * [AnkiFileProvider] and the read grant travels on the intent
 * (`FLAG_GRANT_READ_URI_PERMISSION`), so nothing survives the hand-off.
 *
 * The provider's path list (`res/xml/anki_file_provider_paths.xml`) exposes only
 * `cache/anki_media/` and `cache/apkg_cache/`, so a package outside the cache
 * subtree fails here rather than leaking a wider filesystem view.
 */
class ApkgImport(private val context: Context) {

    /**
     * Open [path] in AnkiDroid.
     *
     * @throws Exception when the file is gone, AnkiDroid is missing, or no
     *   activity of it accepts the package — the caller answers the invoke with
     *   that message, and the web layer shows it in a toast.
     */
    fun open(path: String) {
        val file = File(path)
        if (!file.isFile) throw Exception("the downloaded package is missing: $path")

        val target = AddContentApi.getAnkiDroidPackageName(context)
            ?: throw Exception(ANKIDROID_MISSING_MESSAGE)

        val uri = FileProvider.getUriForFile(context, fileProviderAuthority(), file)

        // AnkiDroid registers both MIME types for `ACTION_VIEW`; ask which one it
        // actually accepts here instead of guessing, so an AnkiDroid that only
        // knows one of them still opens the package.
        val mimeType = APKG_MIME_TYPES.firstOrNull { candidate ->
            viewIntent(uri, candidate, target).resolveActivity(context.packageManager) != null
        } ?: throw Exception(
            "AnkiDroid cannot import packages: no activity accepts an .apkg file"
        )

        try {
            context.startActivity(viewIntent(uri, mimeType, target))
        } catch (error: Exception) {
            throw Exception("AnkiDroid could not open the package: ${error.message}")
        }
    }

    /** The intent shape AnkiDroid's import activity answers to. */
    private fun viewIntent(uri: Uri, mimeType: String, target: String): Intent =
        Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(uri, mimeType)
            // Restricts the intent to AnkiDroid, so no other app that happens to
            // register `.apkg` ever receives the file.
            setPackage(target)
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            // The module is not an activity: without this the launch throws.
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }

    /** Must match the `android:authorities` in the module's AndroidManifest. */
    private fun fileProviderAuthority(): String = "${context.packageName}.anki.fileprovider"

    private companion object {
        /**
         * MIME types AnkiDroid's import activity declares for `ACTION_VIEW`, most
         * specific first (`application/apkg` is the older/generic spelling).
         */
        val APKG_MIME_TYPES = listOf("application/vnd.anki", "application/apkg")

        /** Read by the settings card's toast when AnkiDroid is not installed. */
        const val ANKIDROID_MISSING_MESSAGE = "AnkiDroid is not installed"
    }
}
