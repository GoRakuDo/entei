/**
 * SubtitlePanel — accessible-name language contract.
 * ---------------------------------------------------------------------------
 * Each cue row is a `<button>` whose accessible name is built from the
 * INTERPRETED cue text (`aria-label`). The document language is `id`
 * (Indonesian), so without a `lang` on the button itself a screen reader
 * pronounces the Japanese line with Indonesian phonetics — the `<span>` lang
 * alone does not fix the button's accessible name.
 *
 * The rule: every element that carries cue text in its accessible name must
 * carry `lang={resolveSubtitleLang(subtitleLang, displayText)}` — the known
 * track language wins, the text heuristic is the fallback.
 * --------------------------------------------------------------------------- */

import { describe, it, expect, vi, beforeEach, afterEach } from 'bun:test';
import { render, cleanup } from '@testing-library/react';
import { SubtitlePanel } from '@/components/player/SubtitlePanel';
import type { SubtitleCue } from '@/features/player/subtitle-reader';

function cues(): SubtitleCue[] {
  return [{ id: 0, start: 1, end: 2, text: '私の部屋に来て' }];
}

function props() {
  return {
    cues: cues(),
    activeCueId: null as number | null,
    onCueClick: vi.fn(),
    seekToLabel: 'Seek to',
  };
}

beforeEach(() => {
  global.ResizeObserver = vi.fn(function () {
    return { observe: vi.fn(), unobserve: vi.fn(), disconnect: vi.fn() };
  });
  window.matchMedia =
    window.matchMedia ||
    vi.fn().mockImplementation(() => ({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('SubtitlePanel — cue button language', () => {
  it('tags the aria-label-bearing button with the known track language', () => {
    const { container } = render(
      <SubtitlePanel {...props()} subtitleLang="ja" />,
    );
    const button = container.querySelector<HTMLElement>('[data-cue-id]');
    expect(button).not.toBeNull();
    expect(button!.getAttribute('aria-label')).toContain('私の部屋に来て');
    // The accessible name must be read as Japanese, not as the document `id`.
    expect(button!.getAttribute('lang')).toBe('ja');
  });

  it('tags the visible text span with the same language', () => {
    const { container } = render(
      <SubtitlePanel {...props()} subtitleLang="ja" />,
    );
    const text = container.querySelector<HTMLElement>(
      '.entei-subtitle-cue-text',
    );
    expect(text?.getAttribute('lang')).toBe('ja');
  });

  it('falls back to the text heuristic when the track language is unknown', () => {
    const { container } = render(<SubtitlePanel {...props()} />);
    const button = container.querySelector<HTMLElement>('[data-cue-id]');
    // CJK heuristic (kana present ⇒ Japanese) — never the document `id`.
    expect(button!.getAttribute('lang')).toBe('ja');
    expect(button!.getAttribute('lang')).not.toBe('id');
  });

  it('marks a non-CJK cue as untagged (no bogus lang)', () => {
    const { container } = render(
      <SubtitlePanel
        {...props()}
        cues={[{ id: 0, start: 0, end: 1, text: 'Hello there' }]}
      />,
    );
    const button = container.querySelector<HTMLElement>('[data-cue-id]');
    expect(button!.hasAttribute('lang')).toBe(false);
  });
});
