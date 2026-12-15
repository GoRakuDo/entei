import { describe, expect, it } from 'bun:test';
import { SUBTITLE_ACCEPT } from '../src/features/player/media-url';
import {
  detectFormat,
  detectSubtitleLang,
  findActiveCue,
  mergeRollingCues,
  normalizeSubtitleLangTag,
  parseSubtitle,
  resolveSubtitleLang,
  validateSubtitle,
  type SubtitleCue,
} from '../src/features/player/subtitle-reader';

// ---------------------------------------------------------------------------
// SRT Parsing
// ---------------------------------------------------------------------------

describe('parseSubtitle — SRT', () => {
  it('parses a valid SRT file with multiple cues', () => {
    const srt = `1
00:00:01,000 --> 00:00:04,000
Hello world

2
00:00:05,000 --> 00:00:08,000
Second cue

3
00:00:09,500 --> 00:00:12,000
Third cue`;

    const result = parseSubtitle(srt);
    expect(result.format).toBe('srt');
    expect(result.cues).toHaveLength(3);
    expect(result.errors).toHaveLength(0);

    expect(result.cues[0]).toMatchObject({
      id: 0,
      start: 1,
      end: 4,
      text: 'Hello world',
    });
    expect(result.cues[1]).toMatchObject({
      id: 1,
      start: 5,
      end: 8,
      text: 'Second cue',
    });
    expect(result.cues[2]).toMatchObject({
      id: 2,
      start: 9.5,
      end: 12,
      text: 'Third cue',
    });
  });

  it('handles CRLF line endings', () => {
    const srt =
      '1\r\n00:00:01,000 --> 00:00:04,000\r\nHello\r\n\r\n2\r\n00:00:05,000 --> 00:00:08,000\r\nWorld';
    const result = parseSubtitle(srt);
    expect(result.cues).toHaveLength(2);
    expect(result.cues[0]!.text).toBe('Hello');
    expect(result.cues[1]!.text).toBe('World');
  });

  it('sorts cues by start time', () => {
    const srt = `2
00:00:05,000 --> 00:00:08,000
Second

1
00:00:01,000 --> 00:00:04,000
First`;

    const result = parseSubtitle(srt);
    expect(result.cues).toHaveLength(2);
    expect(result.cues[0]!.text).toBe('First');
    expect(result.cues[1]!.text).toBe('Second');
    // IDs reassigned after sort
    expect(result.cues[0]!.id).toBe(0);
    expect(result.cues[1]!.id).toBe(1);
  });

  it('strips HTML tags from SRT text', () => {
    const srt = `1
00:00:01,000 --> 00:00:04,000
<b>Bold</b> and <i>italic</i> text`;

    const result = parseSubtitle(srt);
    expect(result.cues[0]!.text).toBe('Bold and italic text');
  });

  it('reports error for invalid timing line', () => {
    const srt = `1
invalid timing
Hello`;

    const result = parseSubtitle(srt);
    expect(result.cues).toHaveLength(0);
    expect(result.errors.length).toBeGreaterThan(0);
    expect(result.errors[0]!.message).toContain('Invalid timing');
  });

  it('silently drops a zero/negative-length cue (not an error)', () => {
    const srt = `1
00:00:05,000 --> 00:00:01,000
End before start`;

    const result = parseSubtitle(srt);
    // The sync engine can clamp to a 0-length cue after a large shift;
    // such cues are dropped silently — no error, no rendered cue.
    expect(result.errors.length).toBe(0);
    expect(result.cues).toHaveLength(0);
  });

  it('VTT: silently drops a zero/negative-length cue (not an error)', () => {
    const vtt = `WEBVTT

00:00:00.000 --> 00:00:00.000
Zero cue

00:00:02.000 --> 00:00:04.000
Valid cue
`;
    const result = parseSubtitle(vtt);
    expect(result.errors.length).toBe(0);
    expect(result.cues).toHaveLength(1);
    expect(result.cues[0]?.text).toContain('Valid cue');
  });

  it('VTT: only zero/negative-length cues → empty result, no errors', () => {
    const vtt = `WEBVTT

00:00:01.000 --> 00:00:00.000
Backwards cue
`;
    const result = parseSubtitle(vtt);
    expect(result.errors.length).toBe(0);
    expect(result.cues).toHaveLength(0);
  });

  it('skips empty cue text without errors (YouTube music/silence gaps)', () => {
    const srt = `1
00:00:01,000 --> 00:00:04,000

2
00:00:05,000 --> 00:00:08,000
Valid`;

    const result = parseSubtitle(srt);
    // Empty cue is skipped silently — no error pushed
    expect(result.cues).toHaveLength(1);
    expect(result.cues[0]!.text).toBe('Valid');
    expect(result.errors).toHaveLength(0);
  });

  it('handles milliseconds with dot separator', () => {
    const srt = `1
00:00:01.500 --> 00:00:04.200
Dot separator`;

    const result = parseSubtitle(srt);
    expect(result.cues[0]!.start).toBe(1.5);
    expect(result.cues[0]!.end).toBe(4.2);
  });
});

// ---------------------------------------------------------------------------
// VTT Parsing
// ---------------------------------------------------------------------------

