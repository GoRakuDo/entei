//! Entei's application schema on top of Nakama's generic 3-tier core.
//!
//! Three tiers map onto Entei as:
//! - **Profiles**: `case:profiles` → `binder:profile:{author_id}` → nested
//!   `ContractFile`s. Basic profile info (`entei.profile.core`, LWW) lives in
//!   its own file, separate from post/comment/like history files, so a
//!   MasterControl drop of one post/history can never touch the avatar, name
//!   or UID.
//! - **Timeline boards**: `TimeLineBoard-{YYYY-MM-DD}` (UTC) →
//!   `TimeLine-{YYYY-MM-DD}T{HH:MM:SS.mmm}[-seq]` (10 MiB auto-split) →
//!   immutable post/comment files and per-(author,target) LWW like files.
//! - **Identity backups**: `case:identity-backups` (standalone, no binder) →
//!   `entei.identity.backup` (LWW, keyed by Discord ID).
//!
//! Everything unknown (future `kind`, future JSON fields inside `body`,
//! `schema_version >= 2`) passes through untouched so upgrades and rollbacks
//! stay lossless.

use base64::Engine as _;
use nakama::model::{
    content_id, is_canonical_id, ContractFile, FileValidator, NakamaError, RecordPolicy, Result,
};
use serde_json::Value;

/* ------------------------------------------------------------------------ */
/* Constants                                                                 */
/* ------------------------------------------------------------------------ */

/// Entei's author-id derivation domain (matches the existing encrypted
/// identity seed derivation used by Entei).
pub const ENTEI_AUTHOR_DOMAIN: &[u8] = b"entei identity v1";

pub const PROFILES_CASE: &str = "case:profiles";
pub const IDENTITY_BACKUPS_CASE: &str = "case:identity-backups";
pub const SYSTEM_CASE: &str = "case:system";
pub const TIMELINE_CASE_PREFIX: &str = "TimeLineBoard-";
pub const TIMELINE_BINDER_PREFIX: &str = "TimeLine-";
pub const PROFILE_BINDER_PREFIX: &str = "binder:profile:";

pub const KIND_PROFILE_CORE: &str = "entei.profile.core";
pub const KIND_PROFILE_POST_HISTORY: &str = "entei.profile.post_history";
pub const KIND_PROFILE_COMMENT_HISTORY: &str = "entei.profile.comment_history";
pub const KIND_PROFILE_LIKE_HISTORY: &str = "entei.profile.like_history";
pub const KIND_TIMELINE_POST: &str = "entei.timeline.post";
pub const KIND_TIMELINE_COMMENT: &str = "entei.timeline.comment";
pub const KIND_TIMELINE_LIKE: &str = "entei.timeline.like";
pub const KIND_IDENTITY_BACKUP: &str = "entei.identity.backup";

/// 360 UTF-8 bytes max for post/comment/bio bodies.
pub const MAX_MESSAGE_BYTES: usize = 360;
/// 24 UTF-8 bytes max for the UID part of `@uid`.
pub const MAX_UID_BYTES: usize = 24;
/// 64 UTF-8 bytes max for the display name.
pub const MAX_DISPLAY_NAME_BYTES: usize = 64;
/// 64 KiB max for a raw WebP avatar blob (`UserPicture`).
pub const MAX_AVATAR_BYTES: usize = 64 * 1024;
/// 8 KiB max for a decoded Discord identity backup blob.
pub const MAX_BACKUP_BYTES: usize = 8 * 1024;
/// 128 bytes max for a Discord ID (`[A-Za-z0-9_.-]`).
pub const MAX_DISCORD_ID_BYTES: usize = 128;
/// 10 MiB per daily timeline binder part before auto-splitting.
pub const TIMELINE_BINDER_MAX_BYTES: u64 = 10 * 1024 * 1024;
/// Profile binder is not split (histories + core stay under one author binder).
pub const PROFILE_BINDER_MAX_BYTES: u64 = 0;

/* ------------------------------------------------------------------------ */
/* Helpers: errors + field validation                                        */
/* ------------------------------------------------------------------------ */

fn rejected(message: impl Into<String>) -> NakamaError {
    NakamaError::ValidatorRejected(message.into())
}

/// Old placeholder names (`Kitsune-XXXX`, case-insensitive) must never enter
/// the network — rejected at signing, verification and receive time.
pub fn is_placeholder_display_name(name: &str) -> bool {
    name.trim().to_ascii_lowercase().starts_with("kitsune-")
}

/// Old placeholder UIDs (`@kitsune_xxxx`, case-insensitive) must never enter
/// the network.
pub fn is_placeholder_handle(handle: &str) -> bool {
    let lower = handle.trim().to_ascii_lowercase();
    lower.starts_with("@kitsune_") || lower.starts_with("kitsune_")
}

