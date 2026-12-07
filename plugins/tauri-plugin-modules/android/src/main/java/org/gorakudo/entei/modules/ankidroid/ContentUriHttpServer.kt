package org.gorakudo.entei.modules.ankidroid

import android.content.Context
import android.net.Uri
import android.provider.OpenableColumns
import java.io.FilterInputStream
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.SocketException
import java.security.SecureRandom
import java.util.concurrent.ExecutorService
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.SynchronousQueue
import java.util.concurrent.ThreadFactory
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

/**
 * A lightweight singleton HTTP/1.1 server that serves a single `content://`
 * URI over `127.0.0.1` with HTTP Range support, so the Android WebView's
 * `<video>` element can seek into a picked MKV/MP4 file.
 *
 * A `@tauri-apps/plugin-dialog` pick on Android answers a `content://` URI that
 * the WebView cannot play directly (the media element has no ContentResolver).
 * This server bridges the gap: [register] opens the URI, stores it behind a
 * random token, and returns a `http://127.0.0.1:$port/media/$token` URL the
 * `<video>` element can use as its `src`.
 *
 * Only one media URI is served at a time: calling [register] again stops the
 * previous server and starts a fresh one, so a stale token from an earlier
 * session can never reach the old bytes.
 *
 * The server runs on daemon threads — it never keeps the process alive — and
 * cleans up its socket when stopped. Every handler catches `IOException` /
 * `SocketException` silently: a client that disconnects mid-transfer (a seek
 * that abandons a Range request) is normal and must not crash the server.
 */
object ContentUriHttpServer {

    @Volatile
    private var server: ServerImpl? = null

    /**
     * Start serving [uriString] and return the loopback URL.
     *
     * Stops any previous server first, so only the active media is reachable.
     * The returned URL carries a random token that rotates on every call.
     */
    @Synchronized
    fun register(context: Context, uriString: String): String {
        server?.stop()
        val impl = ServerImpl(context.applicationContext, uriString)
        val url = impl.start()
        server = impl
        return url
    }

    /** Stop the current server and release its port. Safe to call when none is running. */
    @Synchronized
    fun stop() {
        server?.stop()
        server = null
    }
}

/**
 * One server instance: a [ServerSocket] on an ephemeral port and a thread pool
 * that answers requests for the single URI it was created with.
 */
