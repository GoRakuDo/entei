/**
 * Subtitle Parser — SRT, VTT, and ASS formats.
 * ---------------------------------------------------------------------------
 * P1 scope: SRT, VTT, and ASS (P1.3a).
 * NFVTT/XML/platform/PGS are P1.3b/P1.4 scope.
 *
 * Design:
 * - Returns validation errors instead of throwing to UI.
 * - Strips VTT headers, notes, and style blocks safely.
 * - Normalizes and sorts cues by start time.
 * - Handles malformed timing gracefully.
 * - Single shared tag-stripping helper (merged from duplicates).
 * - ASS override-tag scanning is shared with the display layer through
 *   `ass-tokenizer.ts`, so `\{` escapes and nested blocks are handled
 *   identically in the mined text and the rendered text.
 * --------------------------------------------------------------------------- */

import {
  splitAssTagList,
  tokenizeAssText,
} from './ass-tokenizer';
import {
  extractAssAlignment,
  leadingAssAlignment,
  stripAssOverrideTags,
} from './subtitle-style';

export interface SubtitleCue {
  /** Unique identifier (index-based after normalization). */
  id: number;
  /** Start time in seconds. */
  start: number;
  /** End time in seconds. */
  end: number;
  /** Cue text content (HTML tags stripped, whitespace normalized). */
  text: string;
}

/** Validation error returned instead of throwing. */
export interface SubtitleError {
  /** Line number where the error occurred (1-based), or 0 if unknown. */
  line: number;
  /** Human-readable error message. */
  message: string;
}

/** Result of parsing a subtitle file. */
export interface SubtitleParseResult {
  /** Parsed cues, sorted by start time. Empty array if parsing failed. */
  cues: SubtitleCue[];
  /** Any validation errors encountered during parsing. */
  errors: SubtitleError[];
  /** Detected format. */
  format: 'srt' | 'vtt' | 'ass' | null;
}

/**
 * Parse a subtitle file (SRT, VTT, or ASS).
 * Auto-detects format based on content.
 */
export function parseSubtitle(content: string): SubtitleParseResult {
  const trimmed = content.trim();
  if (trimmed.length === 0) {
    return {
      cues: [],
      errors: [{ line: 0, message: 'Empty file' }],
      format: null,
    };
  }

  if (trimmed.startsWith('WEBVTT')) {
    return parseVTT(trimmed);
  }

  // ASS detection: [Script Info] section header
  if (/^\[Script Info\]/i.test(trimmed)) {
    return parseASS(trimmed);
  }

  return parseSRT(trimmed);
}

// ---------------------------------------------------------------------------
// SRT Parser
// ---------------------------------------------------------------------------

function parseSRT(content: string): SubtitleParseResult {
  const errors: SubtitleError[] = [];
  const cues: SubtitleCue[] = [];

  const lines = content.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');

  let i = 0;

  while (i < lines.length) {
    while (i < lines.length && (lines[i] ?? '').trim() === '') {
      i++;
    }
    if (i >= lines.length) break;

    const currentLine = lines[i];
    if (currentLine === undefined) break;
    const indexLine = currentLine.trim();
    if (!/^\d+$/.test(indexLine)) {
      errors.push({
        line: i + 1,
        message: `Expected cue index, got: "${indexLine}"`,
      });
      i++;
      continue;
    }
    i++;

    if (i >= lines.length) {
      errors.push({
        line: i + 1,
        message: 'Unexpected end of file, expected timing line',
      });
      break;
    }

    const timingLine = lines[i];
    if (timingLine === undefined) break;
    const timingResult = parseTimingLine(timingLine.trim(), i + 1);
    if (!timingResult) {
      // Defensive: blank lines are consumed before this point, but guard
      // against edge cases. Empty timing lines are normal in YouTube
      // subtitles (music/silence gaps); skip silently. Non-empty malformed
      // lines are real errors.
      if (timingLine.trim() !== '') {
        errors.push({
          line: i + 1,
          message: `Invalid timing line: "${timingLine.trim()}"`,
        });
      }
      i++;
      continue;
    }

    if (timingResult.errors.length > 0) {
      errors.push(...timingResult.errors);
    }

    i++;

    const textLines: string[] = [];
    while (i < lines.length && (lines[i] ?? '').trim() !== '') {
      const textLine = lines[i];
      if (textLine !== undefined) {
        textLines.push(textLine);
      }
      i++;
    }

    const text = textLines.join('\n').trim();
    if (text.length === 0) {
      // Empty cue text (music/silence gaps in YouTube subtitles) — skip
      // silently instead of pushing a noisy warning.
      continue;
    }

    // Zero/negative-length cues (sync engine can clamp to 0 after a large
    // shift) are silently dropped — not errors, and not rendered.
    if (timingResult.end <= timingResult.start) continue;
    cues.push({
      id: cues.length,
      start: timingResult.start,
      end: timingResult.end,
      text: stripTags(text),
    });
  }

  cues.sort((a, b) => a.start - b.start);
  // SubsPlease-style rolling (stacked) ASS cues collapse into single cues.
  const rolled = mergeRollingCues(cues);
  const normalized = normalizeCues(rolled);

  return { cues: normalized, errors, format: 'srt' };
}