pub fn validate_display_name(name: &str) -> Result<()> {
    if is_placeholder_display_name(name) {
        return Err(rejected("placeholder display_name rejected"));
    }
    if name.trim().is_empty() {
        return Err(rejected("display_name must not be empty"));
    }
    if name.len() > MAX_DISPLAY_NAME_BYTES {
        return Err(rejected(format!(
            "display_name exceeds {MAX_DISPLAY_NAME_BYTES} UTF-8 bytes"
        )));
    }
    Ok(())
}

/// Validate `@uid`: `@` prefix, 1..=24 byte UID made of `[a-z0-9_.]`, never a
/// placeholder.
pub fn validate_handle(handle: &str) -> Result<()> {
    if is_placeholder_handle(handle) {
        return Err(rejected("placeholder handle rejected"));
    }
    let Some(uid) = handle.strip_prefix('@') else {
        return Err(rejected("handle must start with '@'"));
    };
    if uid.is_empty() {
        return Err(rejected("uid must not be empty"));
    }
    if uid.len() > MAX_UID_BYTES {
        return Err(rejected(format!("uid exceeds {MAX_UID_BYTES} UTF-8 bytes")));
    }
    if !uid
        .bytes()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_' || b == b'.')
    {
        return Err(rejected("uid must match [a-z0-9_.]"));
    }
    Ok(())
}

pub fn validate_message(field: &str, message: &str) -> Result<()> {
    if message.len() > MAX_MESSAGE_BYTES {
        return Err(rejected(format!(
            "{field} exceeds {MAX_MESSAGE_BYTES} UTF-8 bytes"
        )));
    }
    Ok(())
}

/// Raw `UserPicture` blob validation: `RIFF....WEBP` magic, a real WebP
/// chunk FourCC (`VP8 ` / `VP8L` / `VP8X` at bytes 12..16), consistent RIFF
/// size, and at most 64 KiB.
pub fn validate_avatar_webp(bytes: &[u8]) -> Result<()> {
    if bytes.len() > MAX_AVATAR_BYTES {
        return Err(rejected(format!(
            "avatar blob exceeds {MAX_AVATAR_BYTES} bytes"
        )));
    }
    if bytes.len() < 16 || &bytes[0..4] != b"RIFF" || &bytes[8..12] != b"WEBP" {
        return Err(rejected(
            "avatar blob is not a WebP image (RIFF....WEBP magic missing)",
        ));
    }
    let fourcc = &bytes[12..16];
    if fourcc != b"VP8 " && fourcc != b"VP8L" && fourcc != b"VP8X" {
        return Err(rejected(
            "avatar WebP chunk FourCC must be VP8 / VP8L / VP8X",
        ));
    }
    let riff_size = u32::from_le_bytes([bytes[4], bytes[5], bytes[6], bytes[7]]) as usize;
    if riff_size.saturating_add(8) > bytes.len() {
        return Err(rejected("avatar WebP RIFF size exceeds payload length"));
    }
    Ok(())
}

/// Normalize a user-supplied handle into canonical `@uid` (lowercase,
/// single leading `@`). The validator still enforces the strict character set.
pub fn normalize_handle(handle: &str) -> String {
    let trimmed = handle.trim();
    let uid = trimmed.strip_prefix('@').unwrap_or(trimmed);
    format!("@{}", uid.to_ascii_lowercase())
}

/* ------------------------------------------------------------------------ */
/* Deterministic IDs + time formatting (UTC, no chrono dependency)           */
/* ------------------------------------------------------------------------ */

pub fn profile_binder_id(author_id: &str) -> String {
    format!("{PROFILE_BINDER_PREFIX}{author_id}")
}

pub fn profile_core_id(author_id: &str) -> String {
    content_id(KIND_PROFILE_CORE, &[author_id.as_bytes()])
}

pub fn profile_post_history_id(author_id: &str, post_file_id: &str) -> String {
    content_id(
        KIND_PROFILE_POST_HISTORY,
        &[author_id.as_bytes(), post_file_id.as_bytes()],
    )
}

pub fn profile_comment_history_id(author_id: &str, comment_file_id: &str) -> String {
    content_id(
        KIND_PROFILE_COMMENT_HISTORY,
        &[author_id.as_bytes(), comment_file_id.as_bytes()],
    )
}

pub fn profile_like_history_id(author_id: &str, target_post_id: &str) -> String {
    content_id(
        KIND_PROFILE_LIKE_HISTORY,
        &[author_id.as_bytes(), target_post_id.as_bytes()],
    )
}

