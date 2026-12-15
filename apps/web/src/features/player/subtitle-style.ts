/**
 * ASS override-tag interpretation for the DISPLAY layer only.
 * ---------------------------------------------------------------------------
 * ASS subtitle files carry inline override tags such as `{\an8}`, `{\fs24}`,
 * `{\c&HFF0000&}`, `{\b1}`, `{\i1}`.  These tags are styling directives and
 * must never be rendered as literal text.
 *
 * This module is deliberately SEPARATE from `subtitle-reader.ts`:
 * - `SubtitleCue.text` is the RAW data used for saving, Anki mining and LRC
 *   export.  It is NEVER rewritten here.
 * - The functions below are pure: cue text goes in, a display string plus an
 *   optional style/alignment description come out.  No mutation.
 *
 * Scope (deliberately minimal, YAGNI):
 * - INTERPRETED: `\anN` (position), legacy `\aN` (SSA v4 alignment, mapped onto
 *   the `\an` numpad digits), `\fs<size>` (font size), `\c&H...&` /
 *   `\1c&H...&` (primary colour, BGR), `\b1`/`\b0` (bold), `\i1`/`\i0` (italic).
 * - IGNORED but still stripped from display: `\fn` (font family — Entei keeps
 *   its default font), `\fe`, `\bord`, `\shad`, `\blur`, `\be`, `\fsp`,
 *   `\fscx`, `\fscy`, `\q`, `\pos`, `\move`, and any other unknown tag.
 * - `\pos(x,y)` / `\move(...)` are NOT mapped to screen coordinates because
 *   the overlay lives in the player-surface coordinate system, not the ASS
 *   PlayRes coordinate system; a naive mapping would place cues outside the
 *   video.  They are stripped from display only.
 *
 * Escaping: in ASS `\{` / `\}` are literal braces.  Tag/escape scanning lives
 * in `ass-tokenizer.ts`, which is SHARED with `subtitle-reader.ts`, so the mined
 * text and the displayed text can never disagree: `\{literal\}` comes out as
 * `{literal}` in BOTH layers.
 *
 * SRT and WebVTT do not carry these tags, so for those formats the cue text
 * is returned unchanged and the default style is used.
 * --------------------------------------------------------------------------- */

import {
  splitAssTagList,
  tokenizeAssText,
} from './ass-tokenizer';

export interface AssDisplayText {
  /** Text with all `{...}` override blocks removed, whitespace-normalized. */
  text: string;
  /** ASS alignment digit 1-9 (numpad layout), or null when `\an` is absent. */
  alignment: number | null;
  /** Font size in px from `\fs`, or null to inherit the user appearance. */
  fontSize: number | null;
  /** CSS `rgb()` colour from `\c`/`\1c`, or null to inherit. */
  color: string | null;
  /** Bold from `\b1`/`\b0`, or null to inherit. */
  bold: boolean | null;
  /** Italic from `\i1`/`\i0`, or null to inherit. */
  italic: boolean | null;
}

/** Vertical placement bucket derived from an ASS alignment digit. */
export type AssVertical = 'top' | 'middle' | 'bottom';
/** Horizontal placement bucket derived from an ASS alignment digit. */
export type AssHorizontal = 'left' | 'center' | 'right';

/**
 * Strip every `{...}` override block from a cue's display text.
 * Override scanning (nested blocks, `\{` escapes) is delegated to the shared
 * tokenizer, so this layer and the reader strip exactly the same spans.
 */
export function stripAssOverrideTags(text: string): string {
  let stripped = '';
  for (const token of tokenizeAssText(text)) {
    if (token.type === 'text') stripped += token.text;
  }
  return stripped;
}

/**
 * Alignment digit (1-9) carried by ONE override block, or null when the block
 * has no `\an` / legacy `\a` tag. A malformed nested block is discarded whole,
 * exactly like {@link interpretAssDisplay}.
 */
export function assAlignmentFromBlock(
  block: string,
  discard = false,
): number | null {
  const out: AssTagTarget = {
    alignment: null,
    fontSize: null,
    color: null,
    bold: null,
    italic: null,
  };
  interpretTagBlock(block, out, discard);
  return out.alignment;
}

/**
 * Alignment digit in force at the END of a cue's raw override stream (`\an` /
 * legacy `\a`, last one wins), or null when the cue never sets one.
 *
 * Used by the ASS reader to carry Style-derived / inline alignment into
 * `SubtitleCue.text` as a leading `{\anN}` tag — the display layer already
 * resolves placement from that tag.
 */
