//! `EnteiNakamaService`: Entei's application layer on top of a [`NakamaNode`].
//!
//! Owns the local identity (`SigningKey`), the SQLite-backed storage and the
//! P2P node. Every user device runs as [`NodeRole::Peer`] and shares its own
//! posts, comments, profiles **and raw WebP avatar blobs** directly with other
//! peers (0.25% shared-size budget default, 0.1% floor, 30-day inactivity
//! decay, own data + MasterControl never evicted), so avatars stay visible even
//! when the Master (kasou) is offline.
//!
//! The owner identity signs `MasterControl` drop orders for physical erasure.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use ed25519_dalek::SigningKey;
use iroh::{EndpointAddr, RelayMode};
use nakama::model::{
    author_id_for_signing_key, parse_drop_orders, sign_file_with_validator, ContractBinder,
    ContractCase, ContractFile, DropOrder, DropScope, NakamaError, NetworkGovernance,
    RecordPolicy, Result, MASTER_CONTROL_ID, MASTER_CONTROL_KIND,
};
use nakama::node::{NakamaNode, NodeConfig, NodeRole, SyncReport};
use nakama::protocol::JoinGateConfig;
use nakama::storage::{MasterApplyReport, NakamaStorage, SqliteNakamaStorage};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::schema::{
    identity_backup_id, normalize_handle, profile_binder_id, profile_comment_history_id,
    profile_core_id, profile_like_history_id, profile_post_history_id, timeline_binder_id,
    timeline_case_id, timeline_comment_id, timeline_like_id, timeline_post_id, utc_date_string,
    validate_avatar_webp, validate_message, EnteiValidator, ENTEI_AUTHOR_DOMAIN,
    IDENTITY_BACKUPS_CASE, KIND_IDENTITY_BACKUP, KIND_PROFILE_COMMENT_HISTORY,
    KIND_PROFILE_CORE, KIND_PROFILE_LIKE_HISTORY, KIND_PROFILE_POST_HISTORY,
    KIND_TIMELINE_COMMENT, KIND_TIMELINE_LIKE, KIND_TIMELINE_POST,
    PROFILE_BINDER_MAX_BYTES, PROFILES_CASE, SYSTEM_CASE, TIMELINE_BINDER_MAX_BYTES,
    TIMELINE_BINDER_PREFIX, TIMELINE_CASE_PREFIX,
};

/// Default share of the base storage pool a peer devotes to other people's
/// data (0.25%).
pub const DEFAULT_SHARE_BUDGET_PERCENT: f64 = 0.25;
/// Hard lower bound for the share budget (0.1%).
pub const MIN_SHARE_BUDGET_PERCENT: f64 = 0.1;
/// 30 days of inactivity before eviction becomes eligible.
pub const DEFAULT_INACTIVE_DECAY_MS: i64 = 30 * 24 * 60 * 60 * 1000;

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// `base_bytes * percent / 100`, clamping the percentage to at least 0.1%.
pub fn compute_share_budget_bytes(base_bytes: u64, percent: f64) -> u64 {
    let percent = if percent.is_finite() {
        percent.max(MIN_SHARE_BUDGET_PERCENT)
    } else {
        DEFAULT_SHARE_BUDGET_PERCENT
    };
    ((base_bytes as f64) * percent / 100.0).floor().max(0.0) as u64
}

/* ------------------------------------------------------------------------ */
/* Online peer directory (Supabase-backed in the app layer)                  */
/* ------------------------------------------------------------------------ */

/// One online peer registration record. The Supabase transport lives in the
/// app layer; the service only depends on this small directory contract.
#[derive(Clone, Debug)]
pub struct OnlinePeerRecord {
    pub network_id: String,
    pub author_id: String,
    pub endpoint_id: String,
    pub addr: EndpointAddr,
    pub updated_at_ms: i64,
}

/// Online peer registration / lookup boundary (Supabase implementation plugs
/// in here later; the in-memory implementation is used by default/tests).
pub trait OnlinePeerDirectory: Send + Sync {
    fn register_peer(&self, record: &OnlinePeerRecord) -> Result<()>;
    fn fetch_peers(&self, network_id: &str) -> Result<Vec<OnlinePeerRecord>>;
}

/// Process-local directory used when no Supabase directory is configured.
#[derive(Default)]
pub struct InMemoryOnlinePeerDirectory {
    records: Mutex<HashMap<String, OnlinePeerRecord>>,
}

impl OnlinePeerDirectory for InMemoryOnlinePeerDirectory {
    fn register_peer(&self, record: &OnlinePeerRecord) -> Result<()> {
        self.records
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .insert(record.endpoint_id.clone(), record.clone());
        Ok(())
    }

    fn fetch_peers(&self, network_id: &str) -> Result<Vec<OnlinePeerRecord>> {
        let guard = self.records.lock().unwrap_or_else(|p| p.into_inner());
        Ok(guard
            .values()
            .filter(|r| r.network_id == network_id)
            .cloned()
            .collect())
    }
}

/* ------------------------------------------------------------------------ */
/* Config                                                                    */
/* ------------------------------------------------------------------------ */

/// Configuration for [`EnteiNakamaService::spawn`].
pub struct EnteiServiceConfig {
    pub data_dir: PathBuf,
    pub network_id: String,
    pub role: NodeRole,
    pub signing_key: SigningKey,
    pub owner_root_author_id: String,
    pub author_id_domain: Vec<u8>,
    pub join_gate: JoinGateConfig,
    pub master_peers: Vec<EndpointAddr>,
    pub relay_mode: RelayMode,
    /// Explicit byte budget; when `None`, `share_base_bytes` × `share_percent`
    /// (0.25% default, 0.1% floor) is used. `None` + no base = no budget.
    pub storage_budget_bytes: Option<u64>,
    pub share_base_bytes: Option<u64>,
    pub share_percent: f64,
    /// 30-day inactivity decay default.
    pub inactive_decay_ms: i64,
    /// Author id never evicted by budget maintenance (defaults to self).
    pub protected_author_id: Option<String>,
    pub online_peer_directory: Option<Arc<dyn OnlinePeerDirectory>>,
}

