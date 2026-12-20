//! Entei Freenet timeline contract — convergent P2P post grow-set.
//!
//! One contract instance is the whole public timeline. Every peer publishes the
//! same contract key (derived from this code hash + empty parameters), so any
//! node can read, update, and gossip the timeline without a central server.
//!
//! ## State
//!
//! State is a bare JSON array of [`EnteiPost`] — newest-first, at most
//! [`MAX_POSTS`] entries:
//!
//! ```json
//! [{"id":"<blake3 hex>","author":"@handle","message":"...","created_at":1730000000000}]
//! ```
//!
//! `created_at` is epoch **milliseconds** (what the client sends and what
//! `TimelinePost.createdAt` holds). The number is only ever compared with other
//! `created_at` values, so the unit matters for ordering humans expect, not for
//! trust: any consistent unit would converge, but milliseconds is the one on the
//! wire. (An earlier revision of this doc said "seconds" while the client sent
//! milliseconds; the code was always milliseconds and the doc was wrong.)
//!
//! ## Delta
//!
//! A delta is either a single post object or an array of posts (`parse_posts`
//! accepts both, so a full-state sync and a one-post delta share one code path).
//! The client builds the `id` itself — this contract does not compute it, so a
//! post's identity is whatever the author put in `id`.
//!
//! ## Convergence
//!
//! `update_state` is an idempotent commutative monoid over the post set:
//!
//! 1. **dedup by `id`** (grow-set, like Raven's `user-shard`);
//! 2. when two *different* bodies claim the same `id`, the winner is chosen by
//!    the total order `(created_at, author, message)` — a pure function of the
//!    two records, never of arrival order, so replicas cannot diverge;
//! 3. sort by `(created_at, id)` descending and truncate to [`MAX_POSTS`].
//!
//! Order-independence and idempotence hold because steps 1–3 are all functions
//! of the merged *set*, not of the sequence it was folded in.
//!
//! ## Not implemented (deliberately)
//!
//! **Signatures / authorization are omitted** in this minimal contract. There is
//! no `author` ↔ key binding, so a peer can currently publish a post under any
//! `author` string, and nobody can stop it. Ordering, sizing and dedup are
//! protected; *authorship* is not. The follow-up work is to parameterize the
//! contract (or carry per-post signature bytes into [`EnteiPost`]) and reject any
//! post whose signature does not verify against its claimed author key. Do that
//! before the timeline is treated as non-forgeable — it changes the post wire
//! format and therefore the contract key, so it is a deliberate rotation.

use freenet_stdlib::prelude::*;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

/// Retention window: the newest N posts survive. Raven's user-shard policy
/// (~200) applied to a single shared timeline.
pub const MAX_POSTS: usize = 200;

/// Upper bound on a post body, in UTF-8 **bytes**.
///
/// Why bytes and not characters: this is a size limit on what every replica has
/// to store and gossip, and bytes are what cost memory and bandwidth. A
/// character limit would let one peer's 360 CJK characters (1 080 bytes) occupy
/// three times the space of another's 360 ASCII ones.
///
/// `360` matches the UI's per-post character limit
/// (`TIMELINE_POST_MAX_LENGTH` in `apps/web/src/features/timeline/`). The two
/// are deliberately the same number and NOT the same unit, so a post at the UI
/// limit is only rejected when it is also 360 bytes or shorter — i.e. Japanese
/// text fills the budget sooner than Latin text. The client truncates to this
/// byte budget before publishing (see `normalizePost`), so a normal post never
/// reaches the rejection path; the limit exists to bound a hostile or buggy
/// peer, not to police the composer.
pub const MAX_MESSAGE_BYTES: usize = 360;

/// Upper bound on an author string, in UTF-8 bytes. A handle is a slug of a
/// display name (`@kitsune_a9k2`), so 64 bytes is generous for any real name and
/// far short of what a peer could otherwise stuff into the state.
pub const MAX_AUTHOR_BYTES: usize = 64;