export function extractAssAlignment(rawText: string): number | null {
  let alignment: number | null = null;
  for (const token of tokenizeAssText(rawText)) {
    if (token.type === 'text') continue;
    const next = assAlignmentFromBlock(token.body, token.discard === true);
    if (next !== null) alignment = next;
  }
  return alignment;
}

/**
 * Alignment digit of the LEADING override block(s) of a cue text, or null
 * when visible text starts before any `\an` tag.
 *
 * Used by the rolling merge so the head cue's alignment survives when the
 * fuller continuation cue carries none.
 */
export function leadingAssAlignment(rawText: string): number | null {
  for (const token of tokenizeAssText(rawText)) {
    if (token.type === 'text') {
      if (token.text.trim().length > 0) return null;
      continue;
    }
    const alignment = assAlignmentFromBlock(token.body, token.discard === true);
    if (alignment !== null) return alignment;
  }
  return null;
}

/**
 * Convert an ASS `&HBBGGRR&` colour value to a CSS `rgb()` string.
 * ASS stores colours in blue-green-red order; CSS wants red-green-blue.
 * Accepts the common `&HBBGGRR&` and the shorter `&HBBGGRR` (trailing `&`
 * optional) forms, case-insensitive.
 * Returns null for anything that is not a 1-6 hex digit value.
 *
 * NOTE — deliberate exception to PROJECT_RULES #1621 ("all Entei colours use
 * OKLCH"): this value is NOT an Entei design token. It is the CONTENT colour
 * the subtitle author wrote in the ASS file, and it must reach the screen
 * exactly as authored (an `oklch()` round-trip would shift hues and gamut-map
 * colours the author chose). Entei's own surfaces, text and borders stay
 * OKLCH-only; only per-cue authored subtitle colours are emitted as `rgb()`.
 */
export function assColorToRgb(raw: string): string | null {
  const hex = raw.replace(/^&H/i, '').replace(/&$/, '');
  if (!/^[0-9a-f]{1,6}$/i.test(hex)) return null;
  // ASS packs colours as &HBBGGRR& — blue first, red last.  Parsing the whole
  // hex string as an integer would let leading zeros collapse ("0000FF" → 255
  // → misread), so slice the fixed-width fields instead.
  const padded = hex.padStart(6, '0').slice(-6);
  const blue = Number.parseInt(padded.slice(0, 2), 16);
  const green = Number.parseInt(padded.slice(2, 4), 16);
  const red = Number.parseInt(padded.slice(4, 6), 16);
  return `rgb(${red}, ${green}, ${blue})`;
}

/** Map an ASS alignment digit (1-9) to a vertical bucket. Default: bottom. */
export function assAlignmentVertical(alignment: number | null): AssVertical {
  if (alignment === null) return 'bottom';
  if (alignment >= 7) return 'top';
  if (alignment >= 4) return 'middle';
  return 'bottom';
}

/** Map an ASS alignment digit (1-9) to a horizontal bucket. Default: center. */
export function assAlignmentHorizontal(
  alignment: number | null,
): AssHorizontal {
  if (alignment === null) return 'center';
  const column = ((alignment - 1) % 3) + 1;
  if (column === 1) return 'left';
  if (column === 3) return 'right';
  return 'center';
}

/**
 * One inline-styled slice of a run.
 *
 * WHY segments exist: an ASS override tag applies from the point where it
 * appears FORWARD ONLY. `{\an8\fs40}A{\c&H0000FF&}B{\b1}C` draws `A` in the
 * default colour, `B` in red and `C` in red + bold.  Collapsing a run to a
 * single style made the LAST style retroactive over the whole run (`A` drew
 * red and bold), so the style in force is recorded per boundary here.
 */
export interface AssTextSegment {
  /** Display text of this segment (tags stripped, `\N` → `\n`). */
  text: string;
  fontSize: number | null;
  color: string | null;
  bold: boolean | null;
  italic: boolean | null;
}

/**
 * One alignment run of a cue's display text.
 *
 * The run-level fields (`text`, `fontSize`, `color`, ...) are BACK-COMPAT
 * aggregates: `text` is the concatenation of `segments`, and the style fields
 * describe the style in force when the run STARTS.  Renderers must use
 * `segments` — the aggregates cannot express a mid-run style change.
 */
