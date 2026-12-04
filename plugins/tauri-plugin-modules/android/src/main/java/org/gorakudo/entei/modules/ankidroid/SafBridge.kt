package org.gorakudo.entei.modules.ankidroid

import android.content.Context
import android.net.Uri
import android.provider.OpenableColumns
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.io.InputStream

/**
 * Streams bytes between `content://` URIs (Android's Storage Access Framework)
 * and this process's own cache/files.
 *
 * A `@tauri-apps/plugin-dialog` pick on Android answers a `content://` URI, not
 * a filesystem path. `std::fs::File::open` / `std::fs::write` — what the Rust
 * commands use on desktop — cannot open one: only the app's [Context.getContentResolver]
 * can. This class is that bridge, so a dictionary import (ZIP / Dexie JSON), a
 * dictionary export and a settings export/import all work on a phone exactly as
 * they do on desktop.
 *
 * Every copy streams through a small fixed buffer. Reading a whole
 * `content://` body into memory first is how an OOM kill happens on a
 * multi-gigabyte Yomitan backup, so no method here ever buffers the payload.
 */
object SafBridge {

    /** Subdirectory of [Context.getCacheDir] staged imports land in. */
    const val IMPORT_TMP_DIR_NAME = "yomitan_import_tmp"

    /** Bytes read per `read` call — 64 KiB, the usual streaming sweet spot. */
    private const val COPY_BUFFER_BYTES = 64 * 1024

    /** Ceiling for [readTextFromContentUri]; a settings export is far smaller. */
    private const val MAX_TEXT_BYTES = 16L * 1024 * 1024

    /** Leading bytes inspected to infer a missing extension (ZIP magic, `{`). */
    private const val FILE_MAGIC_PROBE_BYTES = 4

    /** Fallback display name when the provider publishes none. */
    private const val FALLBACK_DISPLAY_NAME = "import"

    /** Extensions Entei's import flow recognises; a name already carrying one is kept as-is. */
    private val KNOWN_IMPORT_EXTENSIONS = listOf(".zip", ".json")

    /**
     * Copy a `content://` URI into the app cache and answer the copy's absolute
     * path.
     *
     * The Rust side cannot read the URI directly, so an import stages the bytes
     * here first and then hands Rust a plain path it can `std::fs::open`. The
     * original display name is preserved (extension included) so downstream
     * format detection — a `.zip` vs a `.json` — keeps working unchanged.
     *
     * A failed copy deletes the partial file before throwing, so a cancelled or
     * interrupted import never leaves a truncated staged file behind.
     *
     * @throws IOException when the URI cannot be read or the cache is unwritable
     */
    @JvmStatic
    fun copyContentUriToCache(context: Context, uriString: String): String {
        val uri = Uri.parse(uriString)
        val dir = File(context.cacheDir, IMPORT_TMP_DIR_NAME)
        if (!dir.exists() && !dir.mkdirs()) {
            throw IOException("could not create import staging directory: ${dir.absolutePath}")
        }

        // Open the stream once: the leading bytes decide a missing extension AND
        // feed the copy, so reading them here is free.
        val inputStream = context.contentResolver.openInputStream(uri)
            ?: throw IOException("could not open $uriString for reading")
        inputStream.use { input ->
            val head = readUpTo(input, FILE_MAGIC_PROBE_BYTES)
            val fileName = resolveFileName(context, uri, head)
            // The timestamp prefix keeps concurrent imports (and two imports of two
            // files with the same display name) from colliding in the cache.
            val target = File(dir, "${System.currentTimeMillis()}_$fileName")
            val outputStream = FileOutputStream(target)
            outputStream.use { output ->
                try {
                    output.write(head, 0, head.size)
                    val buffer = ByteArray(COPY_BUFFER_BYTES)
                    while (true) {
                        val read = input.read(buffer)
                        if (read == -1) break
                        output.write(buffer, 0, read)
                    }
                    output.flush()
                } catch (error: Throwable) {
                    // An incomplete staged file is worse than no staged file: the
                    // next import must never mistake it for a real archive. Every
                    // failure mode deletes it — an IOException (disk full, a
                    // provider that died mid-stream) and a SecurityException (the
                    // grant was revoked mid-copy) alike.
                    target.delete()
                    throw error
                }
            }
            return target.absolutePath
        }
    }