// ---------------------------------------------------------------------------
// VTT Parser
// ---------------------------------------------------------------------------

function parseVTT(content: string): SubtitleParseResult {
  const errors: SubtitleError[] = [];
  const cues: SubtitleCue[] = [];
  const asrFlags: boolean[] = [];

  const cleaned = stripVTTHeaders(content);
  const lines = cleaned.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');

  let i = 0;

  while (i < lines.length) {
    while (i < lines.length && (lines[i] ?? '').trim() === '') {
      i++;
    }
    if (i >= lines.length) break;

    const currentLine = lines[i];
    if (currentLine === undefined) break;

    if (currentLine.trim().toUpperCase() === 'NOTE') {
      i++;
      while (i < lines.length && (lines[i] ?? '').trim() !== '') {
        i++;
      }
      continue;
    }

    if (currentLine.trim().toUpperCase() === 'STYLE') {
      i++;
      while (i < lines.length && (lines[i] ?? '').trim() !== '') {
        i++;
      }
      continue;
    }

    let timingLine = currentLine;

    if (!currentLine.includes('-->')) {
      // Advance i BEFORE the EOF/nextLine checks below: when the loop
      // breaks here the consumed identifier is simply dropped, and when
      // it proceeds the parseTimingLine(line, i+1) report line matches
      // the timing line's position. Do not reorder this increment.
      i++;
      // A cue identifier with NO following timing line: the file ends
      // before a timing line appears (YouTube VTT can end mid-cue).
      // This is a truncated tail, not a real error — skip silently, same
      // as the empty cue text handling below (2026-08-09: the warning
      // flooded the error box at ~1788 and occupied 449 px of the
      // screen).
      if (i >= lines.length) {
        break;
      }
      const nextLine = lines[i];
      if (nextLine === undefined) {
        break;
      }
      timingLine = nextLine;
    }

    const timingResult = parseTimingLine(timingLine.trim(), i + 1);
    if (!timingResult) {
      // Defensive: blank lines are consumed before this point, but guard
      // against edge cases. Empty timing lines are normal in YouTube VTT
      // (music/silence gaps); skip silently. Non-empty malformed lines are
      // real errors.
      if (timingLine.trim() !== '') {
        errors.push({
          line: i + 1,
          message: `Invalid timing line: "${timingLine.trim()}"`,
        });
      }
      i++;
      continue;
    }

    if (timingResult.errors.length > 0) {
      errors.push(...timingResult.errors);
    }

    i++;

    const textLines: string[] = [];
    while (i < lines.length && (lines[i] ?? '').trim() !== '') {
      const textLine = lines[i];
      if (textLine !== undefined) {
        textLines.push(textLine);
      }
      i++;
    }

    const text = textLines.join('\n').trim();
    if (text.length === 0) {
      // Empty cue text (music/silence gaps in YouTube subtitles) — skip
      // silently instead of pushing a noisy warning.
      continue;
    }

    // Zero/negative-length cues are silently dropped (see SRT above).
    if (timingResult.end <= timingResult.start) continue;
    cues.push({
      id: cues.length,
      start: timingResult.start,
      end: timingResult.end,
      text: stripTags(text),
    });
    asrFlags.push(timingResult.isASR === true);
  }

  // --- YouTube ASR rolling-caption dedup (2026-08-21 live evidence) ---
  // ASR cues share the same sentence across 2-3 consecutive windows.
  // Deduplicate BEFORE sort+normalize so that same-start merging doesn't
  // accidentally re-join what we just collapsed.
  if (asrFlags.some((f) => f)) {
    const deduped = dedupRollingCues(
      cues.map((c, i) => ({ cue: c, isASR: asrFlags[i] === true })),
    );
    cues.length = 0;
    for (const d of deduped) cues.push(d);
  }

  cues.sort((a, b) => a.start - b.start);
  // Rolling merge runs BEFORE same-start normalization so stacked lines that
  // share a start time are already collapsed (mirrors the SRT path).
  const rolled = mergeRollingCues(cues);
  const normalized = normalizeCues(rolled);

  return { cues: normalized, errors, format: 'vtt' };
}

// ---------------------------------------------------------------------------
// ASS Parser (P1.3a)
// ---------------------------------------------------------------------------

/** Read the visible text of an ASS dialogue, omitting styling and drawings. */
function extractASSText(rawText: string): string {
  let drawing = false;
  let text = '';

  // Override-block scanning (nested braces, `\{` / `\}` escapes) is delegated
  // to the SAME tokenizer the display layer uses, so the mined text and the
  // on-screen text can never disagree about where a tag ends.
  for (const token of tokenizeAssText(rawText)) {
    if (token.type === 'text') {
      if (!drawing) text += token.text;
      continue;
    }
    // A malformed block carrying a nested `{` is dropped WHOLE, so a `\p1`
    // hidden inside it never toggles drawing mode either.
    if (token.discard === true) continue;
    for (const tag of splitAssTagList(token.body)) {
      const match = /^p(-?\d+)/.exec(tag);
      if (match) drawing = Number(match[1]) !== 0;
    }
  }

  return text.replace(/\\[Nn]/g, ' ');
}

