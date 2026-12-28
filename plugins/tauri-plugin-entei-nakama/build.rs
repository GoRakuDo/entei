const COMMANDS: &[&str] = &[
    "nakama_status",
    "nakama_list_timeline",
    "nakama_publish_post",
    "nakama_publish_comment",
    "nakama_toggle_like",
    "nakama_get_profile",
    "nakama_publish_profile",
    "nakama_get_blob",
    "nakama_master_drop",
    "nakama_backup_export_publish",
    "nakama_backup_fetch",
    "nakama_sync_now",
];

fn main() {
    tauri_plugin::Builder::new(COMMANDS).build();
}