    /**
     * Copy a local file to a `content://` URI the user picked in a save dialog.
     *
     * This is the export half of [copyContentUriToCache]: the Rust side writes a
     * Dexie backup into the app cache, then this hands the finished file to the
     * document provider. `"wt"` truncates the target document before writing, so
     * a shorter export over a longer previous one never leaves trailing bytes;
     * providers that do not honour `"wt"` fall back to `"w"`.
     *
     * @throws IOException when either side cannot be opened or the copy fails
     */
    @JvmStatic
    fun copyFileToContentUri(context: Context, sourcePath: String, targetUriString: String) {
        val source = File(sourcePath)
        if (!source.isFile) throw IOException("the file to export is missing: $sourcePath")
        val uri = Uri.parse(targetUriString)

        val outputStream = openOutputForWrite(context, uri)
            ?: throw IOException("could not open $targetUriString for writing")
        outputStream.use { output ->
            source.inputStream().use { input ->
                val buffer = ByteArray(COPY_BUFFER_BYTES)
                while (true) {
                    val read = input.read(buffer)
                    if (read == -1) break
                    output.write(buffer, 0, read)
                }
                output.flush()
            }
        }
    }

    /**
     * Write UTF-8 [contents] to a `content://` URI the user picked.
     *
     * The settings export path: the Rust side serialises the JSON and hands the
     * string here rather than staging a cache file it would have to delete
     * again. Truncation matches [copyFileToContentUri] (`"wt"`, `"w"` fallback).
     *
     * @throws IOException when the URI cannot be opened or the write fails
     */
    @JvmStatic
    fun writeTextToContentUri(context: Context, targetUriString: String, contents: String) {
        val uri = Uri.parse(targetUriString)
        val outputStream = openOutputForWrite(context, uri)
            ?: throw IOException("could not open $targetUriString for writing")
        outputStream.use { output ->
            output.write(contents.toByteArray(Charsets.UTF_8))
            output.flush()
        }
    }

    /**
     * Read a `content://` URI as UTF-8 text, capped at [MAX_TEXT_BYTES].
     *
     * Settings import reads the picked JSON this way: the file is small, so one
     * bounded read is simpler than staging a cache copy. The cap stops a wrong
     * or hostile pick (a multi-gigabyte video handed to a text reader) from
     * exhausting memory; a body over the cap fails rather than truncating
     * silently, so the caller always sees a real error.
     *
     * @throws IOException when the URI cannot be read or the body exceeds the cap
     */
    @JvmStatic
    fun readTextFromContentUri(context: Context, uriString: String): String {
        val uri = Uri.parse(uriString)
        val inputStream = context.contentResolver.openInputStream(uri)
            ?: throw IOException("could not open $uriString for reading")
        inputStream.use { input ->
            val buffer = java.io.ByteArrayOutputStream()
            val chunk = ByteArray(COPY_BUFFER_BYTES)
            var total = 0L
            while (true) {
                val read = input.read(chunk)
                if (read == -1) break
                total += read
                if (total > MAX_TEXT_BYTES) {
                    throw IOException(
                        "the picked file is larger than the ${MAX_TEXT_BYTES / (1024 * 1024)} MiB text limit"
                    )
                }
                buffer.write(chunk, 0, read)
            }
            return buffer.toString("UTF-8")
        }
    }

    /**
     * Read up to [maxBytes] from [input], returning however many bytes were
     * available before EOF — possibly fewer than [maxBytes], never more.
     *
     * This is the streaming prefix read the Java 11 convenience overload
     * would give us, which we cannot call: that overload only exists from
     * Android API 33, but Entei's `minSdk` is 26, so it throws
     * `NoSuchMethodError` on an Android 11 phone the moment a dictionary is
     * imported. The plain `read(buffer, off, len)` loop below is available
     * from API 1 and does the same job.
     */
    private fun readUpTo(input: InputStream, maxBytes: Int): ByteArray {
        require(maxBytes >= 0) { "maxBytes must be non-negative" }
        val buffer = ByteArray(maxBytes)
        var totalRead = 0
        while (totalRead < maxBytes) {
            val read = input.read(buffer, totalRead, maxBytes - totalRead)
            if (read == -1) break
            totalRead += read
        }
        return buffer.copyOf(totalRead)
    }

