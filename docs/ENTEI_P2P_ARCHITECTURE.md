# Entei P2P Architecture — Native QUIC (`iroh`) + 3-Tier Contracts + Master Node

> **Status**: Proposed Design (2026-12-29) — Replaces Freenet (`crates/freenet-core` + 8 WASM contract crates + `@freenetorg/freenet-stdlib`) completely.
> **Core Principle**: **10x simpler than Freenet.** Zero WASM contracts, zero contract-key rotations, zero 23-second NotFound hunts, sub-second peer sync, and ~50% smaller APK / build time.

---

## 1. Why Replace Freenet?

| Pain Point in Freenet | Native Entei P2P Solution |
|---|---|
| Any 1-byte rule edit changes WASM hash = new contract key = data appears "deleted" across versions | **Zero WASM.** Native Rust verification rules + `schema_version` + unknown-field preservation = **zero key rotations ever** |
| Empty/missing contract GETs hunt the ring for 23s and trigger false offline screens | Direct peer sync answers "not present" in **1 RTT (~5–30ms)**; cold start **< 2–5s** |
| `freenet-core` + wasmtime + 8 embedded WASMs bloat APK by **~60–80 MB** and release builds to ~30 min | Pure Rust `iroh` (QUIC) + SQLite = **~50–60 MB APK** & fast incremental builds |
| Grow-set tombstones keep deleted metadata forever; hard for Owner to erase spam cleanly | **Master Control Order** signed exclusively by Owner → viral gossip → **physical erase (zero content left)** + refusal of stale re-uploads |
| Multiple overlapping stores (`localStorage`, SQLite, Profile, PersonBundle, Timeline, Board) caused `kitsune_ljsv` / blank-name / duplicate bugs | **One storage engine (`P2pStorage` → SQLite)** + **one immutable ID rule** + **one profile source of truth** |

---

## 2. High-Level Topology

```
                  ┌──────────────────────────────────────────┐
                  │         Owner (Yosia — Root Key)         │
                  │  Issues signed MasterControl commands    │
                  └────────────────────┬─────────────────────┘
                                       │ (ONLY Owner sig accepted)
                                       ▼
┌─────────────────────────────────────────────────────────────────────────┐
│             Master Node(s) — e.g. kasou (1 or multiple)                 │
│  Role 1: Governance hub — hosts & distributes latest MasterControl      │
│  Role 2: Final rescue — 24/7 always-on seed when normal peers sleep     │
│  Same `entei-p2p` binary engine (no Cassandra / no JVM, <50 MB RAM)     │
└──────────────▲──────────────────────────────────────────▲───────────────┘
               │ (MasterControl floods fastest;           │ (Final rescue
               │  first peer to receive relays to all)    │  if peers = 0)
               ▼                                          ▼
     ┌──────────────────┐       iroh QUIC (Direct P2P)    ┌──────────────────┐
     │  User Device A   │ ◄─────────────────────────────► │  User Device B   │
     │  Windows / Phone │   Gossip + Delta Sync (Brotli)  │  Android / PC    │
     │  SQLite + Blobs  │                                 │  SQLite + Blobs  │
     └──────────────────┘                                 └──────────────────┘
               ▲                                                  ▲
               └────────── Supabase Peer Directory (L1) ──────────┘
                   (Lightweight signed online peer address list;
                    Master Node is always the built-in L2 fallback)
```

### Core Guarantees
1. **User-to-User First**: Devices exchange data directly with each other over `iroh` QUIC (automatic NAT hole-punching + relay fallback so 4G/5G phones connect seamlessly to home PCs).
2. **Closed GoRakuDo Circle**: Custom ALPN (`/gorakudo-entei/sync/1`, `/gorakudo-entei/gossip/1`) + **Join Gate** (generation-rotatable HMAC-SHA256 bound to peer QUIC ID + nonce). Outsiders are dropped at handshake.
3. **Full Peer Line Speed**: No artificial serialization locks, no empty-board blocking, no polling waits. Delta streams run concurrently at the peer's full bandwidth.
4. **Always-On Background Node**: Runs whenever Entei runs (desktop & Android, regardless of battery/Wi-Fi/cellular), sharing up to the user's **Storage Share Budget** (default `0.25%` of free space, min `0.1%`).

