/**
 * native-subtitle — the Android half of the subtitle pipeline.
 * ---------------------------------------------------------------------------
 * On desktop the active cue is rendered by `SubtitleOverlay`: DOM text sitting
 * above the native picture, exactly like asbplayer's web overlay. On Android
 * that stacking is impossible.
 *
 * Why: one WebView is drawn as a single block, so its whole content is either
 * above the mpv `SurfaceView` or below it — a DOM element can never be placed
 * between the video surface and the SVG controls that live in the same
 * document. Painting the cue above the picture is what put a dark subtitle box
 * over the video; painting it below means painting it nowhere. So on Android
 * the picture AND its text are produced by the engine itself:
 *
 *   top    : player UI (WebView DOM — controls, SVG, panels)
 *   middle : mpv SurfaceView (video frame + engine-rendered subtitles)
 *   bottom : black backdrop plate
 *
 * This module is the pure half of that contract: decide which of the three
 * formats the source text is, and — when there is no source text at all
 * (embedded tracks extracted from the container) — turn the parsed cues back
 * into a plain SRT the engine can load. Keeping it pure lets the format
 * sniffing and the SRT serializer be unit tested with no device.
 * ---------------------------------------------------------------------------
 */

import type { SubtitleCue } from './subtitle-reader';

/** Formats mpv can load directly, by file extension. */
export type NativeSubtitleFormat = 'srt' | 'ass' | 'vtt';

/**
 * Upper bound on the text handed to the engine (~4 MiB of UTF-16).
 *
 * Mirrors `MAX_SUBTITLE_CHARS` in the Android plugin: a real subtitle file is
 * two orders of magnitude smaller, so anything past this is not a subtitle and
 * must not be staged into the app cache.
 */
export const MAX_NATIVE_SUBTITLE_CHARS = 4 * 1024 * 1024;

/** One engine-bound subtitle: the file text plus the extension mpv needs. */
export interface NativeSubtitlePayload {
  content: string;
  format: NativeSubtitleFormat;
}

/** First text cue's start, in the `HH:MM:SS,mmm` SRT timestamp form. */
function srtTimestamp(seconds: number): string {
  const clamped = Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
  const totalMs = Math.round(clamped * 1000);
  const ms = totalMs % 1000;
  const totalSeconds = (totalMs - ms) / 1000;
  const s = totalSeconds % 60;
  const m = ((totalSeconds - s) / 60) % 60;
  const h = (totalSeconds - s - m * 60) / 3600;
  const pad = (value: number, width: number) => String(value).padStart(width, '0');
  return `${pad(h, 2)}:${pad(m, 2)}:${pad(s, 2)},${pad(ms, 3)}`;
}

/** Track language / styling directives that mpv's own parser handled already. */
const ASS_OVERRIDE_TAG = /\{[^}]*\}/g;

/**
 * Decide a subtitle text's format from its content.
 *
 * Extension is not available here (the text arrives over IPC as a string), and
 * getting it wrong is not cosmetic: libass parses ASS and SRT through different
 * readers, so an ASS payload staged as `.srt` renders as a single block of
 * dialogue with the headers inlined.
 *
 * The Dialogue match requires ASS's own time form (`0:00:01.00`, dot separated)
 * after the layer field, so a subtitle line that merely STARTS with the word
 * `Dialogue:` stays an SRT cue instead of flipping the whole file's parser.
 */
export function detectSubtitleFormat(text: string): NativeSubtitleFormat {
  const head = text.slice(0, 4096);
  if (
    /^\uFEFF?\s*\[Script Info\]/i.test(head) ||
    /^\s*Dialogue\s*:\s*[^,\n]*,\s*\d+:\d{2}:\d{2}\.\d{1,3},/im.test(head)
  ) {
    return 'ass';
  }
  if (/^\uFEFF?\s*WEBVTT/.test(head)) return 'vtt';
  return 'srt';
}

/**
 * Serialize cues back into SRT.
 *
 * Used only when the web layer has cues but no source text (an embedded track
 * extracted by the engine). The engine owns the timing afterwards, so this must
 * carry the ORIGINAL cue times, never a sub-delay-shifted copy — the delay is
 * applied by mpv's own `sub-delay`, and baking it in here would apply it twice.
 */
export function buildSrtFromCues(
  cues: readonly Pick<SubtitleCue, 'start' | 'end' | 'text'>[],
): string {
  const blocks: string[] = [];
  let index = 0;
  for (const cue of cues) {
    const text = cue.text.replace(ASS_OVERRIDE_TAG, '').replace(/\\N/gi, '\n').trim();
    if (!text) continue;
    index += 1;
    blocks.push(
      `${index}\n${srtTimestamp(cue.start)} --> ${srtTimestamp(cue.end)}\n${text}`,
    );
  }
  return blocks.length > 0 ? `${blocks.join('\n\n')}\n` : '';
}

/**
 * The payload the engine should hold for the current subtitle state — or null
 * for "no subtitles".
 *
 * `text` wins when it exists: it is the file exactly as the user picked it, so
 * ASS styling and any cue the parser dropped survive. Cues are the fallback for
 * engine-extracted embedded tracks, which have no text form left.
 */
export function buildNativeSubtitle(
  text: string | null | undefined,
  cues: readonly Pick<SubtitleCue, 'start' | 'end' | 'text'>[] = [],
): NativeSubtitlePayload | null {
  const source = typeof text === 'string' ? text : '';
  if (source.trim().length > 0) {
    if (source.length > MAX_NATIVE_SUBTITLE_CHARS) return null;
    return { content: source, format: detectSubtitleFormat(source) };
  }
  const srt = buildSrtFromCues(cues);
  if (srt.length === 0 || srt.length > MAX_NATIVE_SUBTITLE_CHARS) return null;
  return { content: srt, format: 'srt' };
}