private class ServerImpl(
    private val appContext: Context,
    uriString: String,
) {
    private val uri: Uri = Uri.parse(uriString)
    private var serverSocket: ServerSocket? = null

    /** Worker pool for client connections — bounded at 16, idle threads reap after 60s. */
    private val clientExecutor: ExecutorService = ThreadPoolExecutor(
        0, MAX_CLIENT_WORKERS,
        60L, TimeUnit.SECONDS,
        SynchronousQueue(),
        numberedDaemonFactory("content-uri-http"),
    )

    /** Dedicated accept-loop thread so client handling never starves acceptance. */
    private var acceptThread: Thread? = null

    @Volatile private var running = false
    private lateinit var token: String

    // Metadata resolved lazily on the first media request (never during start(),
    // which would block the caller on a synchronous ContentResolver IPC) and then
    // cached. Re-queried only while the cached value is still unresolved.
    @Volatile private var cachedFileSize: Long = -1L
    @Volatile private var cachedContentType: String? = null

    /** Open the socket, start the accept loop, and return the public URL. */
    fun start(): String {
        val socket = ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"))
        try {
            serverSocket = socket
            running = true
            token = generateToken()
            val port = socket.localPort
            acceptThread = Thread({ acceptLoop(socket) }, "content-uri-accept").apply {
                isDaemon = true
                start()
            }
            return "http://127.0.0.1:$port/media/$token"
        } catch (e: Exception) {
            // Socket was opened but startup failed before the accept loop took
            // ownership — release the fd so it is not leaked.
            try { socket.close() } catch (_: IOException) {}
            serverSocket = null
            running = false
            throw e
        }
    }

    private fun acceptLoop(socket: ServerSocket) {
        while (running) {
            var client: Socket? = null
            try {
                client = socket.accept()
                // stop() may flip `running` between accept() returning and the
                // executor accepting the task — hand the socket back instead of
                // dispatching into a shutting-down pool.
                if (!running) {
                    try { client.close() } catch (_: IOException) {}
                    break
                }
                clientExecutor.execute { handleClient(client) }
            } catch (_: RejectedExecutionException) {
                // Pool is saturated or shut down — close the socket so the client
                // sees a connection reset rather than hanging.
                try { client?.close() } catch (_: IOException) {}
                if (!running) break
            } catch (_: SocketException) {
                break // server socket was closed by stop()
            } catch (_: IOException) {
                break
            }
        }
    }

    /** Close the server socket and shut down the thread pool. */
    fun stop() {
        running = false
        try { serverSocket?.close() } catch (_: IOException) {}
        clientExecutor.shutdownNow()
        acceptThread?.join(200)
        acceptThread = null
    }

    // ── Request handling ────────────────────────────────────────────────────

    private fun handleClient(client: Socket) {
        try {
            client.use { socket ->
                socket.soTimeout = CLIENT_SO_TIMEOUT_MS
                socket.tcpNoDelay = true
                val reader = socket.getInputStream().bufferedReader(Charsets.ISO_8859_1)
                val requestLine = reader.readLine() ?: return
                val parts = requestLine.split(" ")
                if (parts.size < 2) return
                val method = parts[0]
                val path = parts[1]

                // Consume remaining headers (we only need Range).
                var rangeHeader: String? = null
                while (true) {
                    val line = reader.readLine() ?: break
                    if (line.isEmpty()) break
                    val colonIdx = line.indexOf(':')
                    if (colonIdx > 0) {
                        val name = line.substring(0, colonIdx).trim().lowercase()
                        val value = line.substring(colonIdx + 1).trim()
                        if (name == "range") rangeHeader = value
                    }
                }

                val out = socket.getOutputStream()
                val expectedPath = "/media/$token"

                when {
                    path != expectedPath ->
                        writeResponse(out, 404, "Not Found", emptyMap(), null)

                    method == "OPTIONS" -> {
                        val headers = mapOf(
                            "Access-Control-Allow-Origin" to "*",
                            "Access-Control-Allow-Methods" to "GET, HEAD, OPTIONS",
                            "Access-Control-Allow-Headers" to "Range",
                            "Access-Control-Expose-Headers" to "Content-Range, Content-Length, Accept-Ranges",
                            "Access-Control-Max-Age" to "86400",
                        )
                        writeResponse(out, 204, "No Content", headers, null)
                    }

                    method == "GET" || method == "HEAD" ->
                        handleMediaRequest(out, method, rangeHeader)

                    else ->
                        writeResponse(out, 405, "Method Not Allowed", emptyMap(), null)
                }
            }
        } catch (_: IOException) {
            // Client disconnected mid-transfer — normal for a seek that abandons
            // a previous Range request. Do not crash.
        } catch (_: Exception) {
            // Any other client error — swallow to keep the server alive.
        }
    }

    private fun handleMediaRequest(out: OutputStream, method: String, rangeHeader: String?) {
        // Prefer the cached values resolved at start(); fall back to a per-request
        // query only when the cached resolution failed. Avoids a ContentResolver
        // round-trip on every seek.
        var contentType = cachedContentType
        var fileSize = cachedFileSize
        if (fileSize < 0) {
            fileSize = resolveFileSize(appContext, uri)
            if (fileSize >= 0) cachedFileSize = fileSize
        }
        if (contentType == null) {
            contentType = resolveContentType(appContext, uri)
            cachedContentType = contentType
        }

        if (fileSize < 0) {
            writeResponse(out, 500, "Internal Server Error", emptyMap(), null)
            return
        }

        // Parse Range header: "bytes=start-end" (end is optional) or
        // "bytes=-suffix" (last N bytes). end is inclusive.
        if (rangeHeader != null && rangeHeader.startsWith("bytes=") && !rangeHeader.substring(6).contains(',')) {
            // Multi-range ("bytes=0-100,200-300") is intentionally ignored per
            // RFC 9110 §14.2: a server MAY disregard Range when it cannot satisfy
            // every part, falling back to a single 200 OK full-body response.
            val spec = rangeHeader.substring(6) // after "bytes="
            val dashIdx = spec.indexOf('-')
            var start = 0L
            var end = fileSize - 1
            if (dashIdx == 0) {
                // Suffix form "bytes=-500": last 500 bytes, never "0-500".
                val suffixLen = spec.substring(1).toLongOrNull()
                if (suffixLen == null || suffixLen <= 0) {
                    val headers = mapOf("Content-Range" to "bytes */$fileSize")
                    writeResponse(out, 416, "Range Not Satisfiable", headers, null)
                    return
                }
                start = maxOf(0L, fileSize - suffixLen)
                end = fileSize - 1
            } else {
                if (dashIdx > 0) start = spec.substring(0, dashIdx).toLongOrNull() ?: 0L
                if (dashIdx >= 0 && dashIdx + 1 < spec.length) {
                    end = spec.substring(dashIdx + 1).toLongOrNull() ?: (fileSize - 1)
                }
            }
            val clampedEnd = minOf(end, fileSize - 1)
            val contentLength = clampedEnd - start + 1

            if (start >= fileSize || start > clampedEnd || contentLength <= 0) {
                val headers = mapOf(
                    "Content-Range" to "bytes */$fileSize",
                )
                writeResponse(out, 416, "Range Not Satisfiable", headers, null)
                return
            }

            val headers = mapOf(
                "Content-Type" to contentType,
                "Content-Length" to contentLength.toString(),
                "Content-Range" to "bytes $start-$clampedEnd/$fileSize",
                "Accept-Ranges" to "bytes",
                "Access-Control-Expose-Headers" to "Content-Range, Content-Length, Accept-Ranges",
            )

            if (method == "HEAD") {
                writeResponse(out, 206, "Partial Content", headers, null)
            } else {
                writeResponse(out, 206, "Partial Content", headers, null)
                streamRange(appContext, uri, start, contentLength, out)
            }
        } else {
            // Full-file 200 OK
            val headers = mapOf(
                "Content-Type" to contentType,
                "Content-Length" to fileSize.toString(),
                "Accept-Ranges" to "bytes",
                "Access-Control-Expose-Headers" to "Content-Range, Content-Length, Accept-Ranges",
            )
            if (method == "HEAD") {
                writeResponse(out, 200, "OK", headers, null)
            } else {
                writeResponse(out, 200, "OK", headers, null)
                streamRange(appContext, uri, 0L, fileSize, out)
            }
        }
    }

    // ── Response writing ────────────────────────────────────────────────────

    private fun writeResponse(
        out: OutputStream,
        statusCode: Int,
        reason: String,
        headers: Map<String, String>,
        body: ByteArray?,
    ) {
        val sb = StringBuilder()
        sb.append("HTTP/1.1 ").append(statusCode).append(' ').append(reason).append("\r\n")
        // Every response — including 404/405/416/500 — carries the CORS header so
        // the WebView's media element (a cross-origin requester) can read the result.
        sb.append("Access-Control-Allow-Origin: *\r\n")
        for ((name, value) in headers) {
            sb.append(name).append(": ").append(value).append("\r\n")
        }
        sb.append("Connection: close\r\n")
        sb.append("\r\n")
        out.write(sb.toString().toByteArray(Charsets.ISO_8859_1))
        if (body != null) out.write(body)
        out.flush()
    }

    // ── Byte streaming ──────────────────────────────────────────────────────

    private companion object {
        /** Bytes read per I/O call — 64 KiB. */
        const val STREAM_BUFFER_BYTES = 64 * 1024

        /** Client socket read timeout — frees a worker when a seek abandons the connection. */
        const val CLIENT_SO_TIMEOUT_MS = 30_000

        /** Hard cap on concurrent client worker threads — prevents unbounded growth. */
        const val MAX_CLIENT_WORKERS = 16

        /** Daemon thread factory with a stable name prefix and incrementing index. */
        fun numberedDaemonFactory(prefix: String): ThreadFactory {
            val counter = AtomicInteger(0)
            return ThreadFactory { task ->
                Thread(task, "$prefix-${counter.incrementAndGet()}").apply { isDaemon = true }
            }
        }
    }

    /**
     * Stream [length] bytes starting at [start] from the content URI to [out].
     *
     * Uses a seekable file descriptor when the provider supports it (fast seek
     * via `FileInputStream.getChannel().position()`), falling back to a skip
     * loop for providers that only offer a sequential stream.
     */
    private fun streamRange(context: Context, uri: Uri, start: Long, length: Long, out: OutputStream) {
        val input = openInputStreamAt(context, uri, start)
            ?: throw IOException("could not open content uri for streaming at offset $start")
        input.use { stream ->
            val buffer = ByteArray(STREAM_BUFFER_BYTES)
            var remaining = length
            while (remaining > 0) {
                val toRead = minOf(buffer.size.toLong(), remaining).toInt()
                val read = stream.read(buffer, 0, toRead)
                if (read == -1) break
                out.write(buffer, 0, read)
                remaining -= read
            }
            out.flush()
        }
    }

    /**
     * Open an [InputStream] positioned at byte [start] in the content URI.
     *
     * For `start == 0` this is a plain [openInputStream]. For larger offsets we
     * first try a seekable [android.os.ParcelFileDescriptor] (fast — no bytes
     * are read to reach the offset), then fall back to a skip loop that reads
     * forward through a throwaway buffer (slow but correct for providers that
     * do not offer a seekable descriptor).
     *
     * The returned stream, when it comes from a `ParcelFileDescriptor`, keeps
     * the descriptor alive and closes it alongside the stream (via a
     * [FilterInputStream] wrapper), so the fd is never leaked.
     */
    private fun openInputStreamAt(context: Context, uri: Uri, start: Long): InputStream? {
        if (start == 0L) {
            return context.contentResolver.openInputStream(uri)
        }
        // Fast path: seekable file descriptor. Both the descriptor and its stream
        // are tracked outside the try so a throw from `position(start)` (or anywhere
        // before we return the owning wrapper) still closes both — otherwise the
        // fd leaks every time a seek fails.
        var pfd: android.os.ParcelFileDescriptor? = null
        var fis: java.io.FileInputStream? = null
        try {
            pfd = context.contentResolver.openFileDescriptor(uri, "r")
            if (pfd != null) {
                fis = java.io.FileInputStream(pfd.fileDescriptor)
                fis.channel.position(start)
                val stream = fis
                val descriptor = pfd
                // Wrap so closing the stream also closes the pfd (fd ownership).
                return object : FilterInputStream(stream) {
                    override fun close() {
                        super.close()
                        descriptor.close()
                    }
                }
            }
        } catch (_: Exception) {
            // Provider does not support openFileDescriptor, the fd is not seekable,
            // or positioning failed — release whatever we opened, then fall through
            // to the skip path.
            try { fis?.close() } catch (_: IOException) {}
            try { pfd?.close() } catch (_: Exception) {}
        }
        // Slow path: skip forward byte-by-byte through a throwaway buffer.
        val input = context.contentResolver.openInputStream(uri) ?: return null
        var remaining = start
        val skipBuf = ByteArray(STREAM_BUFFER_BYTES)
        while (remaining > 0) {
            val toSkip = minOf(skipBuf.size.toLong(), remaining).toInt()
            val read = input.read(skipBuf, 0, toSkip)
            if (read == -1) {
                input.close()
                return null
            }
            remaining -= read
        }
        return input
    }

    // ── Metadata resolution ─────────────────────────────────────────────────

    /**
     * Resolve the exact byte size of the content URI.
     *
     * Tries `openAssetFileDescriptor().length` first (most providers report it
     * accurately for seekable content); falls back to the
     * [OpenableColumns.SIZE] column. Returns -1 when neither source is available.
     */
    private fun resolveFileSize(context: Context, uri: Uri): Long {
        try {
            val afd = context.contentResolver.openAssetFileDescriptor(uri, "r")
            if (afd != null) {
                afd.use {
                    val length = it.length
                    if (length >= 0) return length
                }
            }
        } catch (_: Exception) {}
        // Fallback: query the SIZE column.
        try {
            context.contentResolver.query(
                uri, arrayOf(OpenableColumns.SIZE), null, null, null,
            )?.use { cursor ->
                if (cursor.moveToFirst()) {
                    val sizeIdx = cursor.getColumnIndex(OpenableColumns.SIZE)
                    if (sizeIdx >= 0 && !cursor.isNull(sizeIdx)) {
                        return cursor.getLong(sizeIdx)
                    }
                }
            }
        } catch (_: Exception) {}
        return -1L
    }

    /**
     * Resolve the MIME type for the content URI.
     *
     * Uses [Context.getContentResolver].getType first; falls back to a filename
     * extension mapping for the video/audio formats Entei plays.
     */
    private fun resolveContentType(context: Context, uri: Uri): String {
        val mime = try {
            context.contentResolver.getType(uri)
        } catch (_: Exception) {
            null
        }
        if (!mime.isNullOrEmpty() && mime != "application/octet-stream" && mime != "*/*") return mime
        // Fallback by extension from the display name or last path segment.
        val name = resolveDisplayName(context, uri)
        val lower = name.lowercase()
        return when {
            lower.endsWith(".mkv") -> "video/x-matroska"
            lower.endsWith(".mp4") -> "video/mp4"
            lower.endsWith(".webm") -> "video/webm"
            lower.endsWith(".m4v") -> "video/x-m4v"
            lower.endsWith(".avi") -> "video/x-msvideo"
            lower.endsWith(".ogv") -> "video/ogg"
            lower.endsWith(".m4a") || lower.endsWith(".m4b") -> "audio/mp4"
            lower.endsWith(".mp3") -> "audio/mpeg"
            lower.endsWith(".ogg") -> "audio/ogg"
            lower.endsWith(".wav") -> "audio/wav"
            lower.endsWith(".flac") -> "audio/flac"
            lower.endsWith(".aac") -> "audio/aac"
            lower.endsWith(".opus") -> "audio/opus"
            else -> "application/octet-stream"
        }
    }

    /** Best-effort display name for [uri], used for extension detection. */
    private fun resolveDisplayName(context: Context, uri: Uri): String {
        try {
            context.contentResolver.query(
                uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null,
            )?.use { cursor ->
                if (cursor.moveToFirst()) {
                    val nameIdx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                    if (nameIdx >= 0 && !cursor.isNull(nameIdx)) {
                        return cursor.getString(nameIdx)
                    }
                }
            }
        } catch (_: Exception) {}
        return uri.lastPathSegment ?: ""
    }

    /** Cryptographically random hex token — 128 bits of entropy. */
    private fun generateToken(): String {
        val bytes = ByteArray(16)
        SecureRandom().nextBytes(bytes)
        return bytes.joinToString("") { "%02x".format(it) }
    }
}