---

## 3. 3-Tier Nestable Contract Model

Every piece of data in Entei P2P is a plain signed object (no WASM). Objects can be used **standalone as a single file** or **nested like folders**, and upgraded cleanly without breaking older or newer versions.

```
ContractCase  (ファイルケース — Top-level namespace / folder)
 ├── ContractBinder  (ファイルバインダー — Logical group / sub-folder)
 │    ├── ContractFile  (ファイル自体 — Atomic signed unit)
 │    ├── ContractFile
 │    └── ...
 └── ContractFile  (Standalone single file — nesting is optional!)
```

### 3.1 Object Types

| Tier | Role | Examples |
|---|---|---|
| **`ContractCase`** | Top-level container & upgrade boundary. Holds metadata + references to `ContractBinder`s or standalone `ContractFile`s. | `case:timeline`, `case:profiles`, `case:master-control`, `case:identity-backups` |
| **`ContractBinder`** | Mid-level grouping (paperclip / daily folder / user folder). Can grow, split by size/date, or upgrade `schema_version` independently. | `binder:timeline:2026-12-29`, `binder:timeline:2026-12-29:part-1` (10 MiB split), `binder:user:<author_id>` |
| **`ContractFile`** | Atomic, cryptographically signed data unit. Works standalone **or** attached to a Binder (`binder_id: Option<String>`). | `post`, `reply`, `like`, `profile`, `avatar_blob`, `identity_backup`, `master_control` |

### 3.2 Unified `ContractFile` Envelope (JSON/CBOR + Brotli on Wire)

```rust
pub struct ContractFile {
    pub schema_version: u32,          // Forward/backward compatible (>= 1)
    pub id: String,                   // Immutable BLAKE3 hex ID (32B)
    pub case_id: String,              // Parent ContractCase (e.g. "case:timeline")
    pub binder_id: Option<String>,    // Optional ContractBinder (None = standalone file)
    pub kind: FileKind,               // Post | Reply | Like | Profile | AvatarBlob | IdentityBackup | MasterControl | Unknown(String)
    pub author_id: String,            // Base58 BLAKE3(pubkey) — immutable account ID
    pub parent_id: Option<String>,    // For Reply / Like (points to target ContractFile.id)
    pub created_at_ms: i64,           // UTC milliseconds (UI renders in device local time)
    pub version: u64,                 // Monotonic LWW version (for mutable kinds: Profile, MasterControl, IdentityBackup; 1 for immutable posts)
    pub body: serde_json::Value,      // Kind-specific payload (unknown fields preserved!)
    pub blob_hash: Option<String>,    // Optional raw binary attachment hash (e.g. WebP avatar, no Base64 bloat!)
    pub pubkey: String,               // Hex Ed25519 verifying key
    pub sig: String,                  // Hex Ed25519 signature over canonical signing payload
}
```

### 3.3 Zero-Duplication & Zero-Loss Invariants (Mathematical, Not Best-Effort)

1. **Immutable Content IDs (Zero Duplicates)**:
   - `Post` / `Reply`: `id = BLAKE3("entei-p2p-v1" ‖ kind ‖ author_id ‖ parent_id ‖ created_at_ms ‖ canonical_text)`
     - **Display name and `@UID` are NEVER part of the ID.** Renaming, changing UID, or re-syncing can **never** create a duplicate post or comment.
   - `Like`: `id = BLAKE3("entei-p2p-like-v1" ‖ author_id ‖ parent_id)`
     - **1 user = 1 like per target**, mathematically impossible to double-count. Unlike is represented by `version` increment (`liked: false`, LWW per `(author_id, parent_id)`).
   - `Profile`: `id = BLAKE3("entei-p2p-profile-v1" ‖ author_id)` — single mutable `ContractFile` per account (`version` strictly monotonic LWW).
   - `MasterControl`: `id = "master-control-root"` — single mutable `ContractFile` (`version` strictly monotonic, **must verify against hardcoded Owner root pubkey**).