export interface AssTextRun {
  /** Display text of this run (all segments concatenated, trimmed). */
  text: string;
  /** `\anN` in force for this run, or null when no `\an` was seen yet. */
  alignment: number | null;
  fontSize: number | null;
  color: string | null;
  bold: boolean | null;
  italic: boolean | null;
  /** Per-style-change slices in display order. Never empty for a kept run. */
  segments: AssTextSegment[];
}

/** Every field an ASS override tag can change (all of AssDisplayText but the text). */
type AssTagTarget = Omit<AssDisplayText, 'text'>;

/** Mutable style state carried through one cue's tag stream. */
type RunStyle = AssTagTarget;

/**
 * Split a cue's raw text into runs that each carry their own alignment.
 *
 * WHY: some releases (SubsPlease among them) emulate two simultaneous speakers
 * — a sign/TV line on top and a character line at the bottom — inside ONE
 * Dialogue event by concatenating the two lines and marking only the top one
 * with `{\an8}`, e.g.
 *
 *     {\an8}それは 群れの数にも影響し おっかしいなあ
 *
 * Rendering that as a single block puts the character's line at the top too,
 * which is the "the other speaker never appears" bug. Splitting at every `\an`
 * switch gives one run per alignment, so the overlay can place them
 * independently.
 *
 * Files that put `\an` once at the start produce exactly ONE run and behave
 * exactly as before (the caller keeps the single-block fast path).
 *
 * `\an` is the ONLY tag that starts a new run: size/colour/bold/italic changes
 * never split a line, they start a new SEGMENT inside the current run (see
 * {@link AssTextSegment}) so a mid-line style change cannot retroactively
 * restyle the text that came before it.
 */
export function splitAssRuns(rawText: string): AssTextRun[] {
  const runs: AssTextRun[] = [];
  const style: RunStyle = {
    alignment: null,
    fontSize: null,
    color: null,
    bold: null,
    italic: null,
  };
  let segments: AssTextSegment[] = [];
  let buffer = '';

  /** Close the pending text with the style currently in force. */
  const flushSegment = () => {
    const text = buffer.replace(/\\[Nn]/g, '\n');
    buffer = '';
    if (text.length === 0) return;
    segments.push({
      text,
      fontSize: style.fontSize,
      color: style.color,
      bold: style.bold,
      italic: style.italic,
    });
  };

  /** Close the pending run, trimming only the outer edges of its segments. */
  const flushRun = () => {
    flushSegment();
    if (segments.length === 0) return;
    const first = segments[0]!;
    const last = segments[segments.length - 1]!;
    first.text = first.text.replace(/^\s+/, '');
    last.text = last.text.replace(/\s+$/, '');
    const kept = segments.filter((segment) => segment.text.length > 0);
    segments = [];
    if (kept.length === 0) return;
    const lead = kept[0]!;
    runs.push({
      text: kept.map((segment) => segment.text).join(''),
      alignment: style.alignment,
      fontSize: lead.fontSize,
      color: lead.color,
      bold: lead.bold,
      italic: lead.italic,
      segments: kept,
    });
  };

  for (const token of tokenizeAssText(rawText)) {
    if (token.type === 'text') {
      buffer += token.text;
      continue;
    }
    const before: RunStyle = { ...style };
    const probe: RunStyle = { ...style };
    interpretTagBlock(token.body, probe, token.discard === true);
    if (probe.alignment !== before.alignment) {
      // Alignment switch → close the run that was in force BEFORE the tag.
      flushRun();
    } else if (
      probe.fontSize !== before.fontSize ||
      probe.color !== before.color ||
      probe.bold !== before.bold ||
      probe.italic !== before.italic
    ) {
      // Visual change → close the segment so the new style starts HERE and
      // never reaches back over the text already buffered.
      flushSegment();
    }
    style.alignment = probe.alignment;
    style.fontSize = probe.fontSize;
    style.color = probe.color;
    style.bold = probe.bold;
    style.italic = probe.italic;
  }
  flushRun();

  return runs;
}

/**
 * Interpret ASS override tags in a cue's raw text for display.
 * Pure: the input text is never mutated and `SubtitleCue.text` stays raw.
 */