describe('parseSubtitle — VTT', () => {
  it('parses a valid VTT file', () => {
    const vtt = `WEBVTT

00:00:01.000 --> 00:00:04.000
Hello world

00:00:05.000 --> 00:00:08.000
Second cue`;

    const result = parseSubtitle(vtt);
    expect(result.format).toBe('vtt');
    expect(result.cues).toHaveLength(2);
    expect(result.errors).toHaveLength(0);

    expect(result.cues[0]).toMatchObject({
      start: 1,
      end: 4,
      text: 'Hello world',
    });
  });

  it('strips VTT header and NOTE blocks', () => {
    const vtt = `WEBVTT
Kind: captions
Language: en

NOTE
This is a comment

00:00:01.000 --> 00:00:04.000
After notes`;

    const result = parseSubtitle(vtt);
    expect(result.cues).toHaveLength(1);
    expect(result.cues[0]!.text).toBe('After notes');
  });

  it('strips STYLE blocks', () => {
    const vtt = `WEBVTT

STYLE
::cue { color: white; }

00:00:01.000 --> 00:00:04.000
Styled cue`;

    const result = parseSubtitle(vtt);
    expect(result.cues).toHaveLength(1);
    expect(result.cues[0]!.text).toBe('Styled cue');
  });

  it('handles cue identifiers', () => {
    const vtt = `WEBVTT

cue-1
00:00:01.000 --> 00:00:04.000
First cue

cue-2
00:00:05.000 --> 00:00:08.000
Second cue`;

    const result = parseSubtitle(vtt);
    expect(result.cues).toHaveLength(2);
    expect(result.cues[0]!.text).toBe('First cue');
    expect(result.cues[1]!.text).toBe('Second cue');
  });

  it('skips a trailing cue identifier with no timing line silently (no warning)', () => {
    // YouTube VTT can end right after a cue identifier (truncated tail).
    // This must be skipped like an empty cue text — no error surface
    // (2026-08-09: the old warning flooded the error box ~1788).
    const vtt = `WEBVTT

00:00:01.000 --> 00:00:04.000
Valid cue

1788`;

    const result = parseSubtitle(vtt);
    expect(result.cues).toHaveLength(1);
    expect(result.cues[0]!.text).toBe('Valid cue');
    expect(result.errors).toHaveLength(0);
  });

  it('skips a cue identifier whose next line is missing entirely', () => {
    const vtt = `WEBVTT

cue-1
00:00:01.000 --> 00:00:04.000
First cue

orphan-identifier`;

    const result = parseSubtitle(vtt);
    expect(result.cues).toHaveLength(1);
    expect(result.cues[0]!.text).toBe('First cue');
    expect(result.errors).toHaveLength(0);
  });

  it('reports error for invalid timing in VTT', () => {
    const vtt = `WEBVTT

not a timing line
Hello`;

    const result = parseSubtitle(vtt);
    expect(result.cues).toHaveLength(0);
    expect(result.errors.length).toBeGreaterThan(0);
  });

  it('sorts VTT cues by start time', () => {
    const vtt = `WEBVTT

00:00:05.000 --> 00:00:08.000
Second

00:00:01.000 --> 00:00:04.000
First`;

    const result = parseSubtitle(vtt);
    expect(result.cues[0]!.text).toBe('First');
    expect(result.cues[1]!.text).toBe('Second');
  });

  it('skips empty cue text silently in VTT (music/silence gaps)', () => {
    const vtt = `WEBVTT

00:00:01.000 --> 00:00:04.000
First

00:00:05.000 --> 00:00:08.000
Second`;

    const result = parseSubtitle(vtt);
    expect(result.cues).toHaveLength(2);
    expect(result.errors).toHaveLength(0);
  });

  it('skips empty cue text silently in VTT', () => {
    const vtt = `WEBVTT

00:00:01.000 --> 00:00:04.000

00:00:05.000 --> 00:00:08.000
Valid`;

    const result = parseSubtitle(vtt);
    expect(result.cues).toHaveLength(1);
    expect(result.cues[0]!.text).toBe('Valid');
    expect(result.errors).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Edge cases
// ---------------------------------------------------------------------------

describe('parseSubtitle — edge cases', () => {
  it('returns error for empty content', () => {
    const result = parseSubtitle('');
    expect(result.cues).toHaveLength(0);
    expect(result.format).toBeNull();
    expect(result.errors[0]!.message).toContain('Empty');
  });

  it('returns error for whitespace-only content', () => {
    const result = parseSubtitle('   \n  \n  ');
    expect(result.cues).toHaveLength(0);
    expect(result.errors[0]!.message).toContain('Empty');
  });

  it('handles cues with multi-line text', () => {
    const srt = `1
00:00:01,000 --> 00:00:04,000
Line one
Line two`;

    const result = parseSubtitle(srt);
    expect(result.cues).toHaveLength(1);
    expect(result.cues[0]!.text).toContain('Line one');
    expect(result.cues[0]!.text).toContain('Line two');
  });

  it('handles very large timestamp values', () => {
    const srt = `1
01:00:00,000 --> 02:30:00,000
One hour to two and a half hours`;

    const result = parseSubtitle(srt);
    expect(result.cues[0]!.start).toBe(3600);
    expect(result.cues[0]!.end).toBe(9000);
  });
});

// ---------------------------------------------------------------------------
// Same-start cue normalization (P1 maintenance fix)
// ---------------------------------------------------------------------------

describe('parseSubtitle — same-start cue normalization', () => {
  it('merges SRT cues sharing same start time into one cue', () => {
    const srt = `1
00:02:30,000 --> 00:02:32,000
お母さん 来てたんだ。

2
00:02:30,000 --> 00:02:33,500
ああ…。`;

    const result = parseSubtitle(srt);
    expect(result.cues).toHaveLength(1);
    expect(result.cues[0]!.text).toBe('お母さん 来てたんだ。 ああ…。');
    expect(result.cues[0]!.start).toBe(150);
    expect(result.cues[0]!.end).toBe(153.5);
    expect(result.cues[0]!.id).toBe(0);
  });

  it('uses max(end) when merging same-start cues with different ends', () => {
    const srt = `1
00:00:05,000 --> 00:00:08,000
First line

2
00:00:05,000 --> 00:00:10,000
Second line

3
00:00:05,000 --> 00:00:07,000
Third line`;

    const result = parseSubtitle(srt);
    expect(result.cues).toHaveLength(1);
    expect(result.cues[0]!.text).toBe('First line Second line Third line');
    expect(result.cues[0]!.end).toBe(10);
  });

  it('preserves source order for equal-start inputs', () => {
    const srt = `3
00:00:01,000 --> 00:00:04,000
Third

1
00:00:01,000 --> 00:00:03,000
First

2
00:00:01,000 --> 00:00:05,000
Second`;

    const result = parseSubtitle(srt);
    // Same start → merged into one cue, text preserves file order
    expect(result.cues).toHaveLength(1);
    expect(result.cues[0]!.text).toBe('Third First Second');
  });

  it('merges VTT cues sharing same start time', () => {
    const vtt = `WEBVTT

00:02:30.000 --> 00:02:32.000
お母さん 来てたんだ。

00:02:30.000 --> 00:02:33.500
ああ…。`;

    const result = parseSubtitle(vtt);
    expect(result.cues).toHaveLength(1);
    expect(result.cues[0]!.text).toBe('お母さん 来てたんだ。 ああ…。');
    expect(result.cues[0]!.end).toBe(153.5);
  });

  it('does NOT merge cues with different start times', () => {
    const srt = `1
00:00:01,000 --> 00:00:04,000
First

2
00:00:05,000 --> 00:00:08,000
Second`;

    const result = parseSubtitle(srt);
    expect(result.cues).toHaveLength(2);
    expect(result.cues[0]!.text).toBe('First');
    expect(result.cues[1]!.text).toBe('Second');
  });

  it('reindexes IDs after merge', () => {
    const srt = `1
00:00:01,000 --> 00:00:04,000
Standalone

2
00:00:05,000 --> 00:00:08,000
A

3
00:00:05,000 --> 00:00:09,000
B`;

    const result = parseSubtitle(srt);
    expect(result.cues).toHaveLength(2);
    expect(result.cues[0]!.id).toBe(0);
    expect(result.cues[1]!.id).toBe(1);
  });

  it('skips empty text during merge (only nonempty text is joined)', () => {
    const srt = `1
00:00:01,000 --> 00:00:04,000
First

2
00:00:01,000 --> 00:00:03,000
Second`;

    const result = parseSubtitle(srt);
    expect(result.cues).toHaveLength(1);
    expect(result.cues[0]!.text).toBe('First Second');
  });

  it('findActiveCue returns merged text for same-start cues', () => {
    const srt = `1
00:02:30,000 --> 00:02:32,000
お母さん 来てたんだ。

2
00:02:30,000 --> 00:02:33,500
ああ…。`;

    const result = parseSubtitle(srt);
    const active = findActiveCue(result.cues, 151);
    expect(active).not.toBeNull();
    expect(active!.text).toBe('お母さん 来てたんだ。 ああ…。');
  });

  it('handles three same-start cues', () => {
    const srt = `1
00:00:10,000 --> 00:00:12,000
A

2
00:00:10,000 --> 00:00:13,000
B

3
00:00:10,000 --> 00:00:11,500
C`;

    const result = parseSubtitle(srt);
    expect(result.cues).toHaveLength(1);
    expect(result.cues[0]!.text).toBe('A B C');
    expect(result.cues[0]!.end).toBe(13);
  });
});

// ---------------------------------------------------------------------------
// Literal <br> normalization (P1 maintenance fix)
// ---------------------------------------------------------------------------

describe('parseSubtitle — literal <br> normalization', () => {
  it('converts <br> to space in SRT', () => {
    const srt = `1
00:00:01,000 --> 00:00:04,000
Hello<br>world`;

    const result = parseSubtitle(srt);
    expect(result.cues[0]!.text).toBe('Hello world');
  });

  it('converts <br/> to space in SRT', () => {
    const srt = `1
00:00:01,000 --> 00:00:04,000
Hello<br/>world`;

    const result = parseSubtitle(srt);
    expect(result.cues[0]!.text).toBe('Hello world');
  });

  it('converts <br /> to space in SRT', () => {
    const srt = `1
00:00:01,000 --> 00:00:04,000
Hello<br />world`;

    const result = parseSubtitle(srt);
    expect(result.cues[0]!.text).toBe('Hello world');
  });

  it('converts <BR> (uppercase) to space in SRT', () => {
    const srt = `1
00:00:01,000 --> 00:00:04,000
Hello<BR>world`;

    const result = parseSubtitle(srt);
    expect(result.cues[0]!.text).toBe('Hello world');
  });

  it('converts <Br> (mixed case) to space in SRT', () => {
    const srt = `1
00:00:01,000 --> 00:00:04,000
Hello<Br>world`;

    const result = parseSubtitle(srt);
    expect(result.cues[0]!.text).toBe('Hello world');
  });

  it('converts <br> to space in VTT', () => {
    const vtt = `WEBVTT

00:00:01.000 --> 00:00:04.000
Hello<br>world`;

    const result = parseSubtitle(vtt);
    expect(result.cues[0]!.text).toBe('Hello world');
  });

  it('converts <br/> to space in VTT', () => {
    const vtt = `WEBVTT

00:00:01.000 --> 00:00:04.000
Hello<br/>world`;

    const result = parseSubtitle(vtt);
    expect(result.cues[0]!.text).toBe('Hello world');
  });

  it('preserves other HTML tags while normalizing <br>', () => {
    const srt = `1
00:00:01,000 --> 00:00:04,000
<b>Bold</b><br><i>italic</i>`;

    const result = parseSubtitle(srt);
    expect(result.cues[0]!.text).toBe('Bold italic');
  });
});

// ---------------------------------------------------------------------------
// HTML entity decoding (&nbsp;, &amp;, etc.)
// ---------------------------------------------------------------------------

describe('parseSubtitle — HTML entity decoding', () => {
  it('converts &nbsp; to space in SRT', () => {
    const srt = `1
00:00:01,000 --> 00:00:04,000
Hello&nbsp;world`;

    const result = parseSubtitle(srt);
    expect(result.cues[0]!.text).toBe('Hello world');
  });

  it('converts &#160; (numeric nbsp) to space in SRT', () => {
    const srt = `1
00:00:01,000 --> 00:00:04,000
Hello&#160;world`;

    const result = parseSubtitle(srt);
    expect(result.cues[0]!.text).toBe('Hello world');
  });

  it('converts &nbsp; (uppercase) to space in SRT', () => {
    const srt = `1
00:00:01,000 --> 00:00:04,000
Hello&nbsp;world`;

    const result = parseSubtitle(srt);
    expect(result.cues[0]!.text).toBe('Hello world');
  });

  it('preserves &lt; and &gt; as literal text in SRT', () => {
    const srt = `1
00:00:01,000 --> 00:00:04,000
a &lt; b &gt; c`;

    const result = parseSubtitle(srt);
    // &lt; and &gt; are NOT decoded — only &nbsp; class entities are decoded
    expect(result.cues[0]!.text).toBe('a &lt; b &gt; c');
  });

  it('preserves &amp; as literal text in SRT', () => {
    const srt = `1
00:00:01,000 --> 00:00:04,000
Tom &amp; Jerry`;

    const result = parseSubtitle(srt);
    // &amp; is NOT decoded — only &nbsp; class entities are decoded
    expect(result.cues[0]!.text).toBe('Tom &amp; Jerry');
  });

  it('converts &#xA0; (hex numeric nbsp) to space in SRT', () => {
    const srt = `1
00:00:01,000 --> 00:00:04,000
Hello&#xA0;world`;

    const result = parseSubtitle(srt);
    expect(result.cues[0]!.text).toBe('Hello world');
  });

  it('converts &nbsp; to space in VTT', () => {
    const vtt = `WEBVTT

00:00:01.000 --> 00:00:04.000
Hello&nbsp;world`;

    const result = parseSubtitle(vtt);
    expect(result.cues[0]!.text).toBe('Hello world');
  });

  it('handles multiple &nbsp; in a single cue', () => {
    const srt = `1
00:00:01,000 --> 00:00:04,000
A&nbsp;&nbsp;&nbsp;B`;

    const result = parseSubtitle(srt);
    // Multiple &nbsp; + whitespace normalization → single space
    expect(result.cues[0]!.text).toBe('A B');
  });

  it('preserves &lt;/&gt; as literal text, not as tags', () => {
    const srt = `1
00:00:01,000 --> 00:00:04,000
&lt;b&gt;not bold&lt;/b&gt;`;

    const result = parseSubtitle(srt);
    // &lt; and &gt; are preserved as literal text, not decoded to < >
    expect(result.cues[0]!.text).toBe('&lt;b&gt;not bold&lt;/b&gt;');
  });
});

// Format detection and validation
// ---------------------------------------------------------------------------

describe('detectFormat and validateSubtitle', () => {
  it('detects VTT, SRT, and ASS formats', () => {
    expect(detectFormat('WEBVTT\n\n00:00:01.000 --> 00:00:04.000\nHello')).toBe('vtt');
    expect(detectFormat('1\n00:00:01,000 --> 00:00:04,000\nHello')).toBe('srt');
    expect(detectFormat('[Script Info]\nTitle: Test')).toBe('ass');
    expect(detectFormat('random text')).toBeNull();
  });

  it('returns no errors for valid SRT and errors for invalid content', () => {
    expect(validateSubtitle('1\n00:00:01,000 --> 00:00:04,000\nHello')).toHaveLength(0);
    expect(validateSubtitle('not valid').length).toBeGreaterThan(0);
  });

  it('keeps SRT, VTT, and ASS file admission', () => {
    expect(SUBTITLE_ACCEPT).toContain('.srt');
    expect(SUBTITLE_ACCEPT).toContain('.vtt');
    expect(SUBTITLE_ACCEPT).toContain('.ass');
  });
});

// ---------------------------------------------------------------------------

describe('parseSubtitle — ASS', () => {
  it('parses dialogue text, ASS escapes and tags', () => {
    const content = '[Script Info]\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:01.00,0:00:04.00,Default,,0,0,0,,{\\b1}Hello\\Nworld{\\b0}';
    const result = parseSubtitle(content);
    expect(result.format).toBe('ass');
    expect(result.errors).toHaveLength(0);
    expect(result.cues).toHaveLength(1);
    expect(result.cues[0]).toMatchObject({ start: 1, end: 4, text: 'Hello world' });
  });

  it('preserves commas in dialogue text', () => {
    const content = '[Script Info]\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:01.00,0:00:04.00,Default,,0,0,0,,Hello, world';
    expect(parseSubtitle(content).cues[0]?.text).toBe('Hello, world');
  });

  it('reports malformed ASS dialogue and drops non-positive cues', () => {
    const noFormat = parseSubtitle('[Script Info]\n[Events]\nDialogue: 0,0:00:01.00,0:00:04.00,Default,,0,0,0,,Text');
    expect(noFormat.cues).toHaveLength(0);
    expect(noFormat.errors.length).toBeGreaterThan(0);

    const zeroLength = parseSubtitle('[Script Info]\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:00.00,0:00:00.00,Default,,0,0,0,,Zero cue');
    expect(zeroLength.cues).toHaveLength(0);
    expect(zeroLength.errors).toHaveLength(1);
    expect(zeroLength.errors[0]?.message).toBe('No dialogue events found in ASS file');
  });
});

// ---------------------------------------------------------------------------
// P1.3a.1: findActiveCue — shared active-cue lookup
// ---------------------------------------------------------------------------

const cue = (
  id: number,
  start: number,
  end: number,
  text = '',
): SubtitleCue => ({
  id,
  start,
  end,
  text,
});

describe('findActiveCue', () => {
  it('returns null for empty cues array', () => {
    expect(findActiveCue([], 5)).toBeNull();
  });

  it('returns null when time is before all cues', () => {
    const cues = [cue(0, 2, 5, 'hello')];
    expect(findActiveCue(cues, 0)).toBeNull();
  });

  it('returns null when time is after all cues', () => {
    const cues = [cue(0, 2, 5, 'hello')];
    expect(findActiveCue(cues, 6)).toBeNull();
  });

  it('finds cue at start boundary (inclusive start)', () => {
    const cues = [cue(0, 2, 5, 'hello')];
    const result = findActiveCue(cues, 2);
    expect(result?.text).toBe('hello');
  });

  it('does NOT find cue at end boundary (exclusive end)', () => {
    const cues = [cue(0, 2, 5, 'hello')];
    expect(findActiveCue(cues, 5)).toBeNull();
  });

  it('finds cue in middle of range', () => {
    const cues = [cue(0, 2, 5, 'hello')];
    const result = findActiveCue(cues, 3.5);
    expect(result?.text).toBe('hello');
  });

  it('finds first overlapping cue when multiple overlap', () => {
    const cues = [cue(0, 0, 3, 'first'), cue(1, 1, 4, 'second')];
    const result = findActiveCue(cues, 2);
    expect(result?.text).toBe('first');
  });

  it('skips to later cue when earlier has ended', () => {
    const cues = [cue(0, 0, 2, 'first'), cue(1, 3, 5, 'second')];
    const result = findActiveCue(cues, 4);
    expect(result?.text).toBe('second');
  });

  it('returns null between non-overlapping cues', () => {
    const cues = [cue(0, 0, 2, 'first'), cue(1, 4, 6, 'second')];
    expect(findActiveCue(cues, 3)).toBeNull();
  });

  it('handles zero start time', () => {
    const cues = [cue(0, 0, 1, 'from start')];
    const result = findActiveCue(cues, 0);
    expect(result?.text).toBe('from start');
  });

  it('handles fractional timestamps', () => {
    const cues = [cue(0, 1.5, 3.7, 'fractional')];
    const result = findActiveCue(cues, 1.5);
    expect(result?.text).toBe('fractional');
    expect(findActiveCue(cues, 3.7)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Rolling (stacked) cue merge — SubsPlease ASS
// ---------------------------------------------------------------------------

describe('mergeRollingCues', () => {
  it('collapses a touching A → AB pair into one cue (start=A.start, dense-reindexed id)', () => {
    const cues = [
      cue(0, 12.0, 12.4, '生息する獲物の 量によって決まります'),
      cue(1, 12.4, 13.2, '生息する獲物の 量によって決まります 入るわけないか ごめん なんでもない'),
    ];
    const merged = mergeRollingCues(cues);
    expect(merged).toHaveLength(1);
    expect(merged[0]!.start).toBe(12.0);
    expect(merged[0]!.end).toBe(13.2);
    expect(merged[0]!.text).toBe(
      '生息する獲物の 量によって決まります 入るわけないか ごめん なんでもない',
    );
  });

  it('collapses a chain A → AB → ABC into a single cue', () => {
    const cues = [
      cue(0, 12.0, 12.4, 'A'),
      cue(1, 12.4, 12.8, 'A B'),
      cue(2, 12.8, 13.2, 'A B C'),
    ];
    const merged = mergeRollingCues(cues);
    expect(merged).toHaveLength(1);
    expect(merged[0]!.start).toBe(12.0);
    expect(merged[0]!.end).toBe(13.2);
    expect(merged[0]!.text).toBe('A B C');
  });

  it('keeps 2 cues when text is not a stacking (A → B)', () => {
    const cues = [cue(0, 12.0, 12.4, 'A'), cue(1, 12.4, 13.2, 'B')];
    const merged = mergeRollingCues(cues);
    expect(merged).toHaveLength(2);
    expect(merged[0]!.text).toBe('A');
    expect(merged[1]!.text).toBe('B');
  });

  it('keeps 2 cues when the gap exceeds 0.2 s', () => {
    const cues = [cue(0, 12.0, 12.4, 'A'), cue(1, 12.9, 13.4, 'A B')];
    const merged = mergeRollingCues(cues);
    expect(merged).toHaveLength(2);
  });

  it('does NOT merge when the text gets SHORTER (AB → A)', () => {
    const cues = [cue(0, 12.0, 12.4, 'A B'), cue(1, 12.4, 13.2, 'A')];
    const merged = mergeRollingCues(cues);
    expect(merged).toHaveLength(2);
    expect(merged[0]!.text).toBe('A B');
  });

  it('merges stacking that differs only by full-width / repeated whitespace', () => {
    const cues = [cue(0, 12.0, 12.4, 'あ い'), cue(1, 12.4, 13.2, 'あ　い う')];
    const merged = mergeRollingCues(cues);
    expect(merged).toHaveLength(1);
    // Raw next.text is kept (normalization is comparison-only).
    expect(merged[0]!.text).toBe('あ　い う');
  });

  it('keeps ids unique and start ascending after merge', () => {
    const cues = [
      cue(0, 1.0, 1.4, 'A'),
      cue(1, 1.4, 1.8, 'A B'),
      cue(2, 5.0, 6.0, 'Standalone'),
    ];
    const merged = mergeRollingCues(cues);
    expect(merged.map((c) => c.id)).toEqual([0, 1]);
    expect(merged.map((c) => c.start)).toEqual([1.0, 5.0]);
    const ids = new Set(merged.map((c) => c.id));
    expect(ids.size).toBe(merged.length);
  });
});

describe('parseSubtitle — rolling ASS merge (SubsPlease fixture)', () => {
  const assFragment = [
    '[Script Info]',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
    'Dialogue: 0,0:00:12.00,0:00:12.40,Default,,0,0,0,,生息する獲物の 量によって決まります',
    'Dialogue: 0,0:00:12.40,0:00:13.20,Default,,0,0,0,,生息する獲物の 量によって決まります 入るわけないか ごめん なんでもない',
  ].join('\n');

  it('returns merged cues directly from the parse entry point', () => {
    const result = parseSubtitle(assFragment);
    expect(result.format).toBe('ass');
    expect(result.cues).toHaveLength(1);
    expect(result.cues[0]!.start).toBe(12.0);
    expect(result.cues[0]!.end).toBe(13.2);
    expect(result.cues[0]!.text).toBe(
      '生息する獲物の 量によって決まります 入るわけないか ごめん なんでもない',
    );
  });

  it('merged cue is active across the whole span and carries full text for mining', () => {
    const result = parseSubtitle(assFragment);
    expect(findActiveCue(result.cues, 12.1)?.id).toBe(result.cues[0]!.id);
    expect(findActiveCue(result.cues, 13.0)?.text).toContain('入るわけないか');
    // Whole span is one cue — previously the 12.4 boundary split two cues.
    expect(findActiveCue(result.cues, 12.4)?.text).toContain('量によって決まります');
    expect(findActiveCue(result.cues, 13.2)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// YouTube ASR rolling-caption dedup
// ---------------------------------------------------------------------------

describe('parseSubtitle — YouTube ASR rolling-caption dedup', () => {
  /**
   * Helper: build a YouTube VTT snippet with ASR timing lines.
   * Each entry is [start, end, text].
   */
  const asrVTT = (
    cues: [string, string, string][],
  ): string => {
    const blocks = cues
      .map(
        ([start, end, text], i) =>
          `${i + 1}\n${start} --> ${end} align:start position:0%\n${text}`,
      )
      .join('\n\n');
    return `WEBVTT\n\n${blocks}`;
  };

  it('collapses rolling triple (empty → same → same+music) to one cue with extended end', () => {
    // Reproduces live YouTube ASR pattern (2026-08-21 evidence):
    // cue 1: very short window, same text
    // cue 2: very short window, same text  
    // cue 3: longer window, same text + [音楽]
    const vtt = asrVTT([
      ['00:00:01.040', '00:00:01.299', 'あいつら君が来るの楽しみにしてたんだぞ。…'],
      ['00:00:01.299', '00:00:01.309', 'あいつら君が来るの楽しみにしてたんだぞ。…'],
      [
        '00:00:01.309',
        '00:00:07.269',
        'あいつら君が来るの楽しみにしてたんだぞ。…\n[音楽]',
      ],
    ]);

    const result = parseSubtitle(vtt);
    // All 3 should collapse into 1 cue (same text, extended end)
    expect(result.cues).toHaveLength(1);
    expect(result.cues[0]!.text).toContain('あいつら君が来るの楽しみにしてたんだぞ。…');
    // End should be max of all three = 7.269
    expect(result.cues[0]!.end).toBeCloseTo(7.269, 3);
    // Start should be the earliest = 1.040
    expect(result.cues[0]!.start).toBeCloseTo(1.04, 3);
  });

  it('merges prefix-extension pair to fuller text', () => {
    // ASR mid-word split: cue A has partial text, cue B has the full sentence
    // that starts with A's text.
    const vtt = asrVTT([
      ['00:00:02.000', '00:00:03.500', 'こんにちは世界'],
      ['00:00:03.200', '00:00:06.000', 'こんにちは世界！元気ですか？'],
    ]);

    const result = parseSubtitle(vtt);
    expect(result.cues).toHaveLength(1);
    // Rule 3: B is fuller, so A.text is replaced by B.text
    expect(result.cues[0]!.text).toBe('こんにちは世界！元気ですか？');
    // End extended to max
    expect(result.cues[0]!.end).toBeCloseTo(6.0, 3);
  });

  it('keeps different sentences intact (no false dedup)', () => {
    const vtt = asrVTT([
      ['00:00:01.000', '00:00:03.000', '最初の文です'],
      ['00:00:03.500', '00:00:06.000', '次の文です'],
    ]);

    const result = parseSubtitle(vtt);
    expect(result.cues).toHaveLength(2);
    expect(result.cues[0]!.text).toBe('最初の文です');
    expect(result.cues[1]!.text).toBe('次の文です');
  });

  it('non-ASR VTT with identical adjacent texts stays unchanged (flag gate)', () => {
    // No align:start position → NOT detected as ASR → no dedup
    const vtt = `WEBVTT

00:00:01.000 --> 00:00:03.000
Same text here

00:00:03.000 --> 00:00:06.000
Same text here`;

    const result = parseSubtitle(vtt);
    expect(result.cues).toHaveLength(2);
    expect(result.cues[0]!.text).toBe('Same text here');
    expect(result.cues[1]!.text).toBe('Same text here');
  });

  it('rule 1: drops whitespace-only ASR cue', () => {
    const vtt = asrVTT([
      ['00:00:01.000', '00:00:03.000', 'Hello world'],
      ['00:00:03.000', '00:00:05.000', '   '],
      ['00:00:05.000', '00:00:07.000', 'Different text'],
    ]);

    const result = parseSubtitle(vtt);
    // Whitespace-only cue dropped, other two remain
    expect(result.cues).toHaveLength(2);
    expect(result.cues[0]!.text).toBe('Hello world');
    expect(result.cues[1]!.text).toBe('Different text');
  });

  it('rule 2: same text keeps the one with longer duration', () => {
    const vtt = asrVTT([
      ['00:00:01.000', '00:00:02.000', 'Short span'],
      ['00:00:01.500', '00:00:05.000', 'Short span'],
    ]);

    const result = parseSubtitle(vtt);
    expect(result.cues).toHaveLength(1);
    // Extended to the longer end
    expect(result.cues[0]!.end).toBeCloseTo(5.0, 3);
  });

  it('rule 3 does NOT fire when gap exceeds 0.5 s tolerance', () => {
    const vtt = asrVTT([
      ['00:00:01.000', '00:00:02.000', 'Partial'],
      ['00:00:03.000', '00:00:05.000', 'Partial text is longer'],
    ]);

    const result = parseSubtitle(vtt);
    // Gap is 1.0 s > 0.5 tolerance → no merge, both kept
    expect(result.cues).toHaveLength(2);
  });

  it('rule 3\u2032: suffix-restart pair collapses to fuller prev text', () => {
    // ASR rolling window drops leading words: prev has the full phrase,
    // cur is a suffix/restart of that phrase — both ASR-flagged.
    const vtt = asrVTT([
      [
        '00:00:01.000',
        '00:00:04.500',
        'ちょっと 早く来る方がいいですか？【音楽】',
      ],
      [
        '00:00:04.200',
        '00:00:07.000',
        '早く来る方がいいですか？【音楽】',
      ],
    ]);

    const result = parseSubtitle(vtt);
    // Rule 3': prev is fuller, cur is suffix → keep prev text, extend end
    expect(result.cues).toHaveLength(1);
    expect(result.cues[0]!.text).toBe(
      'ちょっと 早く来る方がいいですか？【音楽】',
    );
    expect(result.cues[0]!.end).toBeCloseTo(7.0, 3);
  });

  it('two-line rolling window: old tail + new sentence stays separate', () => {
    // Realistic ASR fixture: first cue is tail from previous window,
    // second cue starts a new sentence — different text, no collapse.
    const vtt = asrVTT([
      ['00:00:01.000', '00:00:03.000', 'ありがとうございました。'],
      [
        '00:00:02.800',
        '00:00:06.000',
        '次のスピーカーに切り替わります。',
      ],
    ]);

    const result = parseSubtitle(vtt);
    // Different text → Rule 4 applies: both cues kept as-is
    expect(result.cues).toHaveLength(2);
    expect(result.cues[0]!.text).toBe('ありがとうございました。');
    expect(result.cues[1]!.text).toBe(
      '次のスピーカーに切り替わります。',
    );
  });

  it('mix of ASR and non-ASR cues: non-ASR cues pass through unchanged', () => {
    const vtt = `WEBVTT

00:00:01.000 --> 00:00:03.000
Normal cue without ASR

00:00:03.000 --> 00:00:03.500 align:start position:0%
ASR duplicate

00:00:03.500 --> 00:00:07.000 align:start position:0%
ASR duplicate

00:00:08.000 --> 00:00:10.000
Another normal cue`;

    const result = parseSubtitle(vtt);
    // Normal cue preserved, ASR duplicates merged, another normal preserved
    expect(result.cues).toHaveLength(3);
    expect(result.cues[0]!.text).toBe('Normal cue without ASR');
    expect(result.cues[1]!.text).toBe('ASR duplicate');
    expect(result.cues[1]!.end).toBeCloseTo(7.0, 3);
    expect(result.cues[2]!.text).toBe('Another normal cue');
  });
});

// ---------------------------------------------------------------------------
// CJK language tagging for phrase-aware wrapping (`word-break: auto-phrase`).
// Chromium segments by the ELEMENT's language, and Entei's document language is
// the UI language (`id`); without this tag Japanese breaks between any two
// ideographs (私の部 | 屋に…).
// ---------------------------------------------------------------------------
describe('detectSubtitleLang — CJK language tag for auto-phrase wrapping', () => {
  it('detects Japanese from kana, even when Han is present', () => {
    expect(detectSubtitleLang('ただ面積が 必要なのではなく （槙生）朝')).toBe('ja');
    // Han only (no kana) → Chinese. '私の部屋に' would contain の/に (kana).
    expect(detectSubtitleLang('私部屋')).toBe('zh');
    expect(detectSubtitleLang('カタカナだけ')).toBe('ja');
  });

  it('detects Korean from Hangul', () => {
    expect(detectSubtitleLang('안녕하세요')).toBe('ko');
  });

  it('detects Chinese from Han-only text', () => {
    expect(detectSubtitleLang('我们的房间')).toBe('zh');
  });

  it('returns undefined for non-CJK text so Latin wrapping is untouched', () => {
    expect(detectSubtitleLang('Hello there, world!')).toBeUndefined();
    expect(detectSubtitleLang('')).toBeUndefined();
    expect(detectSubtitleLang('12:34 — ok')).toBeUndefined();
  });

  it('keeps Japanese when Arabic digits and punctuation are mixed in', () => {
    expect(detectSubtitleLang('第2話 01:23 すごい！')).toBe('ja');
  });
});

// ---------------------------------------------------------------------------
// Rolling merge — false-merge guards.
//
// The bare `startsWith` + `longer` test merged any two touching cues whose texts
// happened to share a prefix, which deleted a separate sentence's own timing
// window (`Yes` 10.0-10.4 then `Yesterday I went…` 10.4-11.2 became one cue
// showing `Yesterday…` from 10.0).
// ---------------------------------------------------------------------------
describe('mergeRollingCues — false-merge guards', () => {
  it('does NOT merge when the head already ends a sentence', () => {
    const cues = [
      cue(0, 12.0, 12.4, '終わり。'),
      cue(1, 12.4, 13.2, '終わり。次'),
    ];
    const merged = mergeRollingCues(cues);
    expect(merged).toHaveLength(2);
    expect(merged.map((c) => c.text)).toEqual(['終わり。', '終わり。次']);
  });

  it('does NOT merge a quoted sentence whose terminal is followed by a closer', () => {
    // MED-2: the head `「終わり。」` ends with `」`, so a raw terminal test said
    // "still open" and merged it with the NEXT sentence, deleting this cue's
    // own display window.
    const cues = [
      cue(0, 12.0, 12.4, '「終わり。」'),
      cue(1, 12.4, 13.2, '「終わり。」次の文'),
    ];
    const merged = mergeRollingCues(cues);
    expect(merged).toHaveLength(2);
    expect(merged.map((c) => c.text)).toEqual(['「終わり。」', '「終わり。」次の文']);
  });

  it('does NOT merge when the terminal sits inside ANY closing bracket', () => {
    // This array MIRRORS the character class of TRAILING_CLOSER_RE in
    // subtitle-reader.ts — every closer the regex knows, not a sample of it.
    // A narrower list silently left `〉’"')\]` unguarded.
    for (const closer of [
      '」',
      '』',
      '）',
      '】',
      '》',
      '〉',
      '”',
      '’',
      '"',
      "'",
      ')',
      ']',
    ]) {
      const head = '終わり。' + closer;
      const cues = [cue(0, 12.0, 12.4, head), cue(1, 12.4, 13.2, head + '次')];
      expect(mergeRollingCues(cues)).toHaveLength(2);
    }
  });

  it('does NOT merge a head that is ONLY closing brackets', () => {
    // LOW-4: `」` (1.0–1.4) + `」次` (1.4–2.0) satisfied the bare prefix test,
    // so the first cue was absorbed and its 0.4 s window disappeared. A
    // bracket-only line carries no sentence to extend — it stays its own cue.
    const cues = [cue(0, 1.0, 1.4, '」'), cue(1, 1.4, 2.0, '」次')];
    const merged = mergeRollingCues(cues);
    expect(merged).toHaveLength(2);
    expect(merged.map((c) => c.text)).toEqual(['」', '」次']);
    expect([merged[0]!.start, merged[0]!.end]).toEqual([1.0, 1.4]);
    expect([merged[1]!.start, merged[1]!.end]).toEqual([1.4, 2.0]);
  });

  it('does NOT merge a mid-word Latin continuation (Yes → Yesterday I went)', () => {
    const cues = [
      cue(0, 10.0, 10.4, 'Yes'),
      cue(1, 10.4, 11.2, 'Yesterday I went to the store'),
    ];
    const merged = mergeRollingCues(cues);
    expect(merged).toHaveLength(2);
    expect(merged[0]!.text).toBe('Yes');
    expect(merged[0]!.start).toBe(10.0);
    expect(merged[1]!.start).toBe(10.4);
  });

  it('does NOT merge A → AB (structurally identical to Yes → Yesterday)', () => {
    // `A`/`AB` and `Yes`/`Yesterday` cannot be told apart: in both the head is
    // a prefix of the next cue's first word. Every mid-word Latin join is
    // therefore refused (see isMidWordLatinJoin).
    const cues = [cue(0, 12.0, 12.4, 'A'), cue(1, 12.4, 13.2, 'AB')];
    expect(mergeRollingCues(cues)).toHaveLength(2);
  });

  it('does NOT merge A → AB C (continuation starts mid-word even though it has a space)', () => {
    const cues = [cue(0, 12.0, 12.4, 'A'), cue(1, 12.4, 13.2, 'AB C')];
    expect(mergeRollingCues(cues)).toHaveLength(2);
  });

  it('merges a CJK character continuation (あ → あい)', () => {
    const cues = [cue(0, 12.0, 12.4, 'あ'), cue(1, 12.4, 13.2, 'あい')];
    const merged = mergeRollingCues(cues);
    expect(merged).toHaveLength(1);
    expect(merged[0]!.start).toBe(12.0);
    expect(merged[0]!.text).toBe('あい');
  });

  it('merges a Latin continuation that lands on a word boundary (A → A B)', () => {
    const cues = [cue(0, 12.0, 12.4, 'A'), cue(1, 12.4, 13.2, 'A B')];
    const merged = mergeRollingCues(cues);
    expect(merged).toHaveLength(1);
    expect(merged[0]!.text).toBe('A B');
  });

  it('dense-reindexes ids after a merge (source ids are NOT preserved)', () => {
    const cues = [
      cue(7, 12.0, 12.4, 'あ'),
      cue(9, 12.4, 13.2, 'あい'),
      cue(11, 20.0, 21.0, 'standalone'),
    ];
    const merged = mergeRollingCues(cues);
    expect(merged.map((c) => c.id)).toEqual([0, 1]);
  });
});

// ---------------------------------------------------------------------------
// Language detection — script-ratio vote + known-language override.
// ---------------------------------------------------------------------------
describe('detectSubtitleLang — script ratio, not first match', () => {
  it('does not relabel a Chinese line as Japanese for one stray kana', () => {
    expect(detectSubtitleLang('我们的房间カ')).toBe('zh');
  });

  it('keeps Japanese when kana dominates the Han count', () => {
    expect(detectSubtitleLang('私の部屋に')).toBe('ja');
  });

  it('reports Korean when Hangul dominates a Han mixture', () => {
    expect(detectSubtitleLang('日本語안녕하세요')).toBe('ko');
  });

  it('still reports zh for Han-only text (documented limitation)', () => {
    expect(detectSubtitleLang('私部屋')).toBe('zh');
  });
});

describe('resolveSubtitleLang — known track language wins', () => {
  it('uses the known language for kanji-only Japanese', () => {
    expect(resolveSubtitleLang('ja', '私部屋')).toBe('ja');
  });

  it('accepts the tag spellings subtitle sources emit', () => {
    expect(normalizeSubtitleLangTag('jpn')).toBe('ja');
    expect(normalizeSubtitleLangTag('jp')).toBe('ja');
    expect(normalizeSubtitleLangTag('ja-JP')).toBe('ja');
    expect(normalizeSubtitleLangTag('Japanese')).toBe('ja');
    expect(normalizeSubtitleLangTag('kor')).toBe('ko');
    expect(normalizeSubtitleLangTag('chi')).toBe('zh');
    expect(normalizeSubtitleLangTag('zh-Hans')).toBe('zh');
  });

  it('falls back to the heuristic for unknown / absent languages', () => {
    expect(resolveSubtitleLang(null, '私部屋')).toBe('zh');
    expect(resolveSubtitleLang(undefined, '안녕하세요')).toBe('ko');
    expect(resolveSubtitleLang('', '私部屋')).toBe('zh');
    expect(resolveSubtitleLang('klingon', '私部屋')).toBe('zh');
    expect(resolveSubtitleLang('ja', 'Hello there')).toBe('ja');
  });

  it('returns undefined only when neither the tag nor the text is CJK', () => {
    expect(normalizeSubtitleLangTag('en')).toBeNull();
    expect(resolveSubtitleLang(null, 'Hello there')).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Boundary tables — the exact thresholds, so a silent off-by-one in the
// comparison operators cannot pass unnoticed.
// ---------------------------------------------------------------------------
describe('mergeRollingCues — touching-gap boundary (0.2 s)', () => {
  const cases: Array<[number, number]> = [
    [0.2, 1], // gap == tolerance → MERGE
    [0.21, 2], // gap > tolerance → no merge
  ];
  for (const [gap, expected] of cases) {
    it(`gap ${gap}s → ${expected} cue(s)`, () => {
      const cues = [cue(0, 0.6, 1.0, 'A'), cue(1, 1.0 + gap, 2.0, 'A B')];
      expect(mergeRollingCues(cues)).toHaveLength(expected);
    });
  }
});

describe('detectSubtitleLang — KANA_DOMINANCE_SHARE boundary (0.30)', () => {
  const cases: Array<[number, number, 'ja' | 'zh']> = [
    [29, 71, 'zh'], // 0.29 < 0.30 → Chinese with a stray kana
    [30, 70, 'ja'], // 0.30 == threshold → Japanese
    [31, 69, 'ja'], // 0.31 > threshold → Japanese
  ];
  for (const [kana, han, expected] of cases) {
    it(`${kana} kana / ${han} han → ${expected}`, () => {
      const text = 'あ'.repeat(kana) + '漢'.repeat(han);
      expect(detectSubtitleLang(text)).toBe(expected);
    });
  }
});

describe('detectSubtitleLang — HANGUL dominance boundary (0.50)', () => {
  const cases: Array<[number, number, 'ko' | 'zh']> = [
    [49, 51, 'zh'], // 0.49 < 0.50 → not Korean
    [50, 50, 'ko'], // 0.50 == threshold → Korean
    [51, 49, 'ko'], // 0.51 > threshold → Korean
  ];
  for (const [hangul, han, expected] of cases) {
    it(`${hangul} hangul / ${han} han → ${expected}`, () => {
      const text = '한'.repeat(hangul) + '漢'.repeat(han);
      expect(detectSubtitleLang(text)).toBe(expected);
    });
  }
});

describe('resolveSubtitleLang — regional and unknown tags (table)', () => {
  const cases: Array<[string, string, 'ja' | 'zh' | 'ko' | undefined]> = [
    ['zh-Hant', '私部屋', 'zh'], // script subtag dropped → zh
    ['zh-Hant', '私の部屋に', 'zh'], // the KNOWN tag beats the kana heuristic
    ['ko-KR', '漢字', 'ko'],
    ['pt-BR', '私部屋', 'zh'], // unknown tag → heuristic
    ['pt-BR', 'Hello there', undefined], // non-CJK stays untagged
  ];
  for (const [tag, text, expected] of cases) {
    it(`${tag} + ${text} → ${expected}`, () => {
      expect(resolveSubtitleLang(tag, text)).toBe(expected);
    });
  }
});

describe('parseSubtitle — ASS escapes and nested override blocks', () => {
  const assLine = (text: string) =>
    '[Script Info]\n[Events]\n' +
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n' +
    'Dialogue: 0,0:00:01.00,0:00:04.00,Default,,0,0,0,,' +
    text;

  it('unescapes literal braces the same way the display layer does', () => {
    expect(parseSubtitle(assLine('\\{literal\\}')).cues[0]?.text).toBe(
      '{literal}',
    );
  });

  it('drops a malformed nested block whole', () => {
    expect(parseSubtitle(assLine('{\\an8{foo}}本文')).cues[0]?.text).toBe('本文');
  });

  it('does not let a \\p1 inside a nested block enter drawing mode', () => {
    // The discarded block is skipped before its tags are read, so the `\p1`
    // inside it can never hide the text that follows it.
    expect(parseSubtitle(assLine('{\\an8{foo}\\p1}本文')).cues[0]?.text).toBe(
      '本文',
    );
  });
});

// ---------------------------------------------------------------------------
// ASS alignment — Style Alignment column + inline `\an` / legacy `\a`
// ---------------------------------------------------------------------------

describe('parseSubtitle — ASS alignment survives the parse', () => {
  const styledAss = (dialogues: string[]) =>
    [
      '[Script Info]',
      'Title: Test',
      '',
      '[V4+ Styles]',
      'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
      'Style: Dial-JPN,Arial,48,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,2,2,2,10,10,10,1',
      'Style: Dial-JPN-TOP,Arial,48,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,2,2,8,10,10,10,1',
      'Style: TopLeft,Arial,48,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,2,2,7,10,10,10,1',
      'Style: BottomRight,Arial,48,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,2,2,3,10,10,10,1',
      '',
      '[Events]',
      'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
      ...dialogues,
    ].join('\n');

  it('reads the Style Alignment column into a leading \\an tag (Haruhana fixture shape)', () => {
    // Real Haruhana ASS: placement lives on the STYLE (`Dial-JPN-TOP` = 8,
    // `Dial-JPN` = 2), not on the dialogue text. Without the style table both
    // lines fell to bottom-center and merged into ONE overlay box.
    const result = parseSubtitle(
      styledAss([
        'Dialogue: 7,0:00:17.35,0:00:19.25,Dial-JPN-TOP,,0,0,0,,群れが隣接すると',
        'Dialogue: 7,0:00:17.93,0:00:19.25,Dial-JPN,,0,0,0,,姉もさ',
      ]),
    );
    expect(result.cues).toHaveLength(2);
    expect(result.cues[0]!.text).toBe('{\\an8}群れが隣接すると');
    // Alignment 2 is the ASS default (bottom-center): no tag is added.
    expect(result.cues[1]!.text).toBe('姉もさ');
  });

  it('keeps same-start top/bottom lines as TWO cues (Haruhana row64/65 shape)', () => {
    // Real Haruhana ASS rows 64/65: BOTH lines start at 7.74 (top style
    // Dial-JPN-TOP = 8, bottom style Dial-JPN = 2). Same-start normalization
    // used to glue them into one cue, producing a single box with the top text
    // prefixed onto the bottom text.
    const result = parseSubtitle(
      styledAss([
        'Dialogue: 7,0:00:07.74,0:00:10.96,Dial-JPN-TOP,,0,0,0,,ただ面積が必要なのではなく',
        'Dialogue: 7,0:00:07.74,0:00:11.90,Dial-JPN,,0,0,0,,朝　あなた　私の部屋に',
      ]),
    );
    expect(result.cues).toHaveLength(2);
    expect(result.cues[0]!.text).toBe('{\\an8}ただ面積が必要なのではなく');
    expect(result.cues[1]!.text).toBe('朝 あなた 私の部屋に');
    expect(result.cues[0]!.start).toBe(7.74);
    expect(result.cues[1]!.start).toBe(7.74);
  });

  it('still merges same-start lines on the SAME alignment', () => {
    const result = parseSubtitle(
      styledAss([
        'Dialogue: 7,0:00:07.74,0:00:10.96,Dial-JPN-TOP,,0,0,0,,上その1',
        'Dialogue: 7,0:00:07.74,0:00:11.90,Dial-JPN-TOP,,0,0,0,,上その2',
      ]),
    );
    expect(result.cues).toHaveLength(1);
    expect(result.cues[0]!.text).toBe('{\\an8}上その1 {\\an8}上その2');
    expect(result.cues[0]!.end).toBe(11.9);
  });

  it('lets an inline \\an override win over the style alignment', () => {
    const result = parseSubtitle(
      styledAss([
        'Dialogue: 0,0:00:01.00,0:00:02.00,Dial-JPN-TOP,,0,0,0,,{\\an2}下に置く',
      ]),
    );
    expect(result.cues[0]!.text).toBe('下に置く');
  });

  it('keeps horizontal alignments from styles and overrides', () => {
    const result = parseSubtitle(
      styledAss([
        'Dialogue: 0,0:00:01.00,0:00:02.00,TopLeft,,0,0,0,,左上',
        'Dialogue: 0,0:00:03.00,0:00:04.00,BottomRight,,0,0,0,,右下',
        'Dialogue: 0,0:00:05.00,0:00:06.00,Dial-JPN,,0,0,0,,{\\an1}下左',
        'Dialogue: 0,0:00:07.00,0:00:08.00,Dial-JPN,,0,0,0,,{\\an9}上右',
      ]),
    );
    expect(result.cues.map((cue) => cue.text)).toEqual([
      '{\\an7}左上',
      '{\\an3}右下',
      '{\\an1}下左',
      '{\\an9}上右',
    ]);
  });

  it('maps legacy SSA \\a alignment codes', () => {
    const result = parseSubtitle(
      styledAss([
        'Dialogue: 0,0:00:01.00,0:00:02.00,Dial-JPN,,0,0,0,,{\\a6}上',
      ]),
    );
    expect(result.cues[0]!.text).toBe('{\\an8}上');
  });
});

describe('mergeRollingCues — alignment is preserved across the merge', () => {
  it('does NOT merge a \\an8 head with an untagged (bottom) continuation', () => {
    // Untagged = ASS default alignment 2 (bottom-center). A top line and a
    // bottom line are two separate boxes; merging them glued the top text onto
    // the bottom box.
    const merged = mergeRollingCues([
      { id: 0, start: 18.0, end: 18.5, text: '{\\an8}群れが隣接すると' },
      { id: 1, start: 18.5, end: 20.0, text: '群れが隣接すると 姉もさ' },
    ]);
    expect(merged).toHaveLength(2);
    expect(merged[0]!.text).toBe('{\\an8}群れが隣接すると');
    expect(merged[1]!.text).toBe('群れが隣接すると 姉もさ');
  });

  it('merges same-alignment rolling cues and keeps the \\an tag', () => {
    const merged = mergeRollingCues([
      { id: 0, start: 18.0, end: 18.5, text: '{\\an8}群れが隣接すると' },
      { id: 1, start: 18.5, end: 20.0, text: '{\\an8}群れが隣接すると 姉もさ' },
    ]);
    expect(merged).toHaveLength(1);
    expect(merged[0]!.start).toBe(18.0);
    expect(merged[0]!.end).toBe(20.0);
    expect(merged[0]!.text).toBe('{\\an8}群れが隣接すると 姉もさ');
  });

  it('keeps horizontal alignments (\\an1 / \\an3 / \\an7 / \\an9) across the merge', () => {
    const cases: Array<[string, string]> = [
      ['{\\an1}下左', '{\\an1}下左 つづき'],
      ['{\\an3}下右', '{\\an3}下右 つづき'],
      ['{\\an7}上左', '{\\an7}上左 つづき'],
      ['{\\an9}上右', '{\\an9}上右 つづき'],
    ];
    for (const [headText, expected] of cases) {
      const merged = mergeRollingCues([
        { id: 0, start: 18.0, end: 18.5, text: headText },
        { id: 1, start: 18.5, end: 20.0, text: headText + ' つづき' },
      ]);
      expect(merged).toHaveLength(1);
      expect(merged[0]!.text).toBe(expected);
    }
  });

  it('does NOT merge when the continuation carries a different \\an tag', () => {
    const merged = mergeRollingCues([
      { id: 0, start: 18.0, end: 18.5, text: '{\\an8}群れが隣接すると' },
      { id: 1, start: 18.5, end: 20.0, text: '{\\an2}群れが隣接すると 姉もさ' },
    ]);
    expect(merged).toHaveLength(2);
    expect(merged[0]!.text).toBe('{\\an8}群れが隣接すると');
    expect(merged[1]!.text).toBe('{\\an2}群れが隣接すると 姉もさ');
  });
});