/// One timeline post, exactly as it travels over the wire.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct EnteiPost {
    /// Client-chosen identity. The client derives it (blake3 over the author,
    /// message and timestamp) so the same post from two peers dedups.
    pub id: String,
    /// Author handle / display key, at most [`MAX_AUTHOR_BYTES`] UTF-8 bytes.
    /// UNAUTHENTICATED — see the module docs.
    pub author: String,
    /// Post body, at most [`MAX_MESSAGE_BYTES`] UTF-8 bytes.
    pub message: String,
    /// Unix epoch **milliseconds** (client clock). Used only for ordering, never
    /// for trust.
    pub created_at: u64,
}

/// The timeline contract. Stateless struct; all data lives in `State`.
pub struct EnteiTimelineContract;

/// Newest-first ordering: `created_at` descending, `id` descending as a total
/// tie-break (there is no monotonic clock inside a contract, so ties must be
/// broken by data).
fn newest_first(a: &EnteiPost, b: &EnteiPost) -> std::cmp::Ordering {
    b.created_at
        .cmp(&a.created_at)
        .then_with(|| b.id.cmp(&a.id))
}

/// Deterministic winner when two records share one `id` but differ in body.
/// Compares a total order over the records themselves, so every replica picks
/// the same one regardless of which arrived first.
fn post_wins(candidate: &EnteiPost, current: &EnteiPost) -> bool {
    (candidate.created_at, &candidate.author, &candidate.message)
        > (current.created_at, &current.author, &current.message)
}

/// A post is well-formed iff:
///
/// - its `id` is non-empty after trimming — this keeps an empty id from
///   collapsing every future post into one dedup slot;
/// - its `author` is non-empty after trimming and at most
///   [`MAX_AUTHOR_BYTES`] bytes;
/// - its `message` is non-empty after trimming and at most
///   [`MAX_MESSAGE_BYTES`] bytes.
///
/// The byte caps are what stop one peer from making every replica hold an
/// arbitrarily large state: `MAX_POSTS` bounds the count, these bound the size.
pub fn post_is_valid(post: &EnteiPost) -> bool {
    let author = post.author.trim();
    let message = post.message.trim();
    !post.id.trim().is_empty()
        && !author.is_empty()
        && author.len() <= MAX_AUTHOR_BYTES
        && !message.is_empty()
        && message.len() <= MAX_MESSAGE_BYTES
}

fn posts_are_valid(posts: &[EnteiPost]) -> bool {
    posts.len() <= MAX_POSTS && posts.iter().all(post_is_valid)
}

/// Decode post bytes. Accepts a JSON array (state / batched delta) or a single
/// JSON object (the one-post delta the client sends). Empty bytes decode to an
/// empty set so an uninitialized contract can be updated in place.
pub fn parse_posts(bytes: &[u8]) -> Result<Vec<EnteiPost>, ContractError> {
    if bytes.is_empty() {
        return Ok(Vec::new());
    }
    if let Ok(posts) = serde_json::from_slice::<Vec<EnteiPost>>(bytes) {
        return Ok(posts);
    }
    let single: EnteiPost =
        serde_json::from_slice(bytes).map_err(|e| ContractError::Deser(e.to_string()))?;
    Ok(vec![single])
}

/// Validate delta bytes (a post object or a post array) and return the posts.
/// Same rules as `validate_state`, applied to the incoming side. An oversized or
/// otherwise invalid post fails the whole delta closed ([`ContractError::InvalidDelta`])
/// rather than being silently dropped: a peer sending it is misbehaving, and
/// dropping would make two replicas disagree on what the delta meant.
pub fn validate_delta(bytes: &[u8]) -> Result<Vec<EnteiPost>, ContractError> {
    let posts = parse_posts(bytes)?;
    if !posts_are_valid(&posts) {
        return Err(ContractError::InvalidDelta);
    }
    Ok(posts)
}

/// Canonical merge: dedup by `id` (deterministic body winner), sort newest-first,
/// truncate to [`MAX_POSTS`]. Pure and idempotent, so fold order is irrelevant.
pub fn normalize_posts(posts: impl IntoIterator<Item = EnteiPost>) -> Vec<EnteiPost> {
    let mut by_id: BTreeMap<String, EnteiPost> = BTreeMap::new();
    for post in posts {
        match by_id.get(&post.id) {
            Some(current) if !post_wins(&post, current) => {}
            _ => {
                by_id.insert(post.id.clone(), post);
            }
        }
    }
    let mut out: Vec<EnteiPost> = by_id.into_values().collect();
    out.sort_by(newest_first);
    out.truncate(MAX_POSTS);
    out
}