impl EnteiServiceConfig {
    pub fn new(
        data_dir: impl Into<PathBuf>,
        network_id: impl Into<String>,
        role: NodeRole,
        signing_key: SigningKey,
        owner_root_author_id: impl Into<String>,
    ) -> Self {
        Self {
            data_dir: data_dir.into(),
            network_id: network_id.into(),
            role,
            signing_key,
            owner_root_author_id: owner_root_author_id.into(),
            author_id_domain: ENTEI_AUTHOR_DOMAIN.to_vec(),
            join_gate: JoinGateConfig::open(),
            master_peers: Vec::new(),
            relay_mode: RelayMode::Default,
            storage_budget_bytes: None,
            share_base_bytes: None,
            share_percent: DEFAULT_SHARE_BUDGET_PERCENT,
            inactive_decay_ms: DEFAULT_INACTIVE_DECAY_MS,
            protected_author_id: None,
            online_peer_directory: None,
        }
    }

    pub fn with_join_gate(mut self, join_gate: JoinGateConfig) -> Self {
        self.join_gate = join_gate;
        self
    }

    pub fn with_master_peers(mut self, master_peers: Vec<EndpointAddr>) -> Self {
        self.master_peers = master_peers;
        self
    }

    pub fn with_relay_mode(mut self, relay_mode: RelayMode) -> Self {
        self.relay_mode = relay_mode;
        self
    }

    pub fn with_storage_budget(mut self, budget_bytes: Option<u64>) -> Self {
        self.storage_budget_bytes = budget_bytes;
        self
    }

    pub fn with_share_budget_base(mut self, base_bytes: u64, percent: f64) -> Self {
        self.share_base_bytes = Some(base_bytes);
        self.share_percent = percent;
        self
    }

    pub fn with_inactive_decay_ms(mut self, decay_ms: i64) -> Self {
        self.inactive_decay_ms = decay_ms;
        self
    }

    pub fn with_protected_author(mut self, author_id: impl Into<String>) -> Self {
        self.protected_author_id = Some(author_id.into());
        self
    }

    pub fn with_online_peer_directory(
        mut self,
        directory: Arc<dyn OnlinePeerDirectory>,
    ) -> Self {
        self.online_peer_directory = Some(directory);
        self
    }
}

/* ------------------------------------------------------------------------ */
/* View types                                                                */
/* ------------------------------------------------------------------------ */

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ProfileView {
    pub author_id: String,
    pub display_name: String,
    pub handle: String,
    pub bio: String,
    pub blob_hash: Option<String>,
    pub version: u64,
    pub updated_at_ms: i64,
}

