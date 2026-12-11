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
 * - `auto` with a Web-Audio-undecodable container (MKV, TS, …): sub-to-sub
 *   when a reference subtitle exists, otherwise toast the existing
 *   "audio unavailable" message. Never attempts the full-media read.
 * - `audio` with an undecodable container: toast the same message.
 * - Everything else keeps its previous route.
 */
export function routeSubtitleSync(args: {
  mode: 'subtitle' | 'audio' | 'auto';
  torrentSessionActive: boolean;
  hasReferenceText: boolean;
  mediaUrl: string | null;
}): SubtitleSyncRoute {
  const { mode, torrentSessionActive, hasReferenceText, mediaUrl } = args;
  if (torrentSessionActive && mode === 'audio') {
    return { kind: 'toast', reason: 'audio-unavailable' };
  }
  if (torrentSessionActive || mode === 'subtitle') {
    return hasReferenceText
      ? { kind: 'sub-to-sub' }
      : { kind: 'toast', reason: 'no-reference' };
  }
  // Local file path.
  if (mediaUrl && !isWebAudioDecodableFile(mediaUrl)) {
    if (mode === 'audio') return { kind: 'toast', reason: 'audio-unavailable' };
    return hasReferenceText
      ? { kind: 'sub-to-sub' }
      : { kind: 'toast', reason: 'audio-unavailable' };
  }
  return { kind: 'sub-to-audio' };
}