fn encode(posts: &[EnteiPost]) -> Result<Vec<u8>, ContractError> {
    serde_json::to_vec(posts).map_err(|e| ContractError::Deser(e.to_string()))
}

#[contract]
impl ContractInterface for EnteiTimelineContract {
    fn validate_state(
        _parameters: Parameters<'static>,
        state: State<'static>,
        _related: RelatedContracts<'static>,
    ) -> Result<ValidateResult, ContractError> {
        let bytes = state.as_ref();
        // An unwritten contract has no state yet; that is valid, not an error.
        if bytes.is_empty() {
            return Ok(ValidateResult::Valid);
        }
        let posts = parse_posts(bytes)?;
        if !posts_are_valid(&posts) {
            return Ok(ValidateResult::Invalid);
        }
        // Uniqueness is what `update_state` guarantees by dedup; enforcing it
        // here keeps the two halves of the contract agreeing on "valid state".
        let mut seen = std::collections::HashSet::with_capacity(posts.len());
        for post in &posts {
            if !seen.insert(post.id.as_str()) {
                return Ok(ValidateResult::Invalid);
            }
        }
        Ok(ValidateResult::Valid)
    }

    fn update_state(
        _parameters: Parameters<'static>,
        state: State<'static>,
        data: Vec<UpdateData<'static>>,
    ) -> Result<UpdateModification<'static>, ContractError> {
        let mut posts = parse_posts(state.as_ref())?;
        if !posts_are_valid(&posts) {
            return Err(ContractError::InvalidState);
        }

        for update in data {
            // Related-contract variants carry no timeline data; this contract
            // has no dependencies, so ignoring them is correct rather than lossy.
            match update {
                UpdateData::State(s) => posts.extend(validate_delta(s.as_ref())?),
                UpdateData::Delta(d) => posts.extend(validate_delta(d.as_ref())?),
                UpdateData::StateAndDelta { state, delta } => {
                    posts.extend(validate_delta(state.as_ref())?);
                    posts.extend(validate_delta(delta.as_ref())?);
                }
                _ => {}
            }
        }

        let merged = normalize_posts(posts);
        let new_state = State::from(encode(&merged)?);
        Ok(UpdateModification::valid(new_state))
    }

    /// Summary = the sorted list of post ids (a few thousand bytes at most)
    /// instead of the state itself. A state-sized summary would defeat delta
    /// computation, which the stdlib explicitly forbids.
    fn summarize_state(
        _parameters: Parameters<'static>,
        state: State<'static>,
    ) -> Result<StateSummary<'static>, ContractError> {
        let posts = parse_posts(state.as_ref())?;
        let mut ids: Vec<&str> = posts.iter().map(|p| p.id.as_str()).collect();
        ids.sort_unstable();
        ids.dedup();
        let bytes = serde_json::to_vec(&ids).map_err(|e| ContractError::Deser(e.to_string()))?;
        Ok(StateSummary::from(bytes))
    }

    /// `state_delta_from_request`: return only the posts the requester's summary
    /// does not name. An up-to-date peer gets a literally empty delta (zero
    /// bytes), which the network reads as "converged".
    fn get_state_delta(
        _parameters: Parameters<'static>,
        state: State<'static>,
        summary: StateSummary<'static>,
    ) -> Result<StateDelta<'static>, ContractError> {
        let posts = parse_posts(state.as_ref())?;
        let known: Vec<String> = if summary.as_ref().is_empty() {
            Vec::new()
        } else {
            serde_json::from_slice(summary.as_ref())
                .map_err(|e| ContractError::Deser(e.to_string()))?
        };
        let known: std::collections::HashSet<String> = known.into_iter().collect();
        let missing: Vec<EnteiPost> = posts
            .into_iter()
            .filter(|post| !known.contains(&post.id))
            .collect();
        if missing.is_empty() {
            return Ok(StateDelta::from(vec![]));
        }
        Ok(StateDelta::from(encode(&missing)?))
    }
}
