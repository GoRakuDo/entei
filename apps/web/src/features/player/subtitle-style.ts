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
 * - INTERPRETED: `\anN` (position), `\fs<size>` (font size), `\c&H...&` /
 *   `\1c&H...&` (primary colour, BGR), `\b1`/`\b0` (bold), `\i1`/`\i0` (italic).
 * - IGNORED but still stripped from display: `\fn` (font family — Entei keeps
 *   its default font), `\fe`, `\bord`, `\shad`, `\blur`, `\be`, `\fsp`,
 *   `\fscx`, `\fscy`, `\q`, `\pos`, `\move`, and any other unknown tag.
 * - `\pos(x,y)` / `\move(...)` are NOT mapped to screen coordinates because
 *   the overlay lives in the player-surface coordinate system, not the ASS
 *   PlayRes coordinate system; a naive mapping would place cues outside the
 *   video.  They are stripped from display only.
 *
 * Escaping: in ASS a `\{` is a literal `{`.  This module only treats a block
 * that STARTS with `{` and ENDS with `}` as a tag block, so `\{literal\}`
 * survives untouched (the backslash is not part of the block delimiters).
 *
 * SRT and WebVTT do not carry these tags, so for those formats the cue text
 * is returned unchanged and the default style is used.
 * --------------------------------------------------------------------------- */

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
 * Only blocks that start with `{` and end with `}` are removed; ASS's `\{`
 * escape (a literal brace) is left in place.
 */
export function stripAssOverrideTags(text: string): string {
  // A `{` directly preceded by a backslash is ASS's escaped literal brace
  // (`\{`), NOT a tag-block opener.  The negative lookbehind skips it.
  return text.replace(/(?<!\\)\{[^{}]*\}/g, '');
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
 * One alignment run of a cue's display text.
 */
export interface AssTextRun {
  /** Display text of this run (tags stripped, `\N` → `\n`, trimmed). */
  text: string;
  /** `\anN` in force for this run, or null when no `\an` was seen yet. */
  alignment: number | null;
  fontSize: number | null;
  color: string | null;
  bold: boolean | null;
  italic: boolean | null;
}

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
 * stay inline within the current run, they never split a line.
 */
export function splitAssRuns(rawText: string): AssTextRun[] {
  const runs: AssTextRun[] = [];
  const style = {
    alignment: null as number | null,
    fontSize: null as number | null,
    color: null as string | null,
    bold: null as boolean | null,
    italic: null as boolean | null,
  };
  let buffer = '';

  const flush = () => {
    const text = buffer.replace(/\\[Nn]/g, '\n').trim();
    buffer = '';
    if (text.length === 0) return;
    runs.push({ text, ...style });
  };

  // A `{` preceded by a backslash (`\{`) is an escaped literal brace, not a
  // tag-block opener — same contract as interpretAssDisplay.
  const blockRegex = /(?<!\\){([^{}]*)\}/g;
  let cursor = 0;
  let match: RegExpExecArray | null;

  while ((match = blockRegex.exec(rawText)) !== null) {
    buffer += rawText.slice(cursor, match.index);
    cursor = match.index + match[0].length;
    const body = match[1] ?? '';
    const alignmentBefore = style.alignment;
    // Reuse the single-value interpreter so tag semantics never drift.
    const probe = { text: '', ...style };
    interpretTagBlock(body, probe);
    // Alignment switch → close the run that was in force BEFORE the tag.
    if (probe.alignment !== alignmentBefore) flush();
    style.alignment = probe.alignment;
    style.fontSize = probe.fontSize;
    style.color = probe.color;
    style.bold = probe.bold;
    style.italic = probe.italic;
  }
  buffer += rawText.slice(cursor);
  flush();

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

  // Split into literal text and tag-block captures.  A `{` preceded by a
  // backslash (`\{`, an escaped literal brace) is NOT a block start, so the
  // lookbehind skips it and the escape survives.
  const blockRegex = /(?<!\\)\{([^{}]*)\}/g;
  let cursor = 0;
  let text = '';
  let match: RegExpExecArray | null;

  while ((match = blockRegex.exec(rawText)) !== null) {
    text += rawText.slice(cursor, match.index);
    cursor = match.index + match[0].length;
    interpretTagBlock(match[1] ?? '', result);
  }
  text += rawText.slice(cursor);

  // ASS line breaks (\N / \n) become a soft break in display.
  result.text = text.replace(/\\[Nn]/g, '\n').trim();

  return result;
}

function interpretTagBlock(block: string, out: AssDisplayText): void {
  // Tags inside one block are separated by a leading backslash: \an8\fs24.
  const tags = block.split('\\');
  for (const tag of tags) {
    if (tag.length === 0) continue;
    applyTag(tag, out);
  }
}

function applyTag(tag: string, out: AssDisplayText): void {
  let m: RegExpMatchArray | null;

  // \anN — alignment (also legacy \aS where S is a legacy alignment code).
  if ((m = /^an(\d)$/.exec(tag)) !== null) {
    const n = Number(m[1]);
    if (n >= 1 && n <= 9) out.alignment = n;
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
