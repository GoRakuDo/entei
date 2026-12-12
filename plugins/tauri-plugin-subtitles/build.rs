const COMMANDS: &[&str] = &[
    "subtitles_parse",
    "subtitles_parse_filename",
    "subtitles_estimate_lazy_sync",
    "subtitles_shift_cues_by_offset",
    "jimaku_sync_to_reference",
    "jimaku_sync_to_audio",
    "jimaku_sync_to_audio_from_file",
];

fn main() {
    tauri_plugin::Builder::new(COMMANDS).build();
}