function parseASS(content: string): SubtitleParseResult {
  const errors: SubtitleError[] = [];
  const dialogues: Array<{
    start: number;
    end: number;
    text: string;
    style: string | undefined;
  }> = [];
  /** `[V4+ Styles]` name → Alignment digit (1-9). ASS stores placement on the
   * STYLE (`Dial-JPN-TOP` = 8, `Dial-JPN` = 2), not on the dialogue text, so
   * without this table every cue loses its top/bottom/left/right position. */
  const styles = new Map<string, number>();
  let styleFields: string[] = [];
  let eventFields: string[] = [];
  let section = '';

  for (const rawLine of content.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n')) {
    const line = rawLine.trim();
    if (line.startsWith(';')) continue;
    if (line.startsWith('[') && line.includes(']')) {
      section = line.slice(1, line.indexOf(']')).toLowerCase();
      continue;
    }

    if (section === 'v4+ styles' || section === 'v4 styles') {
      const format = /^Format\s*:\s*(.*)$/i.exec(line);
      if (format) {
        styleFields = format[1]!.split(/\s*,\s*/);
        continue;
      }
      const style = /^Style\s*:\s*(.*)$/i.exec(line);
      if (!style || styleFields.length === 0) continue;
      const fields = style[1]!.split(',');
      if (fields.length > styleFields.length) {
        fields.splice(styleFields.length - 1, fields.length, fields.slice(styleFields.length - 1).join(','));
      }
      const nameIndex = styleFields.indexOf('Name');
      const alignIndex = styleFields.indexOf('Alignment');
      if (nameIndex < 0 || alignIndex < 0) continue;
      const name = fields[nameIndex]?.trim();
      const alignment = Number(fields[alignIndex]?.trim());
      if (name && Number.isInteger(alignment) && alignment >= 1 && alignment <= 9) {
        styles.set(name, alignment);
      }
      continue;
    }

    if (section !== 'events') continue;

    const format = /^Format\s*:\s*(.*)$/i.exec(line);
    if (format) {
      eventFields = format[1]!.split(/\s*,\s*/);
      continue;
    }
    const dialogue = /^Dialogue\s*:\s*(.*)$/i.exec(line);
    if (!dialogue) continue;
    if (eventFields.length === 0) {
      errors.push({ line: 0, message: 'ASS compiler error: missing Events Format line' });
      return { cues: [], errors, format: 'ass' };
    }

    const fields = dialogue[1]!.split(',');
    if (fields.length > eventFields.length) {
      fields.splice(eventFields.length - 1, fields.length, fields.slice(eventFields.length - 1).join(','));
    }
    const textIndex = eventFields.indexOf('Text');
    if (textIndex < 0 || fields[textIndex] === undefined) {
      errors.push({ line: 0, message: 'ASS compiler error: missing Text field' });
      return { cues: [], errors, format: 'ass' };
    }
    const parseTime = (value: string | undefined): number => {
      const parts = (value ?? '').split(':');
      return Number(parts[0]) * 3600 + Number(parts[1]) * 60 + Number(parts[2]);
    };
    dialogues.push({
      start: parseTime(fields[eventFields.indexOf('Start')]?.trim()),
      end: parseTime(fields[eventFields.indexOf('End')]?.trim()),
      text: fields[textIndex]!,
      style:
        eventFields.indexOf('Style') >= 0
          ? fields[eventFields.indexOf('Style')]?.trim()
          : undefined,
    });
  }

  const compiled = dialogues
    .filter((dialogue) => !(dialogue.start >= dialogue.end))
    .sort((a, b) => a.start - b.start || a.end - b.end);
  if (compiled.length === 0) {
    errors.push({ line: 0, message: 'No dialogue events found in ASS file' });
  }

  const cues: SubtitleCue[] = [];
  for (const [index, dialogue] of compiled.entries()) {
    if (isNaN(dialogue.start) || isNaN(dialogue.end)) {
      errors.push({
        line: 0,
        message: `Dialogue #${index + 1}: invalid timing (start=${String(dialogue.start)}, end=${String(dialogue.end)})`,
      });
      continue;
    }
    const visible = stripTags(extractASSText(dialogue.text));
    if (!visible || dialogue.end <= dialogue.start) continue;
    // Alignment: an inline `\an`/`\a` override wins; otherwise the style's
    // Alignment column decides (ASS default is 2 = bottom-center). The digit
    // is re-emitted as a leading `{\anN}` tag so the overlay's existing
    // alignment groups place the cue — top/middle/bottom and left/center/right
    // alike — without any display-layer change.
    const styleAlignment =
      dialogue.style !== undefined ? (styles.get(dialogue.style) ?? null) : null;
    const alignment = extractAssAlignment(dialogue.text) ?? styleAlignment;
    const text =
      alignment !== null && alignment !== 2
        ? `{\\an${alignment}}${visible}`
        : visible;
    cues.push({ id: cues.length, start: dialogue.start, end: dialogue.end, text });
  }
  return { cues: normalizeCues(mergeRollingCues(cues)), errors, format: 'ass' };
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

interface TimingResult {
  start: number;
  end: number;
  errors: SubtitleError[];
  /** True when the raw timing line contained `align:start position` (YouTube ASR). */
  isASR?: boolean;
}

function parseTimingLine(
  line: string,
  lineNumber: number,
): TimingResult | null {
  const errors: SubtitleError[] = [];

  const timingRegex =
    /^(\d{1,2}:\d{2}:\d{2}[,.:]\d{3})\s*-->\s*(\d{1,2}:\d{2}:\d{2}[,.:]\d{3})/;
  const match = line.match(timingRegex);

  if (!match) {
    return null;
  }

  const startStr = match[1];
  const endStr = match[2];
  if (startStr === undefined || endStr === undefined) {
    return null;
  }

  const start = parseTimestamp(startStr);
  const end = parseTimestamp(endStr);

  if (start === null) {
    errors.push({
      line: lineNumber,
      message: `Invalid start timestamp: "${startStr}"`,
    });
  }
  if (end === null) {
    errors.push({
      line: lineNumber,
      message: `Invalid end timestamp: "${endStr}"`,
    });
  }

  if (start === null || end === null) {
    return { start: start ?? 0, end: end ?? 0, errors };
  }

  // YouTube ASR subtitles include `align:start position:` in timing lines.
  const isASR = line.includes('align:start position');

  return { start, end, errors, isASR };
}

function parseTimestamp(timestamp: string): number | null {
  const normalized = timestamp.replace(',', '.').replace(':', '.');

  const parts = normalized.split(/[:.]/);
  if (parts.length !== 4) return null;

  const hours = Number(parts[0]);
  const minutes = Number(parts[1]);
  const seconds = Number(parts[2]);
  const milliseconds = Number(parts[3]);

  if (isNaN(hours) || isNaN(minutes) || isNaN(seconds) || isNaN(milliseconds)) {
    return null;
  }

  if (minutes >= 60 || seconds >= 60 || milliseconds >= 1000) {
    return null;
  }

  return hours * 3600 + minutes * 60 + seconds + milliseconds / 1000;
}

/**
 * Decode non-breaking space HTML entities that appear in subtitle files.
 * &nbsp; is the most common — it comes from ASS files and online subtitle
 * sources where the non-breaking space entity is used for formatting.
 * Numeric variants (&#160; / &#xA0;) are also covered.
 *
 * Only space-class entities are decoded. Standard XML escapes (&amp;,
 * &lt;, &gt;) are NOT decoded here because they would create ambiguity
 * with HTML tag stripping: decoded angle brackets would be incorrectly
 * treated as tags by the subsequent <...> regex.
 */
function decodeNBSPEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&#160;/g, ' ')
    .replace(/&#xA0;/gi, ' ');
}

/**
 * Strip HTML/VTT tags and normalize whitespace.
 * Used for both SRT and VTT.
 * &nbsp; entities are decoded first (non-breaking space → regular space)
 * to prevent literal "&nbsp;" text from reaching the display layer.
 * Literal <br>, <br/>, <br /> are normalized to a single space BEFORE
 * generic tag stripping, preventing words from gluing together.
 */
function stripTags(text: string): string {
  return decodeNBSPEntities(text)
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<[^>]*>/g, '')
    .replace(/\n/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Placement bucket of a cue for same-start merging.
 *
 * A leading `{\anN}` tag decides the placement; an untagged cue is the ASS
 * default (2 = bottom-center), which is also where SRT/VTT cues live. Cues on
 * DIFFERENT placements (top vs bottom, left vs right) are two separate lines
 * on screen — joining their text would glue a top line and a bottom line into
 * one box, so they are never merged.
 */
function cuePlacement(text: string): number {
  return leadingAssAlignment(text) ?? 2;
}

/**
 * Merge adjacent cues sharing the exact same start time into a single cue.
 * - Preserves source order for equal-start inputs (no sort-by-end).
 * - Joins nonempty text with a single space.
 * - Ends at max(end) of the group.
 * - Reindexes IDs after merge.
 * - Does NOT merge cues with different start times.
 * - Does NOT merge cues with different placements (leading `{\anN}`).
 */
function normalizeCues(cues: SubtitleCue[]): SubtitleCue[] {
  if (cues.length === 0) return [];

  const merged: SubtitleCue[] = [];
  let groupStart = cues[0]!.start;
  let groupEnd = cues[0]!.end;
  let groupPlacement = cuePlacement(cues[0]!.text);
  const groupTexts: string[] = [];
  if (cues[0]!.text.length > 0) groupTexts.push(cues[0]!.text);

  for (let i = 1; i < cues.length; i++) {
    const current = cues[i]!;
    if (current.start === groupStart && cuePlacement(current.text) === groupPlacement) {
      // Same start time — merge into current group
      groupEnd = Math.max(groupEnd, current.end);
      if (current.text.length > 0) groupTexts.push(current.text);
    } else {
      // Different start — flush previous group
      merged.push({
        id: merged.length,
        start: groupStart,
        end: groupEnd,
        text: groupTexts.join(' '),
      });
      groupStart = current.start;
      groupEnd = current.end;
      groupPlacement = cuePlacement(current.text);
      groupTexts.length = 0;
      if (current.text.length > 0) groupTexts.push(current.text);
    }
  }

  // Flush last group
  merged.push({
    id: merged.length,
    start: groupStart,
    end: groupEnd,
    text: groupTexts.join(' '),
  });

  return merged;
}

/**
 * Merge SubsPlease-style rolling (stacked) ASS cues into single cues.
 *
 * Fansub ASS (e.g. SubsPlease) frequently emits a rapid pair of Dialogue
 * lines where the second one REPEATS the first and appends the rest of the
 * sentence — the overlay therefore flickers short-line → long-line while the
 * panel shows both rows:
 *
 *   id=10  12.00 → 12.40  「生息する獲物の 量によって決まります」
 *   id=11  12.40 → 13.20  「生息する獲物の 量によって決まります 入るわけないか ごめん なんでもない」
 *
 * This collapses such a run into ONE cue that spans from the FIRST line's
 * start to the LAST line's end, carrying the fullest (last) text.
 *
 * A `prev` is absorbed into `next` only when ALL of the following hold:
 *   1. Touching:      `|next.start - prev.end| <= 0.2 s` (these ASS files
 *                     chain cues with no gap).
 *   2. Stacked:       whitespace-normalized `next.text` STARTS WITH
 *                     normalized `prev.text`.  Normalization folds runs of
 *                     whitespace (incl. U+3000 ideographic space) to a
 *                     single space and trims both ends — used for COMPARISON
 *                     only; the raw `next.text` is kept as the merged text.
 *   3. Growing:       normalized `next.text` is strictly longer.
 *   4. Not a closed sentence: the head's normalized text must NOT already end
 *                     with sentence-final punctuation (`。！？.!?`).  Two
 *                     touching, prefix-related cues where the FIRST one is a
 *                     complete sentence are two sentences, not a rolling
 *                     caption.
 *   5. Not a mid-word Latin join: see `isMidWordLatinJoin` — the join point
 *                     must not fall between two ASCII word characters.
 *
 * Chains (A → AB → ABC) collapse into a single cue (`start = A.start`,
 * `end = ABC.end`, `text = ABC.text`).  Cues that do not satisfy every
 * condition pass through unchanged, and source order is preserved.
 *
 * Unlike the YouTube ASR dedup this is format-agnostic and runs on the
 * normalized cue list of EVERY parser (SRT/VTT/ASS), including cues returned
 * by the native Rust parser.
 */
export function mergeRollingCues(cues: readonly SubtitleCue[]): SubtitleCue[] {
  if (cues.length === 0) return [];

  // Mutable working copies — `cues` itself stays readonly.
  const working = cues.map((cue) => ({ ...cue }));
  const normalizedTexts = working.map((cue) => normalizeForRollingCompare(cue.text));
  const merged: SubtitleCue[] = [];

  // `head` is the running representative: the start of a potential rolling
  // run, carrying the earliest start time.  When `working[i]` extends it we
  // fold the fuller text/time into `head` instead of pushing either cue yet,
  // so a chain (A→AB→ABC) collapses in a single pass.
  let head = working[0]!;
  let headNorm = normalizedTexts[0]!;

  for (let i = 1; i < working.length; i += 1) {
    const next = working[i]!;
    const nextNorm = normalizedTexts[i]!;

    const touching = Math.abs(next.start - head.end) <= 0.2;
    // Different placement (top vs bottom, left vs right) is a different line on
    // screen: a rolling continuation never moves the caption, so mismatched
    // placements are separate cues even when the text happens to be a prefix.
    const samePlacement =
      (leadingAssAlignment(head.text) ?? 2) ===
      (leadingAssAlignment(next.text) ?? 2);
    const stacked = nextNorm.startsWith(headNorm) && nextNorm.length > headNorm.length;
    const closedSentence = endsWithSentenceTerminal(headNorm);
    const closerOnlyHead = isCloserOnlyLine(headNorm);
    const midWordLatin = isMidWordLatinJoin(headNorm, nextNorm);

    if (
      touching &&
      samePlacement &&
      stacked &&
      !closedSentence &&
      !closerOnlyHead &&
      !midWordLatin
    ) {
      // Absorb `head` into `next`: the span now reaches back to head.start
      // and carries the fuller (next) text. Placements match (guaranteed by
      // `samePlacement`), so `next`'s own leading tag is already the right one.
      head = { ...next, start: head.start };
      headNorm = nextNorm;
      continue;
    }

    merged.push(head);
    head = next;
    headNorm = nextNorm;
  }

  merged.push(head);

  // Dense reindex: a source id is NOT preserved by the merge.  Consumers must
  // take ids from the cues returned HERE (i.e. from `parseSubtitle().cues`),
  // never from the raw source rows — the merged run carries the fullest text
  // but a positional id, and duplicate/absent source ids would break the
  // `activeCueId` / panel scroll-key contract.
  return merged.map((cue, index) => ({ ...cue, id: index }));
}

/** Characters that may trail a sentence terminal inside a quoted span. */
const TRAILING_CLOSER_RE = /[」』）】》〉”’"'\)\]]+$/;

/** Characters that close a sentence in Japanese / Chinese / Latin text. */
const SENTENCE_TERMINAL_RE = /[。！？.!?]$/;

/**
 * Whether the running (head) text already reads as a complete sentence.
 *
 * Rolling captions grow a sentence that is still open (`生息する獲物の` →
 * `生息する獲物の 量によって決まります`).  A head that ends with `。` / `！` /
 * `.` is done — the next touching cue is a DIFFERENT sentence that merely
 * happens to share a prefix, and merging them would delete the first one's own
 * timing window.
 *
 * The terminal may be followed by a closing quote / bracket
 * (`「終わり。」`).  Testing the raw tail would leave `」` as the last character
 * and treat a finished quoted sentence as still open, which merged
 * `「終わり。」` with `「終わり。」次の文` and deleted the first cue's display
 * window — so the trailing closers are stripped BEFORE the test.
 */
function endsWithSentenceTerminal(normalizedHead: string): boolean {
  const withoutClosers = normalizedHead.replace(TRAILING_CLOSER_RE, '');
  if (withoutClosers.length === 0) return false;
  return SENTENCE_TERMINAL_RE.test(withoutClosers);
}

/**
 * Whether the head text is nothing but closing brackets / quotes (`」`, `）`).
 *
 * Example (the bug this guards):
 *
 *   id=0  1.00 → 1.40  `」`
 *   id=1  1.40 → 2.00  `」次`
 *
 * `next` starts with `head` and is longer, so the bare prefix test absorbed
 * the first cue: its 0.4 s display window vanished and ONLY `」次` was shown
 * from 1.00. A head made purely of closers carries no sentence to extend (it
 * is usually the tail of a line the source split across events), so it is
 * never a rolling prefix — the cues stay separate and each keeps its timing.
 *
 * This is deliberately NOT folded into `endsWithSentenceTerminal`: that
 * predicate answers "is this sentence finished?", and a bracket-only line is
 * not a finished sentence at all.
 */
function isCloserOnlyLine(normalizedHead: string): boolean {
  return normalizedHead.replace(TRAILING_CLOSER_RE, '').length === 0;
}

/**
 * Whether `next` continues `head` in the MIDDLE of a Latin word.
 *
 * Example (the bug this guards):
 *
 *   id=0  10.00 → 10.40  `Yes`
 *   id=1  10.40 → 11.20  `Yesterday I went to the store`
 *
 * `next` starts with `head` and is longer, so the bare prefix test collapsed
 * them into one cue showing `Yesterday I went to the store` from 10.00 — a
 * different sentence, displayed 0.4 s early.
 *
 * WHY **every** mid-word Latin join is rejected (including `A` → `AB`):
 * `Yes`/`Yesterday` and `A`/`AB` are STRUCTURALLY IDENTICAL — in both cases the
 * head is a prefix of the first word of the next cue.  Nothing in the two
 * strings distinguishes a genuine rolling extension from a coincidence, so any
 * rule that rescues `A` → `AB` also rescues `Yes` → `Yesterday`.  The real
 * damage of a false merge (a separate sentence collapses into one unreadable
 * line, shown too early) is worse than the miss of a mid-word extension (the
 * cues stay separate and still read correctly, one line at a time), so
 * mid-word Latin joins are refused unconditionally.
 *
 * CJK continuation stays allowed (`あ` → `あい`): Japanese/Chinese have no word
 * delimiters, so a character continuation there IS the normal rolling shape.
 * A boundary (whitespace, punctuation, or any non-ASCII char) on either side
 * of the join keeps the merge legal (`A` → `A B`).
 */
function isMidWordLatinJoin(headNorm: string, nextNorm: string): boolean {
  const join = headNorm.length;
  const before = headNorm.slice(-1);
  const after = nextNorm.slice(join, join + 1);
  if (before.length === 0 || after.length === 0) return false;
  return isAsciiWordChar(before) && isAsciiWordChar(after);
}

/** ASCII letters and digits — the only characters that form Latin "words". */
function isAsciiWordChar(char: string): boolean {
  return /^[A-Za-z0-9]$/.test(char);
}

/**
 * Minimum share of CJK characters that must be kana for the text to read as
 * Japanese (`私の部屋に` = 2/5 = 0.4 → `ja`; `我们的房间カ` = 1/6 = 0.17 → `zh`).
 */
const KANA_DOMINANCE_SHARE = 0.3;

/**
 * Language tag for a subtitle's own text.
 *
 * Chromium resolves `word-break: auto-phrase` with ICU phrase segmentation for
 * the ELEMENT's language. Entei's document language is the UI language (`id`),
 * so without an explicit `lang` on the text element Japanese subtitles are
 * segmented as Indonesian and fall back to breaking between any two ideographs
 * (`私の部 | 屋に…`). Tagging the text with its real language lets the phrase
 * dictionary apply (`…あなた / 私の部屋に…`).
 *
 * The decision is a SCRIPT-RATIO vote, not a first-match test: a single stray
 * kana inside a Chinese line must not relabel the whole line as Japanese
 * (`我们的房间カ` is Chinese with one katakana).  Counting only CJK
 * characters, Hangul wins from 50% up and kana wins from 30% up (Japanese prose
 * is kana-majority; a kana share below 30% next to Han text is a stray kana
 * inside Chinese).  Everything else with Han in it is `zh`.
 *
 * KNOWN LIMITATION: Han-only text is reported as `zh` because a bare run of
 * ideographs carries no information that distinguishes Japanese from Chinese.
 * `私部屋` is therefore tagged `zh` even though it is Japanese — an intentional
 * mis-split accepted in exchange for never mis-tagging genuinely Chinese text.
 * Callers that KNOW the track language (embedded MKV track `lang`, a jimaku
 * result) must pass it to {@link resolveSubtitleLang} instead of relying on
 * this heuristic.
 *
 * Non-CJK text returns `undefined` so the element inherits the document
 * language and Latin wrapping is untouched.
 */
export function detectSubtitleLang(
  text: string,
): 'ja' | 'zh' | 'ko' | undefined {
  const kana = countMatches(text, /[\u3040-\u30ff]/g);
  const hangul = countMatches(text, /[\uac00-\ud7af\u1100-\u11ff]/g);
  const han = countMatches(text, /[\u4e00-\u9fff]/g);

  const cjk = kana + hangul + han;
  if (cjk === 0) return undefined;
  // Hangul is decisive on its own (Korean text may embed Hanja).
  if (hangul / cjk >= 0.5) return 'ko';
  // Japanese needs kana in meaningful proportion, not just one stray kana in
  // an otherwise Chinese line.
  if (kana / cjk >= KANA_DOMINANCE_SHARE) return 'ja';
  return 'zh';
}

/** BCP-47 primary subtags this module can tag an element with. */
export type SubtitleLangTag = 'ja' | 'zh' | 'ko';

/**
 * Language tag for one subtitle text, preferring a language the CALLER already
 * knows (the embedded track's `lang`, a jimaku result) over the heuristic.
 *
 * `known` accepts the spellings subtitle sources actually emit — ISO 639-1
 * (`ja`), ISO 639-2/B (`jpn`), bare `jp`, regional tags (`ja-JP`, `zh-Hans`) and
 * full English names (`Japanese`).  Anything unrecognized falls back to
 * {@link detectSubtitleLang}, so an unknown/garbage tag can never degrade the
 * tag below today's behaviour.
 */
export function resolveSubtitleLang(
  known: string | null | undefined,
  text: string,
): SubtitleLangTag | undefined {
  return normalizeSubtitleLangTag(known) ?? detectSubtitleLang(text);
}

/**
 * Spellings subtitle sources actually emit for each language: ISO 639-1 (`ja`),
 * ISO 639-2/B (`jpn`), bare `jp`, and the English name.
 */
const JAPANESE_TAGS = new Set(['ja', 'jpn', 'jp', 'japanese']);
const KOREAN_TAGS = new Set(['ko', 'kor', 'kr', 'korean']);
const CHINESE_TAGS = new Set(['zh', 'chi', 'zho', 'cn', 'chinese']);

/** Map a source language tag to `ja` / `zh` / `ko`, or null when unknown. */
export function normalizeSubtitleLangTag(
  known: string | null | undefined,
): SubtitleLangTag | null {
  if (typeof known !== 'string') return null;
  // Primary subtag before `-` / `_`, lowercased: `ja-JP` → `ja`.
  const primary = (known.trim().toLowerCase().split(/[-_]/)[0] ?? '').trim();
  if (primary.length === 0) return null;
  if (JAPANESE_TAGS.has(primary)) return 'ja';
  if (KOREAN_TAGS.has(primary)) return 'ko';
  if (CHINESE_TAGS.has(primary)) return 'zh';
  return null;
}

/** Count non-overlapping matches of a global regex in `text`. */
function countMatches(text: string, pattern: RegExp): number {
  return text.match(pattern)?.length ?? 0;
}

/** Fold whitespace runs (incl. U+3000) to single spaces and trim, for comparison.
 * ASS override blocks are stripped first so a cue and its rolling continuation
 * compare by VISIBLE text even when only one of them carries `{\an8}`. */
function normalizeForRollingCompare(text: string): string {
  return stripAssOverrideTags(text)
    .replace(/[\s\u3000]+/g, ' ')
    .trim();
}

// ---------------------------------------------------------------------------
// YouTube ASR rolling-caption dedup
// ---------------------------------------------------------------------------

/**
 * Remove duplicate cues produced by YouTube auto-generated subtitles (ASR).
 *
 * YouTube ASR uses rolling windows: the same sentence appears in 2-3
 * consecutive cues with slightly shifted times and progressively more
 * complete text.  Evidence (2026-08-21, live VTT served by YouTube):
 *
 *   00:00:01.040 --> 00:00:01.299  align:start position:0%
 *   あいつら君が来るの楽しみにしてたんだぞ。…
 *
 *   00:00:01.299 --> 00:00:01.309  align:start position:0%
 *   あいつら君が来るの楽しみにしてたんだぞ。…
 *
 *   00:00:01.309 --> 00:00:07.269  align:start position:0%
 *   あいつら君が来るの楽しみにしてたんだぞ。…
 *   [音楽]
 *
 * Non-ASR subtitles (torrent SRT/VTT/ASS) are passed through unchanged.
 *
 * @param entries - Cue + ASR flag pairs (preserves insertion order).
 * @returns Deduplicated cues with re-assigned IDs.
 */
function dedupRollingCues(
  entries: { cue: SubtitleCue; isASR: boolean }[],
): SubtitleCue[] {
  if (entries.length === 0) return [];

  const result: SubtitleCue[] = [];
  let prev: SubtitleCue | null = null;

  for (const { cue, isASR } of entries) {
    // Non-ASR cues pass through completely unchanged.
    if (!isASR) {
      if (prev !== null) {
        result.push({ ...prev, id: result.length });
        prev = null;
      }
      result.push({ ...cue, id: result.length });
      continue;
    }

    // ASR cue — compare with previous.
    if (prev === null) {
      prev = { ...cue };
      continue;
    }

    const prevNorm = prev.text.trim().replace(/\s+/g, ' ');
    const curNorm = cue.text.trim().replace(/\s+/g, ' ');

    // Rule 1: whitespace-only or empty text → drop current.
    if (curNorm.length === 0) {
      continue;
    }

    // Rule 2: same text after normalization → keep the longer time span.
    if (prevNorm === curNorm) {
      prev.end = Math.max(prev.end, cue.end);
      continue;
    }

    // Rule 3: current is a prefix-extension of previous (ASR mid-word split)
    // — only when overlapping/adjacent (0.5 s tolerance).
    if (
      curNorm.startsWith(prevNorm) &&
      cue.start <= prev.end + 0.5
    ) {
      prev.text = cue.text;
      prev.end = Math.max(prev.end, cue.end);
      continue;
    }

    // Rule 3': previous is a prefix-extension of current (rolling window
    // drops leading words) — keep prev, extend end. Same 0.5 s guard.
    if (
      prevNorm.endsWith(curNorm) &&
      cue.start <= prev.end + 0.5
    ) {
      prev.end = Math.max(prev.end, cue.end);
      continue;
    }

    // Rule 4: different text → flush previous, keep current as new prev.
    result.push({ ...prev, id: result.length });
    prev = { ...cue };
  }

  // Flush last pending cue.
  if (prev !== null) {
    result.push({ ...prev, id: result.length });
  }

  return result;
}

/** Strip VTT file header. */
function stripVTTHeaders(content: string): string {
  const lines = content.split('\n');
  const result: string[] = [];
  let i = 0;

  const firstLine = lines[0];
  if (firstLine !== undefined && firstLine.trim().startsWith('WEBVTT')) {
    i = 1;
    while (i < lines.length && (lines[i] ?? '').trim() !== '') {
      i++;
    }
    if (i < lines.length && (lines[i] ?? '').trim() === '') {
      i++;
    }
  }

  while (i < lines.length) {
    const line = lines[i];
    if (line !== undefined) {
      result.push(line);
    }
    i++;
  }

  return result.join('\n');
}

export function detectFormat(content: string): 'srt' | 'vtt' | 'ass' | null {
  const trimmed = content.trim();
  if (trimmed.startsWith('WEBVTT')) return 'vtt';
  if (/^\[Script Info\]/i.test(trimmed)) return 'ass';
  if (/^\d+\s*\n/.test(trimmed)) return 'srt';
  return null;
}

export function validateSubtitle(content: string): SubtitleError[] {
  const result = parseSubtitle(content);
  return result.errors;
}

// --- P1.3a.1: Shared active-cue lookup --------------------------------------

/**
 * Upper bound on how many same-time cues the overlay will stack.
 * ASS files legitimately overlap several Dialogue lines (karaoke, layered
 * translations), but a runaway file can emit dozens at one timestamp and turn
 * the overlay into an unreadable wall.  4 keeps the common 2–3-line overlap
 * fully visible while cutting off the pathological cases.
 */
export const MAX_STACKED_ACTIVE_CUES = 4;

/**
 * Find EVERY cue active at a given time, preserving the original array order
 * (which is the parser's read/chronological order), capped at
 * `MAX_STACKED_ACTIVE_CUES`.
 *
 * The boundary contract matches {@link findActiveCue}: inclusive start
 * (`time >= cue.start`), exclusive end (`time < cue.end`).  Unlike the single
 * variant this returns all matches, so ASS's simultaneous-Dialogue layering
 * can be reproduced by stacking them in the overlay.
 */
export function findActiveCues(
  cues: readonly SubtitleCue[],
  time: number,
): SubtitleCue[] {
  const matches: SubtitleCue[] = [];
  for (const cue of cues) {
    if (time >= cue.start && time < cue.end) {
      matches.push(cue);
      if (matches.length >= MAX_STACKED_ACTIVE_CUES) break;
    }
  }
  return matches;
}

/**
 * Find the active subtitle cue at a given time.
 * Inclusive start (time >= cue.start), exclusive end (time < cue.end).
 * Returns the matching cue, or null if no cue is active at `time`.
 *
 * This is the single source of truth for the REPRESENTATIVE active cue, used
 * by the subtitle panel (highlighting / auto-scroll), Anki mining and audio
 * clipping.  The overlay uses {@link findActiveCues} instead so it can stack
 * every same-time cue.
 */
export function findActiveCue(
  cues: readonly SubtitleCue[],
  time: number,
): SubtitleCue | null {
  for (const cue of cues) {
    if (time >= cue.start && time < cue.end) return cue;
  }
  return null;
}
