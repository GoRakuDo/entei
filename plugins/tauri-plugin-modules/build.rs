const COMMANDS: &[&str] = &[
    "modules_jimaku_search_entries",
    "modules_jimaku_search_entries_combined",
    "modules_jimaku_entry_files",
    "modules_jimaku_download_subtitle",
    "modules_nadeshiko_search",
    "modules_nadeshiko_segment_context",
    "modules_nadeshiko_user_me",
    "modules_clipboard_read_text",
    "modules_fetch_text",
    "modules_write_text_file",
    "modules_download_apkg",
    "modules_open_apkg",
    "yomitan_import_dictionary",
    "yomitan_import_dictionary_dexie",
    "yomitan_kanji_related_terms_install",
    "yomitan_autodownload_probe",
    "yomitan_autodownload_install",
    "yomitan_export_dictionary_dexie",
    "yomitan_list_dictionaries",
    "yomitan_toggle_dictionary",
    "yomitan_delete_dictionary",
    "yomitan_find_terms",
    "yomitan_find_terms_bulk",
    "yomitan_find_term_meta_bulk",
    "yomitan_find_kanji_bulk",
    "yomitan_find_tags_bulk",
    "yomitan_find_kanji",
    "yomitan_get_storage_usage",
    "add_torrent",
    "get_torrent_status",
    "select_torrent_files",
    "inspect_torrent_tracks",
    "cancel_torrent",
    "warmup_torrent_file",
    "cancel_torrent_warmup",
    "get_video_info",
    "stream_youtube",
    "modules_ytdlp_status",
    "modules_ytdlp_install",
    "modules_ytdlp_remove",
    "modules_ankidroid_request",
    "modules_ankidroid_check_connection",
    "modules_android_stage_content_uri",
    "modules_android_clear_staged_file",
    "modules_android_export_dictionaries_to_uri",
    "modules_android_write_text_to_uri",
    "modules_android_read_text_from_uri",
    "modules_android_set_status_bar_visible",
    "modules_android_set_allow_landscape",
    "modules_android_resolve_content_uri_name",
    "modules_android_serve_content_uri",
];

fn main() {
    tauri_plugin::Builder::new(COMMANDS)
        // Android source set (`android/`, a Gradle library module): the Kotlin
        // side of the AnkiDroid module. Tauri points the app's Android project
        // at it, so registering the plugin and the Gradle module stay one
        // declaration.
        .android_path("android")
        .build();
}