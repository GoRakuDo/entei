const COMMANDS: &[&str] = &[
    "mpv_load",
    "mpv_play",
    "mpv_pause",
    "mpv_seek",
    "mpv_get_time",
    "mpv_get_duration",
    "mpv_get_video_size",
    "mpv_screenshot",
    "mpv_set_sub_delay",
    "mpv_set_tracks",
    "mpv_set_bounds",
    "mpv_warmup",
    "mpv_release",
    "mpv_list_subtitle_tracks",
    "mpv_extract_subtitle_cues",
    "mpv_extract_audio_pcm",
    "mpv_probe_audio_meta",
];

fn main() {
    tauri_plugin::Builder::new(COMMANDS)
        // Android source set (`android/`, a Gradle library module): the Kotlin
        // half that owns the real mpv instance through the
        // `io.github.midasvo:libmpv` AAR. Tauri points the app's Android
        // project at it, so registering the plugin and the Gradle module stay
        // one declaration.
        .android_path("android")
        .build();
}
