package org.gorakudo.entei.modules.ankidroid

import androidx.core.content.FileProvider

/**
 * The module's own `FileProvider` entry point.
 *
 * Android's manifest merger keys `<provider>` elements by `android:name`, so a
 * library that declares plain `androidx.core.content.FileProvider` collides
 * with the host app's own `FileProvider` (Tauri's generated manifest declares
 * one with `${applicationId}.fileprovider`): the merger aborts with
 * "Attribute provider#androidx.core.content.FileProvider@authorities ...
 * is also present at [:tauri-plugin-modules]" and the APK never links.
 *
 * A distinct subclass gives the module a distinct merger key, so both
 * providers coexist with their own authorities and their own
 * `FILE_PROVIDER_PATHS` resource (`@xml/anki_file_provider_paths` limits
 * AnkiDroid to `cache/anki_media/` only, while the app's own provider keeps its
 * existing paths). `FileProvider.getUriForFile` resolves the path strategy
 * through the authority, so the subclass needs no code of its own.
 */
class AnkiFileProvider : FileProvider()
