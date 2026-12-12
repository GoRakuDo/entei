// SPDX-License-Identifier: Apache-2.0
//
// Decision table for `handleSyncSubtitle` (LazySync — "Sinkron Subtitle").
//
// Extracted from PlayerApp so the OOM-gate matrix can be exercised as a pure
// function (see tests/subtitle-sync-gate.test.ts). The caller still performs
// the actual work (parse / sync / toast) — this module only picks the path.
//
// The YouTube early-return and the missing-subtitle early-return stay inside
// PlayerApp: they are checked before the router is consulted.

import { isWebAudioDecodableFile } from './audio-decoder';

/**
 * An embedded subtitle track is only a trustworthy reference when it covers
 * the runtime densely enough. libmpv exposes the top-most rendered ASS event
 * only, so a heavily overlapped track yields far fewer cues than it has
 * events (measured: 98 of 261 on a 24-minute episode). A thin extraction is
 * therefore NOT used as the sync reference — the caller falls back to
 * audio-based sync instead.
 *
 * `durationSec <= 0` / non-finite (duration not yet known) degrades to the
 * absolute floor alone, so an unknown runtime never blocks a dense track.
 */
export function shouldUseEmbeddedAsReference(
  cueCount: number,
  durationSec: number,
): boolean {
  // Absolute floor: below this the track is too sparse to anchor a sync
  // regardless of runtime.
  if (cueCount < 30) return false;
  if (!Number.isFinite(durationSec) || durationSec <= 0) return true;
  // Density floor: ~1 cue per 30 s of runtime. A 24-min episode (1422 s)
  // needs >= 48 cues; the measured 73–98 clears it, a sparse 20 does not.
  return cueCount >= durationSec / 30;
}

/** Which concrete action `handleSyncSubtitle` should take. */
export type SubtitleSyncRoute =
  | { kind: 'sub-to-sub' }
  | { kind: 'sub-to-audio' }
  | {
      kind: 'toast';
      reason: 'audio-unavailable' | 'no-reference' | 'media-unavailable';
    };

/**
 * Pick the sync route for the current mode + media + reference state.
 *
 * - `auto` with a physical path: libmpv drives the sync (audio OR embedded
 *   subtitle), so the Web-Audio-undecodable gate is skipped — an MKV is as
 *   reachable as an MP4.
 * - `auto` with only a `blob:` / `asset:` URL (no absolute path): fall back to
 *   the legacy Web-Audio pipeline, which still gates on the container.
 * - `hasEmbeddedSubtitle` folds into the sub-to-sub decision so `auto` can
 *   ride an embedded track even without a user-picked reference.
 * - `audio` with an undecodable container AND no physical path: toast the
 *   existing "audio unavailable" message.
 * - No media at all (no absolute path AND no URL): both audio paths have
 *   nothing to decode, so the toast names that cause — `media-unavailable` —
 *   instead of claiming the subtitle reference is missing.
 * - Everything else keeps its previous route.
 *
 * Torrent sessions are NOT excluded from audio sync any more. The relay URL
 * (`http://127.0.0.1:<port>/…`) is libmpv-reachable, so the engine decodes the
 * audio track straight from it; the caller caps that path to the HEAD window so
 * a still-downloading file is never pulled from its tail (see
 * `handleSyncSubtitle`). A reference subtitle still wins over audio.
 *
 * Both new flags default to `false` so existing callers keep the exact
 * pre-libmpv decision table (see tests/subtitle-sync-oom-guard.test.ts).
 */
export function routeSubtitleSync(args: {
  mode: 'subtitle' | 'audio' | 'auto';
  torrentSessionActive: boolean;
  hasReferenceText: boolean;
  mediaUrl: string | null;
  /** Caller holds an absolute local path (libmpv-reachable). Default false. */
  hasPhysicalPath?: boolean;
  /** libmpv reports at least one embedded subtitle track. Default false. */
  hasEmbeddedSubtitle?: boolean;
}): SubtitleSyncRoute {
  const {
    mode,
    torrentSessionActive,
    hasReferenceText,
    mediaUrl,
    hasPhysicalPath = false,
    hasEmbeddedSubtitle = false,
  } = args;
  // Embedded tracks count as a reference: `auto` can sync sub-to-sub against
  // them without the user picking a sidecar file.
  const hasReference = hasReferenceText || hasEmbeddedSubtitle;
  // Torrent: the relay URL is libmpv-reachable, so audio sync is available.
  // A reference subtitle still wins; an EXPLICIT `audio` mode keeps ignoring
  // it, exactly like the local-file branch below. An explicit `subtitle` mode
  // with nothing to sync against still toasts `no-reference`.
  if (torrentSessionActive) {
    if (mode === 'audio') return { kind: 'sub-to-audio' };
    if (hasReference) return { kind: 'sub-to-sub' };
    return mode === 'subtitle'
      ? { kind: 'toast', reason: 'no-reference' }
      : { kind: 'sub-to-audio' };
  }
  if (mode === 'subtitle') {
    return hasReference
      ? { kind: 'sub-to-sub' }
      : { kind: 'toast', reason: 'no-reference' };
  }
  // Local file path. With an absolute path libmpv owns decoding, so the
  // Chromium-container gate is only consulted for URL-only sources.
  if (
    !hasPhysicalPath &&
    mediaUrl &&
    !isWebAudioDecodableFile(mediaUrl)
  ) {
    if (mode === 'audio') return { kind: 'toast', reason: 'audio-unavailable' };
    return hasReference
      ? { kind: 'sub-to-sub' }
      : { kind: 'toast', reason: 'audio-unavailable' };
  }
  // `auto` with an embedded track can sync sub-to-sub even against a decodable
  // container (or with no URL at all) — the reference already lives in the file.
  if (mode === 'auto' && hasEmbeddedSubtitle) {
    return { kind: 'sub-to-sub' };
  }
  // Reaching here means the route is audio-based, which needs a readable
  // source. With neither an absolute path nor a URL the Player holds no media
  // (nothing opened yet, or the pick was cleared) — report THAT, not a missing
  // subtitle reference. `sub-to-sub` needs no media at all, which is why this
  // check sits after the subtitle branches and not before them.
  if (!hasPhysicalPath && !mediaUrl) {
    return { kind: 'toast', reason: 'media-unavailable' };
  }
  return { kind: 'sub-to-audio' };
}

/**
 * Whether the sparse-embedded INFO toast may fire.
 *
 * The toast announces an audio fallback ("syncing to audio instead"), so it is
 * only truthful when the route actually BECAME `sub-to-audio`. Announcing it
 * before the route was known contradicted two modes: `subtitle` without a
 * reference ends on a `no-reference` toast (no audio sync happens) and
 * `subtitle` with a reference syncs sub-to-sub against that reference (again no
 * audio). The caller traces `embedded_subtitle_too_sparse` either way — this
 * predicate gates the user-visible announcement alone.
 */
export function shouldAnnounceEmbeddedSparseFallback(args: {
  route: SubtitleSyncRoute;
  embeddedCueCount: number;
  embeddedUsableAsReference: boolean;
}): boolean {
  return (
    args.route.kind === 'sub-to-audio' &&
    args.embeddedCueCount > 0 &&
    !args.embeddedUsableAsReference
  );
}