2. **One Source of Truth for Name / UID / Avatar (Zero `kitsune_ljsv` / Zero Blank Names)**:
   - Posts and comments do **not** treat embedded names as authoritative.
   - Display resolves strictly from `author_id → Profile ContractFile` (with local profile as immediate cache for `ownAuthorId`).
   - Updating Display Name, `@UID`, or Avatar increments `Profile.version`, gossips immediately, and updates **all past and future posts & comments** on every device.
   - Placeholder names/handles (`Kitsune-XXXX` / `@kitsune_xxxx`) are rejected at **both** sign time and display time.
   - Binary avatars travel as **raw WebP bytes** (`blob_hash` + content-addressed blob stream, max 1024×1024 compressed ≤ 64 KiB) — zero Base64 overhead!
3. **Version Upgrade & Rollback Safety (1–2 Versions Back)**:
   - Every parser accepts `schema_version >= 1` and **preserves unknown JSON fields** inside `body` (`Unknown(String)` kinds are stored and relayed intact without crashing).
   - Rolling back Entei by 1–2 releases never drops, hides, or duplicates newer records; upgrading again preserves everything written while rolled back.
4. **10 MiB Binder Split (Automatic, Conflict-Free)**:
   - Daily timeline Binders (`binder:timeline:YYYY-MM-DD`) cap at **10 MiB compressed** per binder part.
   - If a binder reaches 10 MiB, any peer starts `binder:timeline:YYYY-MM-DD:HHMMSSmmm[-seq]` and announces it to `case:timeline`.
   - `ContractCase` is a **pure set union** (never prefix-locked) — concurrent splits by two devices at the exact same millisecond merge cleanly without losing a single post or comment.

---

## 4. Master Node Governance & Physical Erasure ("跡形もなく落とす")