export function interpretAssDisplay(rawText: string): AssDisplayText {
  const result: AssDisplayText = {
    text: '',
    alignment: null,
    fontSize: null,
    color: null,
    bold: null,
    italic: null,
  };

  // Split into literal text and override-block bodies with the SHARED
  // tokenizer, so `\{` / `\}` escapes unescape identically here and in the
  // reader (the data layer), and a nested block such as `{\an8{foo}}` is
  // dropped whole instead of leaving a `{\an8}` fragment on screen.
  let text = '';
  for (const token of tokenizeAssText(rawText)) {
    if (token.type === 'text') text += token.text;
    else interpretTagBlock(token.body, result, token.discard === true);
  }

  // ASS line breaks (\N / \n) become a soft break in display.
  result.text = text.replace(/\\[Nn]/g, '\n').trim();

  return result;
}

/**
 * Interpret every tag of ONE override block into `out`.
 *
 * `discard` is set for a malformed block that contained a NESTED `{`. Such a
 * block is dropped WHOLE: interpreting the tags around the nesting would apply
 * only the ones that happen to survive the split (`{\an8{foo}\b1}` used to
 * yield `alignment: null, bold: true` — the author's `\an8` silently lost
 * while `\b1` still restyled the text).
 */
function interpretTagBlock(
  block: string,
  out: AssTagTarget,
  discard = false,
): void {
  if (discard) return;
  // Tags inside one block are separated by a leading backslash: \an8\fs24.
  // A backslash inside parentheses belongs to the enclosing tag, so the split
  // is parenthesis-aware (see splitAssTagList).
  for (const tag of splitAssTagList(block)) {
    applyTag(tag, out);
  }
}

/**
 * Legacy SSA v4 alignment codes (`\a`) → the `\an` numpad digit they mean.
 *
 * ASS spec ("legacylegend"): 1/2/3 = bottom left/center/right,
 * 5/6/7 = top left/center/right, 9/10/11 = middle left/center/right.
 * `\an` uses numpad digits (7/8/9 top, 4/5/6 middle, 1/2/3 bottom), hence the
 * permutation below.  4, 8 and 0 are NOT legacy codes and are ignored.
 */
const LEGACY_ALIGNMENT: Readonly<Record<number, number>> = {
  1: 1,
  2: 2,
  3: 3,
  5: 7,
  6: 8,
  7: 9,
  9: 4,
  10: 5,
  11: 6,
};

function applyTag(tag: string, out: AssTagTarget): void {
  let m: RegExpMatchArray | null;

  // \anN — alignment (numpad layout).
  if ((m = /^an(\d)$/.exec(tag)) !== null) {
    const n = Number(m[1]);
    if (n >= 1 && n <= 9) out.alignment = n;
    return;
  }

  // \aN — LEGACY SSA v4 alignment, mapped onto the \an digits.  Tested AFTER
  // \an so the modern two-letter tag keeps its own meaning.
  if ((m = /^a(\d{1,2})$/.exec(tag)) !== null) {
    const mapped = LEGACY_ALIGNMENT[Number(m[1])];
    if (mapped !== undefined) out.alignment = mapped;
    return;
  }

  // \fs<size> — font size in points (treated as px for the overlay).
  if ((m = /^fs(\d+(?:\.\d+)?)$/.exec(tag)) !== null) {
    const size = Number(m[1]);
    if (size > 0) out.fontSize = size;
    return;
  }

  // \c&HBBGGRR& / \1c&HBBGGRR& — primary colour.  \2c/\3c/\4c (secondary,
  // outline, shadow) are ignored.
  if ((m = /^1?c(?:olour)?&H([0-9a-f]{1,6})&?$/i.exec(tag)) !== null) {
    const color = assColorToRgb(`&H${m[1] ?? ''}&`);
    if (color !== null) out.color = color;
    return;
  }

  // \b1 / \b0 — bold.  ASS also allows \b<weight> (e.g. \b700); treat any
  // non-zero weight as bold.
  if ((m = /^b(\d+)$/.exec(tag)) !== null) {
    out.bold = Number(m[1]) !== 0;
    return;
  }

  // \i1 / \i0 — italic.
  if ((m = /^i(\d+)$/.exec(tag)) !== null) {
    out.italic = Number(m[1]) !== 0;
    return;
  }

  // \fn<name>, \fe<enc>, \bord, \shad, \blur, \be, \fsp, \fscx, \fscy, \q,
  // \pos(x,y), \move(...), and every other tag: stripped from display,
  // never interpreted.  Nothing to do here — the block is already removed.
}