/// Immutable post ID: author + timestamp + message only. Display name, UID
/// and avatar are deliberately excluded so profile renames never change IDs.
pub fn timeline_post_id(author_id: &str, created_at_ms: i64, message: &str) -> String {
    content_id(
        KIND_TIMELINE_POST,
        &[
            author_id.as_bytes(),
            &created_at_ms.to_be_bytes(),
            message.as_bytes(),
        ],
    )
}

pub fn timeline_comment_id(
    author_id: &str,
    parent_post_id: &str,
    created_at_ms: i64,
    message: &str,
) -> String {
    content_id(
        KIND_TIMELINE_COMMENT,
        &[
            author_id.as_bytes(),
            parent_post_id.as_bytes(),
            &created_at_ms.to_be_bytes(),
            message.as_bytes(),
        ],
    )
}

/// Per-(author, target) LWW like ID: one row per author per target, so
/// double-counting a like is mathematically impossible.
pub fn timeline_like_id(author_id: &str, target_id: &str) -> String {
    content_id(
        KIND_TIMELINE_LIKE,
        &[author_id.as_bytes(), target_id.as_bytes()],
    )
}

pub fn identity_backup_id(discord_id: &str) -> String {
    content_id(KIND_IDENTITY_BACKUP, &[discord_id.as_bytes()])
}

fn civil_from_days(days_since_epoch: i64) -> (i64, u32, u32) {
    // Howard Hinnant's civil_from_days algorithm.
    let z = days_since_epoch + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    let y = if m <= 2 { y + 1 } else { y };
    (y, m, d)
}

/// UTC `YYYY-MM-DD` for a Unix millisecond timestamp.
pub fn utc_date_string(timestamp_ms: i64) -> String {
    let days = timestamp_ms.div_euclid(86_400_000);
    let (y, m, d) = civil_from_days(days);
    format!("{y:04}-{m:02}-{d:02}")
}

pub fn timeline_case_id(date: &str) -> String {
    format!("{TIMELINE_CASE_PREFIX}{date}")
}

/// `TimeLine-{YYYY-MM-DD}T{HH:MM:SS.mmm}` (seq 0) or `...-{seq}` for split
/// parts, all UTC.
pub fn timeline_binder_id(date: &str, timestamp_ms: i64, seq: u32) -> String {
    let ms_of_day = timestamp_ms.rem_euclid(86_400_000);
    let millis = ms_of_day % 1000;
    let secs = ms_of_day / 1000;
    let ss = secs % 60;
    let mm = (secs / 60) % 60;
    let hh = secs / 3600;
    if seq == 0 {
        format!("TimeLine-{date}T{hh:02}:{mm:02}:{ss:02}.{millis:03}")
    } else {
        format!("TimeLine-{date}T{hh:02}:{mm:02}:{ss:02}.{millis:03}-{seq}")
    }
}

/* ------------------------------------------------------------------------ */
/* EnteiValidator                                                            */
/* ------------------------------------------------------------------------ */

/// Application validator injected into Nakama's storage and node. Rejects old
/// placeholder names, oversize fields, malformed UIDs/WebP/backup payloads and
/// ID/policy mismatches for known Entei kinds. Unknown future kinds pass
/// through untouched.
#[derive(Debug, Default, Clone, Copy)]
pub struct EnteiValidator;

impl EnteiValidator {
    /// Validate an avatar blob that belongs to `file` (called by the service
    /// before signing/publishing; storage-level validation cannot see blob
    /// bytes).
    pub fn validate_blob(&self, file: &ContractFile, bytes: &[u8]) -> Result<()> {
        if file.kind == KIND_PROFILE_CORE && file.blob_hash.is_some() {
            return validate_avatar_webp(bytes);
        }
        Ok(())
    }
}

fn require_policy(file: &ContractFile, policy: RecordPolicy) -> Result<()> {
    if file.policy != policy {
        return Err(rejected(format!(
            "kind {} must use policy {}",
            file.kind,
            policy.as_str()
        )));
    }
    Ok(())
}

fn body_object(file: &ContractFile) -> Result<&serde_json::Map<String, Value>> {
    file.body
        .as_object()
        .ok_or_else(|| rejected(format!("kind {} body must be a JSON object", file.kind)))
}

fn require_str<'a>(body: &'a serde_json::Map<String, Value>, field: &str) -> Result<&'a str> {
    body.get(field)
        .and_then(Value::as_str)
        .ok_or_else(|| rejected(format!("missing string field {field}")))
}

fn require_bool(body: &serde_json::Map<String, Value>, field: &str) -> Result<bool> {
    body.get(field)
        .and_then(Value::as_bool)
        .ok_or_else(|| rejected(format!("missing bool field {field}")))
}

