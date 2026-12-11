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

/** Which concrete action `handleSyncSubtitle` should take. */
export type SubtitleSyncRoute =
  | { kind: 'sub-to-sub' }
  | { kind: 'sub-to-audio' }
  | { kind: 'toast'; reason: 'audio-unavailable' | 'no-reference' };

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
 * - Everything else keeps its previous route.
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
  if (torrentSessionActive && mode === 'audio') {
    return { kind: 'toast', reason: 'audio-unavailable' };
  }
  if (torrentSessionActive || mode === 'subtitle') {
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
  return { kind: 'sub-to-audio' };
}