### 4.1 Authority Rule
- Hardcoded **Owner Root Identity** (`OWNER_ROOT_PUBKEY` = Yosia's existing Ed25519 identity `BNwTnAmE32gsbvEDjS91te9C6PX3dWW6MNksPF2YKhdK`, matching Discord OAuth owner `209310690643673088`).
- **ONLY** a `MasterControl` file signed by `OWNER_ROOT_PUBKEY` is accepted by Master Nodes and user devices. Any unsigned or third-party command is cryptographically rejected.
- `MasterControl` can list **1 or more Master Node peer IDs** (e.g. `kasou` + future backup Master Nodes), so adding/rotating Master Nodes requires **zero app rebuild**.

### 4.2 Viral Propagation + Physical Erasure
```rust
pub struct MasterControlBody {
    pub master_peers: Vec<MasterPeerEntry>,  // 1..N official Master Nodes
    pub drop_targets: Vec<DropOrder>,        // Items every node MUST physically erase
    pub min_active_days: u32,                // Default: 30 (activity decay policy)
    pub join_gate_generations: Vec<u16>,     // Active circle passphrase generations
}

pub struct DropOrder {
    pub target_hash: String,                 // 32B BLAKE3 ID of dropped File / Binder / Author
    pub scope: DropScope,                    // File | Binder | Author
    pub issued_at_ms: i64,
    pub expires_at_ms: Option<i64>,          // Once old peers have converged, even the 32B hash can expire
}
```

**Execution Flow when Yosia clicks "Hapus (Drop)"**:
1. Yosia's Entei app increments `MasterControl.version`, adds `DropOrder { target_hash }`, signs with Owner key, and sends to Master Node(s) + broadcasts over `iroh-gossip` priority topic `master-control`.
2. **Viral Relay**: The first user device to receive the new `MasterControl` from a Master Node (or another peer) verifies the Owner signature and **immediately forwards it at highest priority** to all connected peers.
3. **Physical Erasure (Zero Trace)**: Every receiving node (Master + user devices):
   - Immediately runs `DELETE FROM p2p_files WHERE id = ?` (or `binder_id = ?` / `author_id = ?`) **and** unlinks any associated blob file on disk (`fs::remove_file`) + `PRAGMA incremental_vacuum`.
   - **Zero post body, zero author text, zero image bytes remain anywhere on disk or DB.**
   - Refuses to accept `target_hash` during future syncs if a stale offline peer still carries it (blocking resurrection).
   - Once `expires_at_ms` passes (or Owner removes an old entry), even the 32-byte `target_hash` disappears cleanly.

---

## 5. Sync Protocol & Sub-Second Performance

### 5.1 Transport Stack (`iroh` 1.7 + `iroh-gossip`)
- **`iroh` Endpoint**: Pure Rust QUIC (`quinn` + `rustls`), automatic STUN/hole-punching, automatic relay fallback, native Android + Windows + Linux support.
- **2 Protocols on `iroh::protocol::Router`**:
  1. **Gossip (`/gorakudo-entei/gossip/1`)**: Real-time push for:
     - `topic:master-control` (highest priority — Master orders reach all online peers in **< 200ms**)
     - `topic:timeline-live` (new posts, comments, likes, profile updates appear live without polling!)
  2. **Delta Sync (`/gorakudo-entei/sync/1`)**: Bidirectional QUIC stream with Join Gate handshake:
     - Step 1: Exchange `MasterControl.version` → if peer is newer, pull & apply physical drops **before** anything else.
     - Step 2: Client sends `SyncRequest { case_id, binder_cursor_map, known_since_ms }` (tiny < 1 KB frame).
     - Step 3: Peer replies with ONLY the missing `ContractFile`s (Brotli-compressed batch stream) + optional requested `blob_hash` streams.
     - **Cold-cache startup**: Connect to nearest online peer (or Master Node `kasou` in 1 RTT) → receive latest `MasterControl` + recent Binders + referenced Profiles in **1 single round-trip (~0.3–2 seconds total, well under the 10-second budget!)**.

### 5.2 Peer Discovery (Layered, Master as Final Rescue)
1. **Local peer cache** (recently seen online peers in SQLite) — tried immediately in parallel.
2. **Supabase Online Peer Directory** (`gateways` table, signed Ed25519 presence rows with `iroh` NodeAddr, gzip, 800ms timeout) — peer-to-peer exchange first!
3. **Gossip Peer Exchange (PEX)** — peers share active neighbors automatically.
4. **Master Node(s) (`kasou` at `entei-nakama.gorakudo.org`)** — built-in final rescue when no other peer is online (or for MasterControl updates).

---

## 6. Storage Layer (`P2pStorage` Trait — SQLite First, 10x-Scale Ready)

> **Why NOT Cassandra?** Apache Cassandra requires a JVM + 4–8 GB RAM per node and cannot run on Android, desktop PCs, or kasou's 2-core / 7 GB RAM mini-PC.

Instead, **all platforms (Android, Windows, and kasou Master Node)** share **one pluggable Rust trait**:

```rust
pub trait P2pStorage: Send + Sync {
    fn put_file(&self, file: &ContractFile) -> Result<PutOutcome>;
    fn get_file(&self, id: &str) -> Result<Option<ContractFile>>;
    fn delete_physical(&self, scope: DropScope, target_hash: &str) -> Result<usize>;
    fn list_files_since(&self, case_id: &str, binder_id: Option<&str>, since_ms: i64, limit: usize) -> Result<Vec<ContractFile>>;
    fn put_blob(&self, hash: &str, bytes: &[u8]) -> Result<()>;
    fn get_blob(&self, hash: &str) -> Result<Option<Vec<u8>>>;
    fn evict_to_budget(&self, max_bytes: u64, protected_author: Option<&str>) -> Result<u64>;
}
```

### Default Implementation: SQLite (WAL) + Content-Addressed Blob Files
- **Tables** (single DB, zero dual-store drift with `localStorage`!):
  - `p2p_cases(case_id PRIMARY KEY, schema_version, updated_at_ms, meta_json)`
  - `p2p_binders(binder_id PRIMARY KEY, case_id, schema_version, created_at_ms, byte_size, meta_json)`
  - `p2p_files(id PRIMARY KEY, case_id, binder_id, kind, author_id, parent_id, created_at_ms, version, body_json, blob_hash, pubkey, sig, received_at_ms)` — indexed on `(case_id, binder_id, created_at_ms)` and `(parent_id)` and `(author_id, kind)`.
  - `p2p_outbox(id PRIMARY KEY, file_id, created_at_ms, attempts, next_retry_ms)` — durable offline queue; survives restart & UTC midnight; never drops on failure.
  - `p2p_drop_ledger(target_hash PRIMARY KEY, scope, issued_at_ms, expires_at_ms)` — active Owner drop orders only (32B hash, zero content).
  - `p2p_peers(node_id PRIMARY KEY, addrs_json, last_seen_ms, is_master)` — known peers.
- **Storage Share Budget & 30-Day Decay**:
  - Reads user's existing `Freenet共有サイズ` setting (renamed to **`P2P 共有サイズ`**, default `0.25%` of free storage, min `0.1%`).
  - Automatically evicts oldest **non-own / >30-day inactive** peer objects when over budget; **never** evicts the user's own posts/profile/likes or active `MasterControl`.
  - Users inactive >30 days naturally decay from other peers' caches while sleeping safely on their own device; upon returning on day 31+, their device re-announces and syncs back automatically.
- **10x Scale Escape Hatch**:
  - User devices: SQLite handles millions of rows effortlessly forever.
  - Master Nodes: Handles tens of thousands of users on kasou's 2 cores / 3 TB HDD (<50 MB RAM). At 100k+ concurrent writers, swap ONLY Master Node's `P2pStorage` backend to PostgreSQL **or** run multiple Master Nodes syncing via P2P — zero protocol or app changes.

---

## 7. Crate & Module Structure (10x Simpler)

### Removed Completely (Freenet Purge)
- ❌ `crates/freenet-core/` (git submodule — ~60+ MB APK bloat gone!)
- ❌ `crates/entei-freenet-contract/`
- ❌ `crates/entei-freenet-timeline-board-contract/`
- ❌ `crates/entei-freenet-profile-contract/`
- ❌ `crates/entei-freenet-directory-contract/`
- ❌ `crates/entei-freenet-handle-contract/`
- ❌ `crates/entei-freenet-identity-backup-contract/`
- ❌ `crates/entei-freenet-person-contract/`
- ❌ `crates/entei-freenet-presence-contract/`
- ❌ `crates/entei-gateway-announcer/`
- ❌ `@freenetorg/freenet-stdlib` (npm dependency)
- ❌ `apps/web/src/features/timeline/freenet-*.ts` & `person-bundle*.ts` (14 tangled files!)
- ❌ `kasou`'s old `freenet.service` (replaced by `entei-p2p-master.service` on `/mnt/HDD/Drive1/entei-p2p/`)

### Added (Only 2 Clean Rust Crates + 1 Thin Web Bridge)
1. **`crates/entei-p2p/`** (pure Rust library — shared identically by Desktop, Android, and Master Node):
   - `model.rs` — `ContractCase`, `ContractBinder`, `ContractFile`, `MasterControl`, immutable BLAKE3 IDs, Ed25519 sign/verify, placeholder guard.
   - `storage.rs` — `P2pStorage` trait + SQLite/blob implementation + LRU share-budget eviction.
   - `protocol.rs` — Join Gate handshake + Delta Sync + Gossip topics + viral MasterControl relay + physical DROP execution.
   - `node.rs` — `iroh` `Endpoint` + `Router` lifecycle, peer discovery (cache → Supabase → PEX → Master fallback), background outbox flush.
2. **`crates/entei-p2p-master/`** (tiny standalone server binary for `kasou` & additional Master Nodes):
   - Runs `entei-p2p` in Master mode (200 GiB HDD cap on `/mnt/HDD/Drive1/entei-p2p/`, systemd lingering service, zero auto-update hijack).
3. **`src-tauri/src/p2p_node.rs`** + **`apps/web/src/features/p2p/`** (3–4 tiny files instead of 17!):
   - Direct Tauri IPC commands (`p2p_publish_file`, `p2p_list_timeline`, `p2p_get_profile`, `p2p_master_drop`, `p2p_status`) — **no local WebSocket bridge (`127.0.0.1:7509`) needed anymore!** Frontend talks straight to Rust SQLite + `iroh` via Tauri IPC + live Tauri events (`p2p:updated`, `p2p:master-drop`)!
   - Keeps existing `identity.json` (Ed25519 + Argon2id + XChaCha20-Poly1305) and Discord OAuth App Link **100% intact**!

---

## 8. Phased Implementation & Verification Plan

| Phase | Scope | Acceptance Gate (Clean APPROVE Required) |
|---|---|---|
| **Phase 0: Data Snapshot** | Export Yosia's existing profile (`Yoshia Kefasu` / `@yosiakefas` / avatar), `identity.json`, and existing post (`Test post pertama...`) into a safe backup JSON before touching Freenet | Verified backup readable; zero data lost |
| **Phase 1: `crates/entei-p2p` Core** | `model.rs` (3-tier contracts, immutable IDs, Ed25519 verify, MasterControl DROP) + `storage.rs` (`P2pStorage` + SQLite/blobs + physical delete + budget eviction) | 100% unit tests pass (dedup, physical erasure, unknown-field forward/backward compat, rollback) |
| **Phase 2: `iroh` Transport & Gossip** | `protocol.rs` + `node.rs` (Join Gate, Delta Sync, Gossip viral MasterControl relay, Supabase peer list + Master fallback) | Multi-node real local `iroh` integration tests (3 users × 5 nodes, Master DROP physical erase, cold-start **< 2s**) |
| **Phase 3: `entei-p2p-master` on `kasou`** | Cross-compile `x86_64-unknown-linux-musl`, deploy to `kasou` (`/mnt/HDD/Drive1/entei-p2p/`), stop/retire old `freenet.service` | Live `kasou` Master Node online, Join Gate rejects outsiders, Owner MasterControl DROP verified |
| **Phase 4: Freenet Removal & App Wiring** | Delete all 10 Freenet crates/submodule & `@freenetorg/freenet-stdlib`; wire `src-tauri/src/p2p_node.rs` + thin `apps/web/src/features/p2p/` into Home / Profile / Onboarding / Settings; keep existing `identity.json` & Discord OAuth | Web build + Rust tests + Android `aarch64` compile green; **APK size measured (~50–70 MB target)** |
| **Phase 5: Build-Gate E2E & Real-Device Proof** | Update fail-fast `verify:p2p-invariants` build gate (zero dup, zero loss, Master physical DROP + no resurrection, cold-cache < 2s, 18× profile/UID/avatar rotation, upgrade + 1–2 version rollback) + verify live on **Windows + Android real device** | Build gate `EXIT=0`, Windows↔Android live post/comment/like/profile/Master-DROP proven with screenshots & trace |

---

## 9. Open Decisions (Confirm Before Phase 1)

1. **Relay Independence**: Start with `iroh`'s standard public relay fallback (fastest, zero ops, still end-to-end QUIC encrypted + Join Gate locked) and optionally add a self-hosted `iroh-relay` on `kasou` later, OR self-host `iroh-relay` on `kasou` from Day 1? *(Recommended: start with standard `iroh` direct-first + relay fallback; all traffic is E2E encrypted & Join-Gate authenticated so relays see only ciphertext.)*
2. **Existing `size optimization` (`opt-level="s"` + `isShrinkResources` + `useLegacyPackaging`)**: Keep those 2 clean commits as part of the slimming baseline? *(Recommended: Yes — stacks on top of Freenet removal to get APK down into the ~40–55 MB range!)*