impl FileValidator for EnteiValidator {
    fn validate(&self, file: &ContractFile) -> Result<()> {
        match file.kind.as_str() {
            KIND_PROFILE_CORE => {
                require_policy(file, RecordPolicy::MutableLww)?;
                if file.case_id != PROFILES_CASE {
                    return Err(rejected("profile.core must live in case:profiles"));
                }
                let expected_binder = profile_binder_id(&file.author_id);
                if file.binder_id.as_deref() != Some(expected_binder.as_str()) {
                    return Err(rejected("profile.core must live in binder:profile:{author_id}"));
                }
                if file.id != profile_core_id(&file.author_id) {
                    return Err(rejected("profile.core id mismatch"));
                }
                let body = body_object(file)?;
                let display_name = require_str(body, "display_name")?;
                validate_display_name(display_name)?;
                let handle = require_str(body, "handle")?;
                validate_handle(handle)?;
                if let Some(bio) = body.get("bio") {
                    let bio = bio
                        .as_str()
                        .ok_or_else(|| rejected("profile.core bio must be a string"))?;
                    validate_message("bio", bio)?;
                }
                if let Some(hash) = &file.blob_hash {
                    if !is_canonical_id(hash) {
                        return Err(rejected("profile.core blob_hash must be 64 lowercase hex"));
                    }
                }
                Ok(())
            }
            KIND_PROFILE_POST_HISTORY => {
                require_policy(file, RecordPolicy::Immutable)?;
                if file.case_id != PROFILES_CASE {
                    return Err(rejected("profile.post_history must live in case:profiles"));
                }
                let expected_binder = profile_binder_id(&file.author_id);
                if file.binder_id.as_deref() != Some(expected_binder.as_str()) {
                    return Err(rejected(
                        "profile.post_history must live in binder:profile:{author_id}",
                    ));
                }
                let parent = file
                    .parent_id
                    .as_deref()
                    .ok_or_else(|| rejected("profile.post_history requires parent_id"))?;
                if file.id != profile_post_history_id(&file.author_id, parent) {
                    return Err(rejected("profile.post_history id mismatch"));
                }
                Ok(())
            }
            KIND_PROFILE_COMMENT_HISTORY => {
                require_policy(file, RecordPolicy::Immutable)?;
                if file.case_id != PROFILES_CASE {
                    return Err(rejected("profile.comment_history must live in case:profiles"));
                }
                let expected_binder = profile_binder_id(&file.author_id);
                if file.binder_id.as_deref() != Some(expected_binder.as_str()) {
                    return Err(rejected(
                        "profile.comment_history must live in binder:profile:{author_id}",
                    ));
                }
                let parent = file
                    .parent_id
                    .as_deref()
                    .ok_or_else(|| rejected("profile.comment_history requires parent_id"))?;
                if file.id != profile_comment_history_id(&file.author_id, parent) {
                    return Err(rejected("profile.comment_history id mismatch"));
                }
                Ok(())
            }
            KIND_PROFILE_LIKE_HISTORY => {
                require_policy(file, RecordPolicy::MutableLww)?;
                if file.case_id != PROFILES_CASE {
                    return Err(rejected("profile.like_history must live in case:profiles"));
                }
                let expected_binder = profile_binder_id(&file.author_id);
                if file.binder_id.as_deref() != Some(expected_binder.as_str()) {
                    return Err(rejected(
                        "profile.like_history must live in binder:profile:{author_id}",
                    ));
                }
                let parent = file
                    .parent_id
                    .as_deref()
                    .ok_or_else(|| rejected("profile.like_history requires parent_id"))?;
                if file.id != profile_like_history_id(&file.author_id, parent) {
                    return Err(rejected("profile.like_history id mismatch"));
                }
                let body = body_object(file)?;
                require_bool(body, "liked")?;
                Ok(())
            }
            KIND_TIMELINE_POST => {
                require_policy(file, RecordPolicy::Immutable)?;
                let date = utc_date_string(file.created_at_ms);
                if file.case_id != timeline_case_id(&date) {
                    return Err(rejected("timeline.post must live in its UTC date board"));
                }
                let Some(binder) = file.binder_id.as_deref() else {
                    return Err(rejected("timeline.post requires a TimeLine binder"));
                };
                if !binder.starts_with(TIMELINE_BINDER_PREFIX) {
                    return Err(rejected("timeline.post binder must start with TimeLine-"));
                }
                let body = body_object(file)?;
                let message = require_str(body, "message")?;
                validate_message("message", message)?;
                if let Some(flag) = body.get("comments_enabled") {
                    if !flag.is_boolean() {
                        return Err(rejected("comments_enabled must be a bool"));
                    }
                }
                if file.id != timeline_post_id(&file.author_id, file.created_at_ms, message) {
                    return Err(rejected("timeline.post id mismatch"));
                }
                Ok(())
            }
            KIND_TIMELINE_COMMENT => {
                require_policy(file, RecordPolicy::Immutable)?;
                let date = utc_date_string(file.created_at_ms);
                if file.case_id != timeline_case_id(&date) {
                    return Err(rejected("timeline.comment must live in its UTC date board"));
                }
                let Some(binder) = file.binder_id.as_deref() else {
                    return Err(rejected("timeline.comment requires a TimeLine binder"));
                };
                if !binder.starts_with(TIMELINE_BINDER_PREFIX) {
                    return Err(rejected("timeline.comment binder must start with TimeLine-"));
                }
                let parent = file
                    .parent_id
                    .as_deref()
                    .ok_or_else(|| rejected("timeline.comment requires parent_id"))?;
                let body = body_object(file)?;
                let message = require_str(body, "message")?;
                validate_message("message", message)?;
                if let Some(reply) = body.get("reply_to_copy") {
                    let reply = reply
                        .as_str()
                        .ok_or_else(|| rejected("reply_to_copy must be a string"))?;
                    validate_message("reply_to_copy", reply)?;
                }
                if file.id
                    != timeline_comment_id(&file.author_id, parent, file.created_at_ms, message)
                {
                    return Err(rejected("timeline.comment id mismatch"));
                }
                Ok(())
            }
            KIND_TIMELINE_LIKE => {
                require_policy(file, RecordPolicy::MutableLww)?;
                if !file.case_id.starts_with(TIMELINE_CASE_PREFIX) {
                    return Err(rejected("timeline.like must live in a TimeLineBoard case"));
                }
                let Some(binder) = file.binder_id.as_deref() else {
                    return Err(rejected("timeline.like requires a TimeLine binder"));
                };
                if !binder.starts_with(TIMELINE_BINDER_PREFIX) {
                    return Err(rejected("timeline.like binder must start with TimeLine-"));
                }
                let parent = file
                    .parent_id
                    .as_deref()
                    .ok_or_else(|| rejected("timeline.like requires parent_id (target_id)"))?;
                if file.id != timeline_like_id(&file.author_id, parent) {
                    return Err(rejected("timeline.like id mismatch"));
                }
                let body = body_object(file)?;
                require_bool(body, "liked")?;
                Ok(())
            }
            KIND_IDENTITY_BACKUP => {
                require_policy(file, RecordPolicy::MutableLww)?;
                if file.case_id != IDENTITY_BACKUPS_CASE {
                    return Err(rejected("identity.backup must live in case:identity-backups"));
                }
                if file.binder_id.is_some() {
                    return Err(rejected("identity.backup must be standalone (no binder)"));
                }
                let body = body_object(file)?;
                let discord_id = require_str(body, "discord_id")?;
                if discord_id.is_empty() {
                    return Err(rejected("identity.backup discord_id must not be empty"));
                }
                if discord_id.len() > MAX_DISCORD_ID_BYTES {
                    return Err(rejected(format!(
                        "identity.backup discord_id exceeds {MAX_DISCORD_ID_BYTES} bytes"
                    )));
                }
                if !discord_id
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'.' || b == b'-')
                {
                    return Err(rejected(
                        "identity.backup discord_id must match [A-Za-z0-9_.-]",
                    ));
                }
                if file.id != identity_backup_id(discord_id) {
                    return Err(rejected("identity.backup id mismatch"));
                }
                let blob_b64 = require_str(body, "encrypted_blob_b64")?;
                let decoded = base64::engine::general_purpose::STANDARD
                    .decode(blob_b64)
                    .map_err(|_| rejected("encrypted_blob_b64 is not valid base64"))?;
                if decoded.len() > MAX_BACKUP_BYTES {
                    return Err(rejected(format!(
                        "identity backup exceeds {MAX_BACKUP_BYTES} bytes"
                    )));
                }
                Ok(())
            }
            // Unknown future kinds pass through untouched (lossless upgrade /
            // rollback compatibility).
            _ => Ok(()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::Signer;
    use nakama::model::{
        author_id_for_signing_key, sign_file_with_validator, signing_key_from_seed,
        NetworkGovernance,
    };
    use serde_json::json;

    fn gov(owner: &str) -> NetworkGovernance {
        NetworkGovernance::new(owner, ENTEI_AUTHOR_DOMAIN)
    }

    fn alice() -> (ed25519_dalek::SigningKey, String) {
        let key = signing_key_from_seed(&[0x41; 32]);
        let author = author_id_for_signing_key(&key, ENTEI_AUTHOR_DOMAIN);
        (key, author)
    }

    fn profile_file(
        _key: &ed25519_dalek::SigningKey,
        author: &str,
        display_name: &str,
        handle: &str,
        version: u64,
    ) -> ContractFile {
        ContractFile {
            schema_version: 1,
            id: profile_core_id(author),
            case_id: PROFILES_CASE.into(),
            binder_id: Some(profile_binder_id(author)),
            kind: KIND_PROFILE_CORE.into(),
            policy: RecordPolicy::MutableLww,
            author_id: author.into(),
            parent_id: None,
            created_at_ms: 1000 + version as i64,
            version,
            body: json!({"display_name": display_name, "handle": handle, "bio": "hello"}),
            blob_hash: None,
            pubkey: String::new(),
            sig: String::new(),
        }
    }

    fn post_file(author: &str, ts: i64, message: &str) -> ContractFile {
        let date = utc_date_string(ts);
        ContractFile {
            schema_version: 1,
            id: timeline_post_id(author, ts, message),
            case_id: timeline_case_id(&date),
            binder_id: Some(timeline_binder_id(&date, ts, 0)),
            kind: KIND_TIMELINE_POST.into(),
            policy: RecordPolicy::Immutable,
            author_id: author.into(),
            parent_id: None,
            created_at_ms: ts,
            version: 1,
            body: json!({"message": message, "comments_enabled": true}),
            blob_hash: None,
            pubkey: String::new(),
            sig: String::new(),
        }
    }

    #[test]
    fn rejects_placeholder_display_name_and_handle_at_sign_and_verify() {
        let (key, author) = alice();
        let g = gov("owner-root");

        // `Kitsune-LJSV` display name rejected at signing time.
        let err = sign_file_with_validator(
            profile_file(&key, &author, "Kitsune-LJSV", "@valid_uid", 1),
            &key,
            &g,
            &EnteiValidator,
        )
        .unwrap_err();
        assert!(matches!(err, NakamaError::ValidatorRejected(_)), "{err:?}");

        // Lowercase/mixed-case variants too.
        for name in ["kitsune-abc", "KITSUNE-XYZ", "  Kitsune-0001"] {
            assert!(validate_display_name(name).is_err(), "{name} must be rejected");
        }
        // `@kitsune_ljsv` handle rejected in every case variant.
        for handle in ["@kitsune_ljsv", "@Kitsune_LJSV", "@KITSUNE_abc"] {
            assert!(validate_handle(handle).is_err(), "{handle} must be rejected");
            let err = sign_file_with_validator(
                profile_file(&key, &author, "Valid Name", handle, 1),
                &key,
                &g,
                &EnteiValidator,
            )
            .unwrap_err();
            assert!(matches!(err, NakamaError::ValidatorRejected(_)), "{err:?}");
        }

        // A forged valid signature over a rejected body is refused by verify.
        let mut forged = profile_file(&key, &author, "Kitsune-LJSV", "@valid_uid", 1);
        forged.pubkey = hex::encode(key.verifying_key().to_bytes());
        forged.sig = hex::encode(
            key.sign(&nakama::model::signing_payload(&forged)).to_bytes(),
        );
        assert!(nakama::model::validate_file(&forged, &g).is_ok());
        assert!(matches!(
            nakama::model::validate_file_with_validator(&forged, &g, &EnteiValidator).unwrap_err(),
            NakamaError::ValidatorRejected(_)
        ));

        // Valid profile signs and verifies.
        sign_file_with_validator(
            profile_file(&key, &author, "Alice", "@alice_01", 1),
            &key,
            &g,
            &EnteiValidator,
        )
        .unwrap();
    }

    #[test]
    fn rejects_oversize_message_uid_and_bad_webp() {
        let (key, author) = alice();
        let g = gov("owner-root");

        // 360 bytes accepted, 361 bytes rejected.
        let ok_360 = "a".repeat(360);
        assert!(sign_file_with_validator(post_file(&author, 1000, &ok_360), &key, &g, &EnteiValidator).is_ok());
        let too_long = "a".repeat(361);
        let err = sign_file_with_validator(post_file(&author, 1000, &too_long), &key, &g, &EnteiValidator)
            .unwrap_err();
        assert!(matches!(err, NakamaError::ValidatorRejected(_)), "{err:?}");

        // UID 24 bytes accepted, 25 bytes rejected.
        let uid_24 = format!("@{}", "a".repeat(24));
        assert!(validate_handle(&uid_24).is_ok());
        let uid_25 = format!("@{}", "a".repeat(25));
        assert!(validate_handle(&uid_25).is_err());
        let err = sign_file_with_validator(
            profile_file(&key, &author, "Alice", &uid_25, 1),
            &key,
            &g,
            &EnteiValidator,
        )
        .unwrap_err();
        assert!(matches!(err, NakamaError::ValidatorRejected(_)), "{err:?}");
        // Invalid characters and missing '@'.
        for bad in ["@Alice", "@alice-1", "@alice 1", "alice", "@"] {
            assert!(validate_handle(bad).is_err(), "{bad} must be rejected");
        }

        // WebP magic validation: real RIFF....WEBP+VP8 passes, bad FourCC/
        // PNG/random/oversize fail.
        let mut webp = Vec::new();
        webp.extend_from_slice(b"RIFF");
        webp.extend_from_slice(&(4u32 + 4 + 8).to_le_bytes());
        webp.extend_from_slice(b"WEBP");
        webp.extend_from_slice(b"VP8 ");
        webp.extend_from_slice(b"12345678");
        assert!(validate_avatar_webp(&webp).is_ok());
        for fourcc in [b"VP8L", b"VP8X"] {
            let mut variant = webp.clone();
            variant[12..16].copy_from_slice(fourcc);
            assert!(validate_avatar_webp(&variant).is_ok(), "{fourcc:?}");
        }
        let mut bad_fourcc = webp.clone();
        bad_fourcc[12..16].copy_from_slice(b"ABCD");
        assert!(validate_avatar_webp(&bad_fourcc).is_err());
        assert!(validate_avatar_webp(b"RIFF\x04\x00\x00\x00WEBP").is_err());
        assert!(validate_avatar_webp(b"\x89PNG\r\n\x1a\n....").is_err());
        assert!(validate_avatar_webp(b"not-a-webp").is_err());
        // Header claims more bytes than present.
        let mut truncated = webp.clone();
        truncated[4..8].copy_from_slice(&9999u32.to_le_bytes());
        assert!(validate_avatar_webp(&truncated).is_err());
        // Over 64 KiB rejected.
        let mut huge = webp.clone();
        huge.resize(MAX_AVATAR_BYTES + 1, 0);
        let huge_len = huge.len();
        huge[4..8].copy_from_slice(&((huge_len - 8) as u32).to_le_bytes());
        assert!(validate_avatar_webp(&huge).is_err());

        // Validator::validate_blob hooks the same check for profile.core.
        let mut p = profile_file(&key, &author, "Alice", "@alice", 1);
        p.blob_hash = Some("a".repeat(64));
        assert!(EnteiValidator.validate_blob(&p, &webp).is_ok());
        assert!(EnteiValidator
            .validate_blob(&p, b"\x89PNG\r\n\x1a\n....")
            .is_err());
    }

    #[test]
    fn accepts_schema_v2_unknown_fields_and_unknown_kind_losslessly() {
        let (key, author) = alice();
        let g = gov("owner-root");
        let ts = 1_798_513_559_123i64; // 2026-12-29T03:05:59.123Z
        let date = utc_date_string(ts);
        assert_eq!(date, "2026-12-29");
        assert_eq!(
            timeline_binder_id(&date, ts, 0),
            "TimeLine-2026-12-29T03:05:59.123"
        );
        assert_eq!(
            timeline_binder_id(&date, ts, 3),
            "TimeLine-2026-12-29T03:05:59.123-3"
        );
        assert_eq!(timeline_case_id(&date), "TimeLineBoard-2026-12-29");

        let mut v2 = post_file(&author, ts, "future post");
        v2.schema_version = 2;
        v2.body = json!({
            "message": "future post",
            "comments_enabled": true,
            "extra": {"poll": ["a", "b"], "nested": {"x": 1}},
            "future_field": 42
        });
        let signed_v2 = sign_file_with_validator(v2, &key, &g, &EnteiValidator).unwrap();
        assert_eq!(signed_v2.schema_version, 2);
        assert_eq!(signed_v2.body["extra"], json!({"poll": ["a", "b"], "nested": {"x": 1}}));
        assert_eq!(signed_v2.body["future_field"], json!(42));
        nakama::model::validate_file_with_validator(&signed_v2, &g, &EnteiValidator).unwrap();

        // Unknown future kind passes through with its body untouched.
        let future_kind = ContractFile {
            schema_version: 2,
            id: content_id("entei.future.poll", &[author.as_bytes(), b"poll-1"]),
            case_id: timeline_case_id(&date),
            binder_id: None,
            kind: "entei.future.poll".into(),
            policy: RecordPolicy::Immutable,
            author_id: author.clone(),
            parent_id: None,
            created_at_ms: ts,
            version: 1,
            body: json!({"question": "q", "choices": [1, 2, 3], "deep": {"keep": true}}),
            blob_hash: None,
            pubkey: String::new(),
            sig: String::new(),
        };
        let signed_future =
            sign_file_with_validator(future_kind, &key, &g, &EnteiValidator).unwrap();
        assert_eq!(signed_future.kind, "entei.future.poll");
        assert_eq!(signed_future.body["deep"], json!({"keep": true}));
        nakama::model::validate_file_with_validator(&signed_future, &g, &EnteiValidator).unwrap();
    }

    #[test]
    fn post_id_is_stable_and_independent_of_display_name() {
        let (_, author) = alice();
        let ts = 1_798_513_559_123i64;

        let id_a = timeline_post_id(&author, ts, "same message");
        let id_b = timeline_post_id(&author, ts, "same message");
        assert_eq!(id_a, id_b);
        assert!(is_canonical_id(&id_a));

        // Display name / UID changes never touch the post ID derivation: the
        // profile body is not an input to `timeline_post_id` at all.
        let key = signing_key_from_seed(&[0x41; 32]);
        let p1 = profile_file(&key, &author, "Alice", "@alice", 1);
        let p2 = profile_file(&key, &author, "Alice Renamed", "@alice_new", 2);
        assert_eq!(p1.id, p2.id);
        assert_eq!(p1.id, profile_core_id(&author));

        // Different message / timestamp / author yields a different ID.
        assert_ne!(id_a, timeline_post_id(&author, ts, "other message"));
        assert_ne!(id_a, timeline_post_id(&author, ts + 1, "same message"));
        assert_ne!(id_a, timeline_post_id("someone-else", ts, "same message"));

        // Comment and like IDs are deterministic and include parent/author.
        assert_eq!(
            timeline_comment_id(&author, &id_a, ts, "hi"),
            timeline_comment_id(&author, &id_a, ts, "hi")
        );
        assert_ne!(
            timeline_comment_id(&author, &id_a, ts, "hi"),
            timeline_comment_id(&author, &id_a, ts, "bye")
        );
        assert_eq!(
            timeline_like_id(&author, &id_a),
            timeline_like_id(&author, &id_a)
        );
        assert_ne!(
            timeline_like_id(&author, &id_a),
            timeline_like_id("someone-else", &id_a)
        );
    }

    #[test]
    fn backup_validation_enforces_base64_size_and_case() {
        let (key, author) = alice();
        let g = gov("owner-root");
        let make = |discord_id: &str, blob: &str| ContractFile {
            schema_version: 1,
            id: identity_backup_id(discord_id),
            case_id: IDENTITY_BACKUPS_CASE.into(),
            binder_id: None,
            kind: KIND_IDENTITY_BACKUP.into(),
            policy: RecordPolicy::MutableLww,
            author_id: author.clone(),
            parent_id: None,
            created_at_ms: 1000,
            version: 1,
            body: json!({"discord_id": discord_id, "encrypted_blob_b64": blob}),
            blob_hash: None,
            pubkey: String::new(),
            sig: String::new(),
        };
        let small = base64::engine::general_purpose::STANDARD.encode(b"ciphertext");
        assert!(
            sign_file_with_validator(make("discord-1", &small), &key, &g, &EnteiValidator).is_ok()
        );
        // Invalid base64 rejected.
        assert!(matches!(
            sign_file_with_validator(make("discord-1", "!!!not-base64!!!"), &key, &g, &EnteiValidator)
                .unwrap_err(),
            NakamaError::ValidatorRejected(_)
        ));
        // Over 8 KiB decoded rejected.
        let big = base64::engine::general_purpose::STANDARD.encode(vec![7u8; MAX_BACKUP_BYTES + 1]);
        assert!(matches!(
            sign_file_with_validator(make("discord-1", &big), &key, &g, &EnteiValidator).unwrap_err(),
            NakamaError::ValidatorRejected(_)
        ));
        // Binder must be None.
        let mut with_binder = make("discord-1", &small);
        with_binder.binder_id = Some("binder:profile:x".into());
        assert!(matches!(
            sign_file_with_validator(with_binder, &key, &g, &EnteiValidator).unwrap_err(),
            NakamaError::ValidatorRejected(_)
        ));
        // Discord ID length 1..=128 and charset [A-Za-z0-9_.-].
        assert!(
            sign_file_with_validator(make("discord-1", &small), &key, &g, &EnteiValidator).is_ok()
        );
        let ok_max = "a".repeat(MAX_DISCORD_ID_BYTES);
        assert!(sign_file_with_validator(make(&ok_max, &small), &key, &g, &EnteiValidator).is_ok());
        for bad_id in [
            "a".repeat(MAX_DISCORD_ID_BYTES + 1),
            "discord/../evil".to_string(),
            "discord id".to_string(),
            "discord@id".to_string(),
            String::new(),
        ] {
            assert!(matches!(
                sign_file_with_validator(make(&bad_id, &small), &key, &g, &EnteiValidator)
                    .unwrap_err(),
                NakamaError::ValidatorRejected(_)
            ), "{bad_id:?} must be rejected");
        }
    }
}
