// SPDX-License-Identifier: Apache-2.0
// Pure-logic tests for the Android native-subtitle handoff
// (features/player/native-subtitle.ts):
//
// On Android the engine renders the active cue inside its own surface, so the
// web layer has to hand it a subtitle file instead of painting DOM text over
// the picture. Two things must be exact or the engine shows the wrong thing:
//   - the FORMAT, because libass parses ASS and SRT through different readers,
//     and an ASS payload staged as `.srt` renders its headers as dialogue;
//   - the TIMES, because mpv applies `sub-delay` itself, so a payload that had
//     the offset baked in would shift the subtitles twice.

import { describe, expect, it } from 'bun:test';
import {
  MAX_NATIVE_SUBTITLE_CHARS,
  buildNativeSubtitle,
  buildSrtFromCues,
  detectSubtitleFormat,
} from '../src/features/player/native-subtitle';

const cues = [
  { start: 0, end: 2.5, text: '狼は厳しく追い払います' },
  { start: 3661.25, end: 3663, text: 'あれ' },
];

describe('detectSubtitleFormat', () => {
  it('recognises ASS by its script info header', () => {
    expect(detectSubtitleFormat('[Script Info]\nTitle: x\n')).toBe('ass');
  });

  it('recognises ASS by a Dialogue line alone (no header)', () => {
    expect(
      detectSubtitleFormat('Dialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,あれ'),
    ).toBe('ass');
  });

  it('recognises WebVTT and tolerates a BOM', () => {
    expect(detectSubtitleFormat('\uFEFFWEBVTT\n\n00:00.000 --> 00:02.000\nあれ')).toBe(
      'vtt',
    );
  });

  it('falls back to SRT', () => {
    expect(detectSubtitleFormat('1\n00:00:00,000 --> 00:00:02,000\nあれ\n')).toBe('srt');
  });

  it('does not mistake a Dialogue mention in cue text for ASS', () => {
    expect(detectSubtitleFormat('1\n00:00:00,000 --> 00:00:02,000\nDialogue: とは\n')).toBe(
      'srt',
    );
  });
});

describe('buildSrtFromCues', () => {
  it('serialises index, timestamps and text', () => {
    const srt = buildSrtFromCues(cues);
    expect(srt).toContain('1\n00:00:00,000 --> 00:00:02,500\n狼は厳しく追い払います');
    expect(srt).toContain('2\n01:01:01,250 --> 01:01:03,000\nあれ');
  });

  it('strips ASS override tags and expands hard line breaks', () => {
    const srt = buildSrtFromCues([
      { start: 1, end: 2, text: '{\\an8\\b1}あれ\\Nこれ' },
    ]);
    expect(srt).toContain('あれ\nこれ');
    expect(srt).not.toContain('{\\an8');
  });

  it('renumbers after dropping a cue that is all tags', () => {
    const srt = buildSrtFromCues([
      { start: 0, end: 1, text: '{\\an8}' },
      { start: 1, end: 2, text: 'のこり' },
    ]);
    expect(srt.startsWith('1\n')).toBe(true);
    expect(srt).toContain('1\n00:00:01,000 --> 00:00:02,000\nのこり');
  });

  it('returns an empty string when nothing survives', () => {
    expect(buildSrtFromCues([])).toBe('');
    expect(buildSrtFromCues([{ start: 0, end: 1, text: '   ' }])).toBe('');
  });
});

describe('buildNativeSubtitle', () => {
  it('prefers the source text and its detected format', () => {
    const payload = buildNativeSubtitle('[Script Info]\nDialogue: 0,0:00:01.00,', []);
    expect(payload).toEqual({
      content: '[Script Info]\nDialogue: 0,0:00:01.00,',
      format: 'ass',
    });
  });

  it('falls back to an SRT rebuilt from cues (engine-extracted tracks)', () => {
    const payload = buildNativeSubtitle(null, cues);
    expect(payload?.format).toBe('srt');
    expect(payload?.content).toContain('狼は厳しく追い払います');
  });

  it('returns null for "no subtitles"', () => {
    expect(buildNativeSubtitle(null, [])).toBeNull();
    expect(buildNativeSubtitle('   ', [])).toBeNull();
  });

  it('refuses text past the plugin size cap instead of staging it', () => {
    expect(buildNativeSubtitle('x'.repeat(MAX_NATIVE_SUBTITLE_CHARS + 1), [])).toBeNull();
  });
});