impl ProfileView {
    fn empty(author_id: &str) -> Self {
        Self {
            author_id: author_id.to_string(),
            display_name: String::new(),
            handle: String::new(),
            bio: String::new(),
            blob_hash: None,
            version: 0,
            updated_at_ms: 0,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CommentView {
    pub id: String,
    pub post_id: String,
    pub author_id: String,
    pub author: ProfileView,
    pub message: String,
    pub reply_to_copy: String,
    pub created_at_ms: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PostView {
    pub id: String,
    pub case_id: String,
    pub binder_id: Option<String>,
    pub author_id: String,
    pub author: ProfileView,
    pub message: String,
    pub comments_enabled: bool,
    pub created_at_ms: i64,
    pub like_count: usize,
    pub liked_by_me: bool,
    pub comments: Vec<CommentView>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FeedView {
    pub generated_at_ms: i64,
    pub days: u32,
    pub posts: Vec<PostView>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct IdentityBackupView {
    pub discord_id: String,
    pub encrypted_blob_b64: String,
    pub version: u64,
    pub updated_at_ms: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NakamaStatus {
    pub network_id: String,
    pub role: String,
    pub author_id: String,
    pub owner_root_author_id: String,
    pub endpoint_id: String,
    pub known_peer_count: usize,
    pub master_control_version: u64,
    pub storage_usage_bytes: u64,
}

/* ------------------------------------------------------------------------ */
/* Service                                                                   */
/* ------------------------------------------------------------------------ */

pub struct EnteiNakamaService {
    node: Arc<NakamaNode>,
    storage: Arc<SqliteNakamaStorage>,
    governance: NetworkGovernance,
    signing_key: SigningKey,
    author_id: String,
    network_id: String,
    online_peers: Mutex<HashMap<String, EndpointAddr>>,
    directory: Option<Arc<dyn OnlinePeerDirectory>>,
}

fn serialized_len(file: &ContractFile) -> Result<u64> {
    serde_json::to_vec(file)
        .map(|bytes| bytes.len() as u64)
        .map_err(|e| NakamaError::Json(e.to_string()))
}

fn profile_view_from_file(file: &ContractFile, author_id: &str) -> ProfileView {
    let text = |key: &str| {
        file.body
            .get(key)
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string()
    };
    ProfileView {
        author_id: author_id.to_string(),
        display_name: text("display_name"),
        handle: text("handle"),
        bio: text("bio"),
        blob_hash: file.blob_hash.clone(),
        version: file.version,
        updated_at_ms: file.created_at_ms,
    }
}

impl EnteiNakamaService {
    /// Open storage, spawn the QUIC node and return the running service.
    pub async fn spawn(config: EnteiServiceConfig) -> Result<Arc<Self>> {
        let author_id = author_id_for_signing_key(&config.signing_key, &config.author_id_domain);
        let governance = NetworkGovernance::new(
            config.owner_root_author_id.clone(),
            config.author_id_domain.clone(),
        );
        let storage = Arc::new(SqliteNakamaStorage::with_validator(
            &config.data_dir,
            governance.clone(),
            EnteiValidator,
        )?);
        let budget = config.storage_budget_bytes.or_else(|| {
            config.share_base_bytes.map(|base| {
                compute_share_budget_bytes(base, config.share_percent)
            })
        });
        let protected = config
            .protected_author_id
            .clone()
            .or_else(|| Some(author_id.clone()));
        let node_config = NodeConfig::new(
            config.network_id.clone(),
            config.role,
            governance.clone(),
        )
        .with_join_gate(config.join_gate)
        .with_master_peers(config.master_peers)
        .with_relay_mode(config.relay_mode)
        .with_storage_budget(budget, protected, Some(config.inactive_decay_ms));
        let node = NakamaNode::spawn(node_config, storage.clone(), Arc::new(EnteiValidator)).await?;
        Ok(Arc::new(Self {
            node,
            storage,
            governance,
            signing_key: config.signing_key,
            author_id,
            network_id: config.network_id,
            online_peers: Mutex::new(HashMap::new()),
            directory: config.online_peer_directory,
        }))
    }

    pub fn node(&self) -> &Arc<NakamaNode> {
        &self.node
    }

    pub fn storage(&self) -> &Arc<SqliteNakamaStorage> {
        &self.storage
    }

    pub fn storage_root(&self) -> &Path {
        self.storage.root_dir()
    }

    pub fn author_id(&self) -> &str {
        &self.author_id
    }

    pub fn governance(&self) -> &NetworkGovernance {
        &self.governance
    }

    pub fn network_id(&self) -> &str {
        &self.network_id
    }

    pub fn signing_key(&self) -> &SigningKey {
        &self.signing_key
    }

    /* ---- signing / structure helpers ---------------------------------- */

    fn sign(&self, file: ContractFile) -> Result<ContractFile> {
        sign_file_with_validator(file, &self.signing_key, &self.governance, &EnteiValidator)
    }

    fn ensure_case(&self, case_id: &str, ts: i64) -> Result<()> {
        self.storage
            .put_case(&ContractCase::new(case_id, 1, ts, json!({})))
    }

    fn bump_binder(
        &self,
        binder_id: &str,
        case_id: &str,
        ts: i64,
        max_bytes: u64,
        add_bytes: u64,
    ) -> Result<()> {
        let existing = self
            .storage
            .list_binders(case_id)?
            .into_iter()
            .find(|b| b.binder_id == binder_id);
        let (created_at_ms, byte_size, schema_version, meta) = match existing {
            Some(b) => (b.created_at_ms, b.byte_size, b.schema_version.max(1), b.meta),
            None => (ts, 0, 1, json!({})),
        };
        let binder = ContractBinder::new(
            binder_id,
            case_id,
            schema_version,
            created_at_ms,
            max_bytes,
            byte_size.saturating_add(add_bytes),
            meta,
        );
        self.storage.put_binder(&binder)
    }

    /// Pick the newest daily binder with room, or allocate the next free split
    /// slot (`TimeLine-{date}T{HH:MM:SS.mmm}[-seq]`) when the 10 MiB cap would
    /// be exceeded.
    fn ensure_timeline_binder(
        &self,
        case_id: &str,
        date: &str,
        timestamp_ms: i64,
        incoming_bytes: u64,
    ) -> Result<String> {
        let binders = self.storage.list_binders(case_id)?;
        let prefix = format!("{TIMELINE_BINDER_PREFIX}{date}T");
        let mut best: Option<&ContractBinder> = None;
        for binder in &binders {
            if !binder.binder_id.starts_with(&prefix) {
                continue;
            }
            if nakama::model::should_split_binder(
                binder.byte_size,
                incoming_bytes,
                TIMELINE_BINDER_MAX_BYTES,
            ) {
                continue;
            }
            let replace = match best {
                None => true,
                Some(cur) => {
                    (binder.created_at_ms, binder.binder_id.as_str())
                        > (cur.created_at_ms, cur.binder_id.as_str())
                }
            };
            if replace {
                best = Some(binder);
            }
        }
        if let Some(binder) = best {
            let updated = ContractBinder::new(
                binder.binder_id.clone(),
                binder.case_id.clone(),
                binder.schema_version.max(1),
                binder.created_at_ms,
                TIMELINE_BINDER_MAX_BYTES,
                binder.byte_size.saturating_add(incoming_bytes),
                binder.meta.clone(),
            );
            self.storage.put_binder(&updated)?;
            return Ok(binder.binder_id.clone());
        }
        let existing: Vec<String> = binders.iter().map(|b| b.binder_id.clone()).collect();
        for seq in 0..=9999u32 {
            let candidate = timeline_binder_id(date, timestamp_ms, seq);
            if existing.iter().any(|id| id == &candidate) {
                continue;
            }
            let binder = ContractBinder::new(
                &candidate,
                case_id,
                1,
                timestamp_ms,
                TIMELINE_BINDER_MAX_BYTES,
                incoming_bytes,
                json!({"date": date}),
            );
            self.storage.put_binder(&binder)?;
            return Ok(candidate);
        }
        Err(NakamaError::Invalid(
            "no free TimeLine binder split slot".into(),
        ))
    }

    /* ---- status / sync ------------------------------------------------ */

    pub fn status(&self) -> Result<NakamaStatus> {
        let master_control_version = self
            .storage
            .get_file(MASTER_CONTROL_ID)?
            .map(|f| f.version)
            .unwrap_or(0);
        Ok(NakamaStatus {
            network_id: self.network_id.clone(),
            role: match self.node.role() {
                NodeRole::Peer => "peer".to_string(),
                NodeRole::Master => "master".to_string(),
            },
            author_id: self.author_id.clone(),
            owner_root_author_id: self.governance.owner_root_author_id.clone(),
            endpoint_id: self.node.endpoint_id().to_string(),
            known_peer_count: self.node.known_peers().len(),
            master_control_version,
            storage_usage_bytes: self.storage.storage_usage_bytes()?,
        })
    }

    pub async fn sync_now(&self) -> Result<Vec<SyncReport>> {
        self.node.sync_with_all_peers().await
    }

    pub async fn add_peer(&self, addr: EndpointAddr) {
        self.node.add_peer(addr).await;
    }

    /* ---- profile ------------------------------------------------------ */

    pub async fn publish_profile(
        &self,
        display_name: &str,
        handle: &str,
        bio: &str,
        avatar_webp: Option<&[u8]>,
    ) -> Result<ContractFile> {
        self.publish_profile_at(display_name, handle, bio, avatar_webp, now_ms())
            .await
    }

    pub async fn publish_profile_at(
        &self,
        display_name: &str,
        handle: &str,
        bio: &str,
        avatar_webp: Option<&[u8]>,
        created_at_ms: i64,
    ) -> Result<ContractFile> {
        let normalized_handle = normalize_handle(handle);
        if let Some(bytes) = avatar_webp {
            validate_avatar_webp(bytes)?;
        }
        let profile_id = profile_core_id(&self.author_id);
        let existing = self.storage.get_file(&profile_id)?;
        let version = existing.as_ref().map(|f| f.version + 1).unwrap_or(1);
        let blob_hash = match avatar_webp {
            Some(bytes) => Some(blake3::hash(bytes).to_hex().to_string()),
            // Name/UID/bio-only updates keep the current avatar untouched.
            None => existing.as_ref().and_then(|f| f.blob_hash.clone()),
        };
        let binder_id = profile_binder_id(&self.author_id);
        let file = ContractFile {
            schema_version: 1,
            id: profile_id,
            case_id: PROFILES_CASE.to_string(),
            binder_id: Some(binder_id.clone()),
            kind: KIND_PROFILE_CORE.to_string(),
            policy: RecordPolicy::MutableLww,
            author_id: self.author_id.clone(),
            parent_id: None,
            created_at_ms,
            version,
            body: json!({
                "display_name": display_name,
                "handle": normalized_handle,
                "bio": bio,
            }),
            blob_hash,
            pubkey: String::new(),
            sig: String::new(),
        };
        let signed = self.sign(file)?;
        if let Some(bytes) = avatar_webp {
            EnteiValidator.validate_blob(&signed, bytes)?;
        }
        let size = serialized_len(&signed)?;
        self.ensure_case(PROFILES_CASE, created_at_ms)?;
        self.bump_binder(
            &binder_id,
            PROFILES_CASE,
            created_at_ms,
            PROFILE_BINDER_MAX_BYTES,
            size,
        )?;
        self.node.publish_file(&signed, avatar_webp).await?;
        Ok(signed)
    }

    pub fn get_profile(&self, author_id: Option<&str>) -> Result<Option<ProfileView>> {
        let author = author_id.unwrap_or(&self.author_id);
        let file = self.storage.get_file(&profile_core_id(author))?;
        Ok(file.map(|f| profile_view_from_file(&f, author)))
    }

    pub fn get_blob(&self, hash: &str) -> Result<Option<Vec<u8>>> {
        self.storage.get_blob(hash)
    }

    /// Fetch an avatar blob and re-validate it as a real WebP image before it
    /// reaches the UI. A malicious peer can push arbitrary bytes into blob
    /// storage (the storage layer only checks the BLAKE3 hash), so the avatar
    /// read path must fail closed instead of handing non-WebP data to the UI.
    pub fn get_avatar_blob(&self, hash: &str) -> Result<Option<Vec<u8>>> {
        let Some(bytes) = self.storage.get_blob(hash)? else {
            return Ok(None);
        };
        validate_avatar_webp(&bytes)?;
        Ok(Some(bytes))
    }

    /* ---- timeline posts / comments / likes ---------------------------- */

    pub async fn publish_post(
        &self,
        message: &str,
        comments_enabled: bool,
    ) -> Result<ContractFile> {
        self.publish_post_at(message, comments_enabled, now_ms()).await
    }

    pub async fn publish_post_at(
        &self,
        message: &str,
        comments_enabled: bool,
        created_at_ms: i64,
    ) -> Result<ContractFile> {
        validate_message("message", message)?;
        let date = utc_date_string(created_at_ms);
        let case_id = timeline_case_id(&date);
        let id = timeline_post_id(&self.author_id, created_at_ms, message);
        let mut file = ContractFile {
            schema_version: 1,
            id,
            case_id: case_id.clone(),
            binder_id: None,
            kind: KIND_TIMELINE_POST.to_string(),
            policy: RecordPolicy::Immutable,
            author_id: self.author_id.clone(),
            parent_id: None,
            created_at_ms,
            version: 1,
            body: json!({"message": message, "comments_enabled": comments_enabled}),
            blob_hash: None,
            pubkey: String::new(),
            sig: String::new(),
        };
        let estimate = serialized_len(&file)?.saturating_add(160);
        self.ensure_case(&case_id, created_at_ms)?;
        let binder_id = self.ensure_timeline_binder(&case_id, &date, created_at_ms, estimate)?;
        file.binder_id = Some(binder_id);
        let signed = self.sign(file)?;
        self.node.publish_file(&signed, None).await?;

        // Nested profile history file (separate from profile.core so a drop of
        // this post/history never touches avatar/name/UID).
        self.publish_history_file(
            KIND_PROFILE_POST_HISTORY,
            profile_post_history_id(&self.author_id, &signed.id),
            &signed.id,
            json!({"post_id": signed.id}),
            created_at_ms,
            1,
        )
        .await?;
        Ok(signed)
    }

    pub async fn publish_comment(
        &self,
        parent_post_id: &str,
        message: &str,
        reply_to_copy: Option<&str>,
    ) -> Result<ContractFile> {
        self.publish_comment_at(parent_post_id, message, reply_to_copy, now_ms())
            .await
    }

    pub async fn publish_comment_at(
        &self,
        parent_post_id: &str,
        message: &str,
        reply_to_copy: Option<&str>,
        created_at_ms: i64,
    ) -> Result<ContractFile> {
        validate_message("message", message)?;
        let parent = self.storage.get_file(parent_post_id)?.ok_or_else(|| {
            NakamaError::Invalid(format!("parent post not found: {parent_post_id}"))
        })?;
        if parent.kind != KIND_TIMELINE_POST {
            return Err(NakamaError::Invalid(
                "comment parent must be a timeline post".into(),
            ));
        }
        if !parent
            .body
            .get("comments_enabled")
            .and_then(Value::as_bool)
            .unwrap_or(true)
        {
            return Err(NakamaError::Invalid(
                "comments are disabled for this post".into(),
            ));
        }
        let date = utc_date_string(created_at_ms);
        let case_id = timeline_case_id(&date);
        let id = timeline_comment_id(&self.author_id, parent_post_id, created_at_ms, message);
        let reply_to_copy = reply_to_copy.unwrap_or("");
        let mut file = ContractFile {
            schema_version: 1,
            id,
            case_id: case_id.clone(),
            binder_id: None,
            kind: KIND_TIMELINE_COMMENT.to_string(),
            policy: RecordPolicy::Immutable,
            author_id: self.author_id.clone(),
            parent_id: Some(parent_post_id.to_string()),
            created_at_ms,
            version: 1,
            body: json!({"message": message, "reply_to_copy": reply_to_copy}),
            blob_hash: None,
            pubkey: String::new(),
            sig: String::new(),
        };
        let estimate = serialized_len(&file)?.saturating_add(160);
        self.ensure_case(&case_id, created_at_ms)?;
        let binder_id = self.ensure_timeline_binder(&case_id, &date, created_at_ms, estimate)?;
        file.binder_id = Some(binder_id);
        let signed = self.sign(file)?;
        self.node.publish_file(&signed, None).await?;

        self.publish_history_file(
            KIND_PROFILE_COMMENT_HISTORY,
            profile_comment_history_id(&self.author_id, &signed.id),
            &signed.id,
            json!({"comment_id": signed.id}),
            created_at_ms,
            1,
        )
        .await?;
        Ok(signed)
    }

    pub async fn toggle_like(&self, target_id: &str) -> Result<ContractFile> {
        self.set_like_at(target_id, None, now_ms()).await
    }

    pub async fn toggle_like_at(&self, target_id: &str, created_at_ms: i64) -> Result<ContractFile> {
        self.set_like_at(target_id, None, created_at_ms).await
    }

    pub async fn set_like_at(
        &self,
        target_id: &str,
        liked: Option<bool>,
        created_at_ms: i64,
    ) -> Result<ContractFile> {
        let target = self.storage.get_file(target_id)?.ok_or_else(|| {
            NakamaError::Invalid(format!("like target not found: {target_id}"))
        })?;
        if target.kind != KIND_TIMELINE_POST && target.kind != KIND_TIMELINE_COMMENT {
            return Err(NakamaError::Invalid(
                "like target must be a timeline post or comment".into(),
            ));
        }
        let like_id = timeline_like_id(&self.author_id, target_id);
        let existing = self.storage.get_file(&like_id)?;
        let current_liked = existing
            .as_ref()
            .and_then(|f| f.body.get("liked").and_then(Value::as_bool))
            .unwrap_or(false);
        let new_liked = liked.unwrap_or(!current_liked);
        let version = existing.as_ref().map(|f| f.version + 1).unwrap_or(1);

        let default_date = utc_date_string(created_at_ms);
        let (case_id, date) = match target.case_id.strip_prefix(TIMELINE_CASE_PREFIX) {
            Some(date) if target.case_id.starts_with(TIMELINE_CASE_PREFIX) => {
                (target.case_id.clone(), date.to_string())
            }
            _ => (timeline_case_id(&default_date), default_date.clone()),
        };
        let mut file = ContractFile {
            schema_version: 1,
            id: like_id.clone(),
            case_id: case_id.clone(),
            binder_id: None,
            kind: KIND_TIMELINE_LIKE.to_string(),
            policy: RecordPolicy::MutableLww,
            author_id: self.author_id.clone(),
            parent_id: Some(target_id.to_string()),
            created_at_ms,
            version,
            body: json!({"liked": new_liked}),
            blob_hash: None,
            pubkey: String::new(),
            sig: String::new(),
        };
        let estimate = serialized_len(&file)?.saturating_add(160);
        self.ensure_case(&case_id, created_at_ms)?;
        let binder_id = self.ensure_timeline_binder(&case_id, &date, created_at_ms, estimate)?;
        file.binder_id = Some(binder_id);
        let signed = self.sign(file)?;
        self.node.publish_file(&signed, None).await?;

        // Nested profile like history (LWW, one per target).
        let history_id = profile_like_history_id(&self.author_id, target_id);
        let existing_history = self.storage.get_file(&history_id)?;
        let history_version = existing_history
            .as_ref()
            .map(|f| f.version + 1)
            .unwrap_or(1);
        self.publish_history_file(
            KIND_PROFILE_LIKE_HISTORY,
            history_id,
            target_id,
            json!({"liked": new_liked}),
            created_at_ms,
            history_version,
        )
        .await?;
        Ok(signed)
    }

    /// Publish one nested history file under the author's profile binder.
    async fn publish_history_file(
        &self,
        kind: &str,
        id: String,
        parent_id: &str,
        body: Value,
        created_at_ms: i64,
        version: u64,
    ) -> Result<ContractFile> {
        let binder_id = profile_binder_id(&self.author_id);
        let policy = if kind == KIND_PROFILE_LIKE_HISTORY {
            RecordPolicy::MutableLww
        } else {
            RecordPolicy::Immutable
        };
        let file = ContractFile {
            schema_version: 1,
            id,
            case_id: PROFILES_CASE.to_string(),
            binder_id: Some(binder_id.clone()),
            kind: kind.to_string(),
            policy,
            author_id: self.author_id.clone(),
            parent_id: Some(parent_id.to_string()),
            created_at_ms,
            version,
            body,
            blob_hash: None,
            pubkey: String::new(),
            sig: String::new(),
        };
        let signed = self.sign(file)?;
        let size = serialized_len(&signed)?;
        self.ensure_case(PROFILES_CASE, created_at_ms)?;
        self.bump_binder(
            &binder_id,
            PROFILES_CASE,
            created_at_ms,
            PROFILE_BINDER_MAX_BYTES,
            size,
        )?;
        self.node.publish_file(&signed, None).await?;
        Ok(signed)
    }

    /* ---- feed resolution ---------------------------------------------- */

    /// Resolve posts + comments + like counts + each author's **latest**
    /// profile (`display_name` + `@uid` + `UserPicture` blob hash) in one
    /// pass. `days == 0` means all time; `limit == 0` means no limit.
    pub fn resolve_feed_view(&self, days: u32, limit: usize) -> Result<FeedView> {
        let now = now_ms();
        let cutoff = if days == 0 {
            i64::MIN
        } else {
            now.saturating_sub((days as i64).saturating_mul(86_400_000))
        };
        let mut files = Vec::new();
        for case in self.storage.list_cases()? {
            if !case.case_id.starts_with(TIMELINE_CASE_PREFIX) {
                continue;
            }
            files.extend(self.storage.list_files_since(
                &case.case_id,
                None,
                cutoff,
                0,
            )?);
        }

        let mut author_ids: BTreeSet<String> = BTreeSet::new();
        for file in &files {
            if matches!(
                file.kind.as_str(),
                KIND_TIMELINE_POST | KIND_TIMELINE_COMMENT | KIND_TIMELINE_LIKE
            ) {
                author_ids.insert(file.author_id.clone());
            }
        }
        let mut profiles: HashMap<String, ProfileView> = HashMap::new();
        for author in author_ids {
            let view = match self.storage.get_file(&profile_core_id(&author))? {
                Some(file) => profile_view_from_file(&file, &author),
                None => ProfileView::empty(&author),
            };
            profiles.insert(author, view);
        }

        let mut like_counts: HashMap<String, (usize, bool)> = HashMap::new();
        let mut comments_by_post: HashMap<String, Vec<CommentView>> = HashMap::new();
        let mut post_files: Vec<ContractFile> = Vec::new();
        for file in files {
            match file.kind.as_str() {
                KIND_TIMELINE_POST => post_files.push(file),
                KIND_TIMELINE_COMMENT => {
                    let Some(parent) = file.parent_id.clone() else {
                        continue;
                    };
                    let message = file
                        .body
                        .get("message")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    let reply_to_copy = file
                        .body
                        .get("reply_to_copy")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    let author = profiles
                        .get(&file.author_id)
                        .cloned()
                        .unwrap_or_else(|| ProfileView::empty(&file.author_id));
                    comments_by_post
                        .entry(parent.clone())
                        .or_default()
                        .push(CommentView {
                            id: file.id.clone(),
                            post_id: parent,
                            author_id: file.author_id.clone(),
                            author,
                            message,
                            reply_to_copy,
                            created_at_ms: file.created_at_ms,
                        });
                }
                KIND_TIMELINE_LIKE => {
                    let liked = file
                        .body
                        .get("liked")
                        .and_then(Value::as_bool)
                        .unwrap_or(false);
                    if liked {
                        if let Some(target) = file.parent_id.clone() {
                            let entry = like_counts.entry(target).or_insert((0, false));
                            entry.0 += 1;
                            if file.author_id == self.author_id {
                                entry.1 = true;
                            }
                        }
                    }
                }
                _ => {}
            }
        }
        for comments in comments_by_post.values_mut() {
            comments.sort_by(|a, b| {
                a.created_at_ms
                    .cmp(&b.created_at_ms)
                    .then_with(|| a.id.cmp(&b.id))
            });
        }
        let mut posts: Vec<PostView> = post_files
            .into_iter()
            .map(|file| {
                let author = profiles
                    .get(&file.author_id)
                    .cloned()
                    .unwrap_or_else(|| ProfileView::empty(&file.author_id));
                let message = file
                    .body
                    .get("message")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let comments_enabled = file
                    .body
                    .get("comments_enabled")
                    .and_then(Value::as_bool)
                    .unwrap_or(true);
                let (like_count, liked_by_me) =
                    like_counts.get(&file.id).copied().unwrap_or((0, false));
                let comments = comments_by_post.remove(&file.id).unwrap_or_default();
                PostView {
                    id: file.id.clone(),
                    case_id: file.case_id.clone(),
                    binder_id: file.binder_id.clone(),
                    author_id: file.author_id.clone(),
                    author,
                    message,
                    comments_enabled,
                    created_at_ms: file.created_at_ms,
                    like_count,
                    liked_by_me,
                    comments,
                }
            })
            .collect();
        posts.sort_by(|a, b| {
            b.created_at_ms
                .cmp(&a.created_at_ms)
                .then_with(|| a.id.cmp(&b.id))
        });
        if limit > 0 && posts.len() > limit {
            posts.truncate(limit);
        }
        Ok(FeedView {
            generated_at_ms: now,
            days,
            posts,
        })
    }

    pub fn list_timeline(&self, days: u32, limit: usize) -> Result<FeedView> {
        self.resolve_feed_view(days, limit)
    }

    /* ---- Discord identity backup -------------------------------------- */

    pub async fn backup_export_publish(
        &self,
        discord_id: &str,
        encrypted_blob_b64: &str,
    ) -> Result<ContractFile> {
        self.backup_export_publish_at(discord_id, encrypted_blob_b64, now_ms())
            .await
    }

    pub async fn backup_export_publish_at(
        &self,
        discord_id: &str,
        encrypted_blob_b64: &str,
        created_at_ms: i64,
    ) -> Result<ContractFile> {
        let id = identity_backup_id(discord_id);
        let existing = self.storage.get_file(&id)?;
        let version = existing.as_ref().map(|f| f.version + 1).unwrap_or(1);
        let file = ContractFile {
            schema_version: 1,
            id,
            case_id: IDENTITY_BACKUPS_CASE.to_string(),
            binder_id: None,
            kind: KIND_IDENTITY_BACKUP.to_string(),
            policy: RecordPolicy::MutableLww,
            author_id: self.author_id.clone(),
            parent_id: None,
            created_at_ms,
            version,
            body: json!({
                "discord_id": discord_id,
                "encrypted_blob_b64": encrypted_blob_b64,
            }),
            blob_hash: None,
            pubkey: String::new(),
            sig: String::new(),
        };
        let signed = self.sign(file)?;
        self.ensure_case(IDENTITY_BACKUPS_CASE, created_at_ms)?;
        self.node.publish_file(&signed, None).await?;
        Ok(signed)
    }

    pub fn backup_fetch(&self, discord_id: &str) -> Result<Option<IdentityBackupView>> {
        let id = identity_backup_id(discord_id);
        let Some(file) = self.storage.get_file(&id)? else {
            return Ok(None);
        };
        Ok(Some(IdentityBackupView {
            discord_id: file
                .body
                .get("discord_id")
                .and_then(Value::as_str)
                .unwrap_or(discord_id)
                .to_string(),
            encrypted_blob_b64: file
                .body
                .get("encrypted_blob_b64")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string(),
            version: file.version,
            updated_at_ms: file.created_at_ms,
        }))
    }

    /* ---- Owner-only MasterControl physical drop ----------------------- */

    fn file_drop_order(target: &str, issued_at_ms: i64) -> DropOrder {
        DropOrder {
            target_hash: target.to_string(),
            scope: DropScope::File,
            issued_at_ms,
            expires_at_ms: None,
        }
    }

    /// Build the profile-history drop order(s) that pair with a timeline file
    /// so dropping one post/comment/like leaves zero trace of its history
    /// while profile.core stays untouched.
    fn history_drop_orders(file: &ContractFile, issued_at_ms: i64) -> Vec<DropOrder> {
        let history_id = match file.kind.as_str() {
            KIND_TIMELINE_POST => Some(profile_post_history_id(&file.author_id, &file.id)),
            KIND_TIMELINE_COMMENT => {
                Some(profile_comment_history_id(&file.author_id, &file.id))
            }
            KIND_TIMELINE_LIKE => file
                .parent_id
                .as_deref()
                .map(|target| profile_like_history_id(&file.author_id, target)),
            _ => None,
        };
        history_id
            .into_iter()
            .map(|id| Self::file_drop_order(&id, issued_at_ms))
            .collect()
    }

    pub async fn master_drop_file(&self, file_id: &str) -> Result<MasterApplyReport> {
        let now = now_ms();
        let orders = self.collect_drop_orders_for_target(file_id, now)?;
        self.issue_master_drop(orders).await
    }

    /// Collect the drop orders for `target_id` plus every locally known child
    /// that must not survive as an orphan: comments on the post (and their
    /// `comment_history`), likes on the post/comment (and their
    /// `like_history`), and the target's own `post_history`/`comment_history`/
    /// `like_history`. Other authors' `profile.core` is never included.
    fn collect_drop_orders_for_target(
        &self,
        target_id: &str,
        issued_at_ms: i64,
    ) -> Result<Vec<DropOrder>> {
        let mut all_files: Vec<ContractFile> = Vec::new();
        for case in self.storage.list_cases()? {
            if case.case_id == SYSTEM_CASE {
                continue;
            }
            all_files.extend(self.storage.list_files_since(
                &case.case_id,
                None,
                i64::MIN,
                0,
            )?);
        }

        let mut children: HashMap<&str, Vec<&ContractFile>> = HashMap::new();
        for file in &all_files {
            if let Some(parent) = file.parent_id.as_deref() {
                children.entry(parent).or_default().push(file);
            }
        }

        let mut orders = vec![Self::file_drop_order(target_id, issued_at_ms)];
        if let Some(target_file) = all_files.iter().find(|f| f.id == target_id) {
            orders.extend(Self::history_drop_orders(target_file, issued_at_ms));
        }

        let mut visited: HashSet<String> = HashSet::new();
        let mut queue: VecDeque<String> = VecDeque::new();
        queue.push_back(target_id.to_string());
        while let Some(current) = queue.pop_front() {
            if !visited.insert(current.clone()) {
                continue;
            }
            let Some(kids) = children.get(current.as_str()) else {
                continue;
            };
            for kid in kids {
                match kid.kind.as_str() {
                    KIND_TIMELINE_COMMENT => {
                        orders.push(Self::file_drop_order(&kid.id, issued_at_ms));
                        orders.push(Self::file_drop_order(
                            &profile_comment_history_id(&kid.author_id, &kid.id),
                            issued_at_ms,
                        ));
                        // Comments can themselves be liked: walk their children too.
                        queue.push_back(kid.id.clone());
                    }
                    KIND_TIMELINE_LIKE => {
                        orders.push(Self::file_drop_order(&kid.id, issued_at_ms));
                        orders.push(Self::file_drop_order(
                            &profile_like_history_id(&kid.author_id, &current),
                            issued_at_ms,
                        ));
                    }
                    KIND_PROFILE_POST_HISTORY
                    | KIND_PROFILE_COMMENT_HISTORY
                    | KIND_PROFILE_LIKE_HISTORY => {
                        orders.push(Self::file_drop_order(&kid.id, issued_at_ms));
                    }
                    _ => {}
                }
            }
        }
        Ok(orders)
    }

    /// Physically drop every file under `binder_id` (plus their nested profile
    /// histories).
    ///
    /// **Note:** passing `binder:profile:{author}` drops the author's
    /// `entei.profile.core` together with all history files under that binder
    /// (avatar/name/UID included). Use [`Self::master_drop_file`] to erase one
    /// post/comment/like while keeping the profile intact.
    pub async fn master_drop_binder(&self, binder_id: &str) -> Result<MasterApplyReport> {
        let now = now_ms();
        let mut orders = Vec::new();
        for case in self.storage.list_cases()? {
            let binders = self.storage.list_binders(&case.case_id)?;
            if !binders.iter().any(|b| b.binder_id == binder_id) {
                continue;
            }
            for file in self
                .storage
                .list_files_since(&case.case_id, Some(binder_id), i64::MIN, 0)?
            {
                orders.push(Self::file_drop_order(&file.id, now));
                orders.extend(Self::history_drop_orders(&file, now));
            }
        }
        orders.push(DropOrder {
            target_hash: binder_id.to_string(),
            scope: DropScope::Binder,
            issued_at_ms: now,
            expires_at_ms: None,
        });
        self.issue_master_drop(orders).await
    }

    /// Physically drop every file authored by `author_id` (profile core and
    /// histories included).
    pub async fn master_drop_author(&self, author_id: &str) -> Result<MasterApplyReport> {
        let now = now_ms();
        let order = DropOrder {
            target_hash: author_id.to_string(),
            scope: DropScope::Author,
            issued_at_ms: now,
            expires_at_ms: None,
        };
        self.issue_master_drop(vec![order]).await
    }

    /// Prune expired drop targets (`expires_at_ms <= now`) and collapse
    /// duplicate `(scope, target_hash)` entries to the newest `issued_at_ms`
    /// so the persisted MasterControl body never grows unboundedly.
    fn normalize_drop_targets(orders: Vec<DropOrder>, now: i64) -> Vec<DropOrder> {
        let mut by_key: BTreeMap<(String, String), DropOrder> = BTreeMap::new();
        for order in orders {
            if let Some(expires) = order.expires_at_ms {
                if expires <= now {
                    continue;
                }
            }
            let key = (order.scope.as_str().to_string(), order.target_hash.clone());
            match by_key.get(&key) {
                Some(existing) if existing.issued_at_ms >= order.issued_at_ms => {}
                _ => {
                    by_key.insert(key, order);
                }
            }
        }
        by_key.into_values().collect()
    }

    async fn issue_master_drop(&self, orders: Vec<DropOrder>) -> Result<MasterApplyReport> {
        let now = now_ms();
        let existing = self.storage.get_file(MASTER_CONTROL_ID)?;
        let version = existing.as_ref().map(|f| f.version + 1).unwrap_or(1);
        let mut body = existing
            .as_ref()
            .map(|f| f.body.clone())
            .unwrap_or_else(|| {
                json!({
                    "master_peers": [],
                    "drop_targets": [],
                    "min_active_days": 30,
                    "join_gate_generations": [1],
                })
            });
        let mut drop_targets = parse_drop_orders(&body)?;
        drop_targets.extend(orders);
        let drop_targets = Self::normalize_drop_targets(drop_targets, now);
        body["drop_targets"] = serde_json::to_value(&drop_targets)
            .map_err(|e| NakamaError::Json(e.to_string()))?;
        let file = ContractFile {
            schema_version: 1,
            id: MASTER_CONTROL_ID.to_string(),
            case_id: SYSTEM_CASE.to_string(),
            binder_id: None,
            kind: MASTER_CONTROL_KIND.to_string(),
            policy: RecordPolicy::MutableLww,
            author_id: String::new(),
            parent_id: None,
            created_at_ms: now,
            version,
            body,
            blob_hash: None,
            pubkey: String::new(),
            sig: String::new(),
        };
        // Core validation enforces `author_id == governance.owner_root_author_id`
        // so a non-owner key fails with `WrongAuthor` here.
        let signed = sign_file_with_validator(
            file,
            &self.signing_key,
            &self.governance,
            &EnteiValidator,
        )?;
        self.node.issue_master_control(&signed).await
    }

    /* ---- online peers (Supabase boundary) ----------------------------- */

    pub fn register_online_peer(&self, addr: EndpointAddr) -> Result<OnlinePeerRecord> {
        let record = OnlinePeerRecord {
            network_id: self.network_id.clone(),
            author_id: self.author_id.clone(),
            endpoint_id: addr.id.to_string(),
            addr: addr.clone(),
            updated_at_ms: now_ms(),
        };
        if let Some(directory) = &self.directory {
            directory.register_peer(&record)?;
        }
        self.online_peers
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .insert(record.endpoint_id.clone(), addr);
        Ok(record)
    }

    pub async fn fetch_online_peers(&self) -> Result<Vec<OnlinePeerRecord>> {
        let records: Vec<OnlinePeerRecord> = match &self.directory {
            Some(directory) => directory.fetch_peers(&self.network_id)?,
            None => {
                let guard = self.online_peers.lock().unwrap_or_else(|p| p.into_inner());
                guard
                    .values()
                    .map(|addr| OnlinePeerRecord {
                        network_id: self.network_id.clone(),
                        author_id: self.author_id.clone(),
                        endpoint_id: addr.id.to_string(),
                        addr: addr.clone(),
                        updated_at_ms: now_ms(),
                    })
                    .collect()
            }
        };
        for record in &records {
            self.node.add_peer(record.addr.clone()).await;
        }
        Ok(records)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn order(scope: DropScope, target: &str, issued: i64, expires: Option<i64>) -> DropOrder {
        DropOrder {
            target_hash: target.to_string(),
            scope,
            issued_at_ms: issued,
            expires_at_ms: expires,
        }
    }

    #[test]
    fn normalize_drop_targets_prunes_expired_and_collapses_duplicates() {
        let now = 10_000i64;
        let orders = vec![
            // Expired: expires_at_ms <= now is pruned.
            order(DropScope::File, "expired-at-now", 1, Some(now)),
            order(DropScope::File, "expired-before", 1, Some(now - 1)),
            // Not expired: kept.
            order(DropScope::File, "live", 5, Some(now + 1)),
            // Duplicate (scope, target) keeps the newest issued_at_ms.
            order(DropScope::File, "dup", 100, None),
            order(DropScope::File, "dup", 300, None),
            order(DropScope::File, "dup", 200, None),
            // Same target_hash under a different scope is a distinct entry.
            order(DropScope::Binder, "dup", 150, None),
            // No expiry: kept.
            order(DropScope::Author, "author-1", 50, None),
        ];
        let normalized = EnteiNakamaService::normalize_drop_targets(orders, now);
        assert_eq!(normalized.len(), 4);
        let get = |scope: DropScope, target: &str| {
            normalized
                .iter()
                .find(|o| o.scope == scope && o.target_hash == target)
                .unwrap_or_panic()
        };
        assert!(normalized
            .iter()
            .all(|o| o.target_hash != "expired-at-now" && o.target_hash != "expired-before"));
        assert_eq!(get(DropScope::File, "live").issued_at_ms, 5);
        assert_eq!(get(DropScope::File, "dup").issued_at_ms, 300);
        assert_eq!(get(DropScope::Binder, "dup").issued_at_ms, 150);
        assert_eq!(get(DropScope::Author, "author-1").issued_at_ms, 50);

        // Idempotent: normalizing again changes nothing.
        let again = EnteiNakamaService::normalize_drop_targets(normalized.clone(), now);
        assert_eq!(again, normalized);
    }

    trait UnwrapOrPanic<T> {
        fn unwrap_or_panic(self) -> T;
    }

    impl<T> UnwrapOrPanic<T> for Option<T> {
        fn unwrap_or_panic(self) -> T {
            match self {
                Some(value) => value,
                None => panic!("expected Some"),
            }
        }
    }
}
