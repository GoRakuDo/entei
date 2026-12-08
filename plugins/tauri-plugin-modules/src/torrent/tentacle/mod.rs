//! Entei's RAM-only torrent streaming engine (the `Tentacle` port).
//!
//! `RamPieceStore` is the design §3.1 memory backend: torrent pieces land in RAM
//! as 256 KiB chunks and are LRU-evicted under a process-wide budget. The
//! [`chunk_pool`] and [`unit_set`] submodules are its two supporting data
//! structures; [`piece_store`] is the `TorrentStorage` the session holds.

pub mod chunk_pool;
pub mod piece_store;
pub mod shield;
pub mod streamer;
pub mod unit_set;

pub use piece_store::{
    GlobalRamBudget, PieceState, RamPieceRegistry, RamPieceStore, RamPieceStoreFactory,
    SelectedFileRange,
};
pub use shield::{
    AdaptiveShield, ShieldSnapshot, ShieldTransition, IDLE_TIMEOUT_FAST, IDLE_TIMEOUT_STRICT,
    SHIELD_CAP_SECS, SHIELD_STEP_SECS,
};
pub use streamer::{ConsumerEwma, StallRisk, Streamer, StreamerSnapshot};