    /**
     * Resolve the staged file's name, guaranteeing a known extension when the
     * provider names one.
     *
     * The web layer classifies a picked file by its extension (`endsWith('.json')`
     * for a Dexie backup, `.zip` for an archive), but a document provider is free
     * to publish a display name with no extension at all. So the name is kept as
     * the provider gave it when it already carries a known extension, and
     * otherwise completed from the declared MIME type or the leading bytes —
     * so the frontend's check always has something to match.
     */
    private fun resolveFileName(context: Context, uri: Uri, head: ByteArray): String {
        val base = sanitizeFileName(queryDisplayName(context, uri))
        if (KNOWN_IMPORT_EXTENSIONS.any { base.endsWith(it) }) return base
        val extension = inferExtension(context, uri, head) ?: return base
        return "$base$extension"
    }

    /** Guess a missing extension from the MIME type, then the leading bytes. */
    private fun inferExtension(context: Context, uri: Uri, head: ByteArray): String? {
        val mime = try {
            context.contentResolver.getType(uri)
        } catch (error: Exception) {
            null
        }
        when (mime) {
            "application/json", "text/json" -> return ".json"
            "application/zip" -> return ".zip"
        }
        // Content sniffing beats nothing: a provider that publishes neither an
        // extension nor a useful MIME type still leaves the leading bytes to
        // identify a ZIP archive or a JSON document.
        if (head.size >= 4 && head[0] == 0x50.toByte() && head[1] == 0x4B.toByte() &&
            head[2] == 0x03.toByte() && head[3] == 0x04.toByte()
        ) {
            return ".zip"
        }
        val firstContentByte = head.firstOrNull { it != ' '.code.toByte() && it != '\t'.code.toByte() &&
            it != '\r'.code.toByte() && it != '\n'.code.toByte() }
        if (firstContentByte == '{'.code.toByte()) return ".json"
        return null
    }

    /** The display name a document provider publishes for [uri], or a fallback. */
    private fun queryDisplayName(context: Context, uri: Uri): String {
        return try {
            context.contentResolver.query(
                uri,
                arrayOf(OpenableColumns.DISPLAY_NAME),
                null,
                null,
                null,
            )?.use { cursor ->
                if (cursor.moveToFirst()) {
                    val nameIndex = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                    if (nameIndex >= 0 && !cursor.isNull(nameIndex)) {
                        cursor.getString(nameIndex)
                    } else null
                } else null
            }
        } catch (error: Exception) {
            // A provider that refuses the query still leaves the import runnable:
            // the fallback name keeps the extension detection on the contents.
            null
        } ?: FALLBACK_DISPLAY_NAME
    }

    /**
     * The display name a document provider publishes for [uri], stripped of any
     * path separators and safe to show as a title.
     *
     * Public wrapper for [queryDisplayName]: the video player needs the picked
     * file's real name (e.g. `[SubsPlease] Some Anime - 01.mkv`) to show as the
     * title. Path separators are stripped the same way [sanitizeFileName] does,
     * but unlike [sanitizeFileName] no character substitution is applied —
     * brackets, spaces, and dots are preserved so the extension stays intact.
     *
     * @return the display name with no `/` or `\\` in it, never empty.
     */
    @JvmStatic
    fun queryDisplayNamePublic(context: Context, uri: Uri): String {
        val raw = queryDisplayName(context, uri)
        val stripped = raw.substringAfterLast('/').substringAfterLast('\\').trim()
        return stripped.ifEmpty { FALLBACK_DISPLAY_NAME }
    }

    /**
     * Strip everything but the file name and drop characters unsafe for a cache
     * entry, keeping the extension intact.
     *
     * A display name can carry path separators or `..` from a hostile provider;
     * collapsing those keeps the staged file inside its own staging directory.
     */
    private fun sanitizeFileName(displayName: String): String {
        val base = displayName.substringAfterLast('/').substringAfterLast('\\').trim()
        val cleaned = base.replace(Regex("[^A-Za-z0-9._\\- ]"), "_")
        return if (cleaned.isEmpty() || cleaned == "." || cleaned == "..") FALLBACK_DISPLAY_NAME
        else cleaned
    }

    /**
     * Open a truncating output stream for [uri], falling back from `"wt"` to
     * `"w"` for providers that do not support truncate-on-write.
     */
    private fun openOutputForWrite(context: Context, uri: Uri) = try {
        context.contentResolver.openOutputStream(uri, "wt")
    } catch (error: Exception) {
        null
    } ?: context.contentResolver.openOutputStream(uri, "w")
}
