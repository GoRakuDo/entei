/**
 * SubtitleOverlay — Renders the active subtitle as selectable DOM text over video.
 * ---------------------------------------------------------------------------
 * P1.3a.1: Yomitan-compatible selectable overlay.
 * P1.3a.2: Caption display modes (visible / blurred / hidden).
 * P2.1: Configurable appearance (font size, colors, padding, position).
 *
 * Design:
 * - Renders inside .entei-player-surface, above video, below custom controls.
 * - Uses normal DOM text with user-select: text, pointer-events: auto.
 * - Explicit data-entei-subtitle-overlay attribute for Yomitan scan targeting.
 * - Does NOT stop propagation — PlayerApp surface handler ignores overlay targets.
 * - No aria-live (frequently changing text would be noisy for screen readers).
 * - The subtitle language tag comes from the caller's known track language when
 *   available, otherwise from a script-ratio heuristic.
 * - Renders nothing when no active cue OR mode is 'hidden'.
 * - 'blurred': CSS filter blur applied; pointer/touch reveal managed by PlayerApp.
 * - All colors are canonical oklch(...) strings.
 * --------------------------------------------------------------------------- */
'use client';

import { useMemo } from 'react';
import type { SubtitleCue } from '@/features/player/subtitle-reader';
import { resolveSubtitleLang } from '@/features/player/subtitle-reader';
import type { CaptionDisplayMode } from '@/features/player/control-helpers';
import { shouldTriggerBlurHover } from '@/features/player/control-helpers';
import {
  assAlignmentHorizontal,
  assAlignmentVertical,
  splitAssRuns,
  type AssDisplayText,
  type AssHorizontal,
  type AssTextRun,
  type AssTextSegment,
  type AssVertical,
} from '@/features/player/subtitle-style';

interface SubtitleAppearanceSettings {
  fontSize: number; // px
  textColor: string; // oklch(...) string
  backgroundColor: string; // oklch(...) string with alpha
  backgroundPadding: number; // px (uniform)
  verticalPosition: number; // px (bottom offset)
}

interface SubtitleOverlayProps {
  /** All parsed subtitle cues. */
  cues: readonly SubtitleCue[];
  /** ID of the currently active cue, or null. */
  activeCueId: number | null;
  /**
   * EVERY cue active right now, in read order (capped by the caller via
   * `MAX_STACKED_ACTIVE_CUES`). The overlay stacks all of them so ASS's
   * same-time Dialogue layering is reproduced. Optional: when omitted the
   * overlay falls back to the single `activeCueId` (legacy callers / tests).
   */
  activeCueIds?: number[];
  /** P1.3a.2: Current caption display mode. */
  displayMode: CaptionDisplayMode;
  /**
   * P1.3a.2: Whether the blurred overlay is currently revealed (text visible).
   * Only meaningful when displayMode === 'blurred'.
   * Desktop: true while pointer is over overlay. Mobile: true while tapped.
   */
  isRevealed: boolean;
  /** Pointer enter on overlay — desktop mouse only (cancels restore timer). */
  onPointerEnter?: (e: React.PointerEvent) => void;
  /** Pointer leave on overlay — desktop mouse only (starts restore timer). */
  onPointerLeave?: (e: React.PointerEvent) => void;
  /** Touch tap on overlay (mobile — pauses media and reveals text). */
  onTouchTap?: () => void;
  /** P2.1: Configurable appearance settings. */
  appearance: SubtitleAppearanceSettings;
  /**
   * Language of the subtitle TRACK, when the caller knows it (an embedded
   * MKV track's `lang`, a jimaku result). Preferred over the text heuristic
   * inside {@link resolveSubtitleLang}; unknown/absent falls back to it.
   */
  subtitleLang?: string | null;
}

/**
 * A run resolved into the flat shape the overlay positions and renders.
 * `segments` is what actually paints (per-style-change spans); `ass` is the
 * run-level aggregate kept for the alignment/appearance contract.
 */
function runToOverlayRun(run: AssTextRun): {
  text: string;
  ass: AssDisplayText;
  segments: AssTextSegment[];
} {
  return {
    text: run.text,
    segments: run.segments,
    ass: {
      text: run.text,
      alignment: run.alignment,
      fontSize: run.fontSize,
      color: run.color,
      bold: run.bold,
      italic: run.italic,
    },
  };
}

/** A single cue resolved into what the overlay needs to render it. */
interface OverlayCueItem {
  key: string;
  text: string;
  /**
   * Inline-styled slices in display order. An ASS tag applies FORWARD only, so
   * `{\c&H0000FF&}` mid-line must not repaint the text before it (see
   * AssTextSegment). Every run has at least one segment.
   */
  segments: AssTextSegment[];
  ass: AssDisplayText | null;
  vertical: AssVertical;
  horizontal: AssHorizontal;
}
/**
 * A group of cues that share the same alignment and therefore stack inside
 * ONE positioned overlay block (ASS layers several Dialogue lines at the same
 * `\an` as a single block).
 */
type OverlayCueGroup = OverlayCueItem[];

/**
 * Resolve the cues to render, in read order, grouped so that consecutive cues
 * sharing an alignment form one stacked block. A different alignment in the
 * mix starts a new, independently positioned group. Tag-only cues (e.g. only
 * `\an8`, empty once tags are stripped) are dropped.
 */
function buildOverlayGroups(
  cues: readonly SubtitleCue[],
  ids: readonly number[],
): OverlayCueGroup[] {
  const groups: OverlayCueGroup[] = [];
  const push = (item: OverlayCueItem) => {
    const prevGroup = groups[groups.length - 1];
    const prev = prevGroup?.[prevGroup.length - 1];
    if (
      prev &&
      prev.vertical === item.vertical &&
      prev.horizontal === item.horizontal
    ) {
      prevGroup.push(item);
    } else {
      groups.push([item]);
    }
  };

  for (const id of ids) {
    const cue = cues.find((c) => c.id === id);
    if (!cue) continue;

    // EVERY cue goes through splitAssRuns, including the single-run case: the
    // run carries the per-segment style, and using the cue-level aggregate
    // (interpretAssDisplay) here would repaint the whole line with the LAST
    // style in it. A tag-only cue yields zero runs and renders nothing, same
    // contract as before.
    //
    // A cue may carry SEVERAL alignment runs (two speakers concatenated into
    // one Dialogue event, e.g. `{\an8}TV line character line`). Each run is
    // placed independently so the character's line lands at the bottom while
    // the sign line stays on top.
    splitAssRuns(cue.text).forEach((run, runIndex) => {
      const resolved = runToOverlayRun(run);
      push({
        key: `${cue.id}-${runIndex}`,
        text: resolved.text,
        segments: resolved.segments,
        ass: resolved.ass,
        vertical: assAlignmentVertical(run.alignment),
        horizontal: assAlignmentHorizontal(run.alignment),
      });
    });
  }
  return groups;
}

export function SubtitleOverlay({
  cues,
  activeCueId,
  activeCueIds,
  displayMode,
  isRevealed,
  onPointerEnter,
  onPointerLeave,
  onTouchTap,
  appearance,
  subtitleLang,
}: SubtitleOverlayProps) {
  // Which cue ids to render. Prefer the multi-cue list (ASS same-time
  // layering); fall back to the single representative cue when the caller
  // did not pass `activeCueIds`.
  const ids = useMemo(
    () =>
      activeCueIds !== undefined
        ? activeCueIds
        : activeCueId !== null
          ? [activeCueId]
          : [],
    [activeCueIds, activeCueId],
  );

  const groups = useMemo(
    () => buildOverlayGroups(cues, ids),
    [cues, ids],
  );

  // hidden mode: render nothing. Also hides cues that become empty once ASS
  // override tags are stripped (e.g. a cue that is only `\an8`).
  if (groups.length === 0 || displayMode === 'hidden') return null;

  // The wrapper's alignment / data-ass-align tracks the LEAD (first) group —
  // it is the dominant block. Additional groups render as siblings.
  const [leadGroup] = groups;
  if (!leadGroup) return null;
  const lead = leadGroup[0];
  if (!lead) return null;
  const vertical = lead.vertical;
  const horizontal = lead.horizontal;

  const blurred = displayMode === 'blurred' && !isRevealed;
  // Only mouse hover drives the reveal timers (touch/pen must not schedule).
  const handleEnter = (e: React.PointerEvent) => {
    if (shouldTriggerBlurHover(e.pointerType)) onPointerEnter?.(e);
  };
  const handleLeave = (e: React.PointerEvent) => {
    if (shouldTriggerBlurHover(e.pointerType)) onPointerLeave?.(e);
  };
  const overlayRevealed = blurred ? undefined : '';

  /**
   * Inline style of ONE segment. `null` means "inherit", so a segment only
   * declares the properties its own tags set — that is what keeps an ASS tag
   * from reaching backwards over the text before it.
   *
   * `runFontSize` is the size the `<p>` already publishes through
   * `--entei-subtitle-font-size`. A segment that does NOT change the size must
   * leave `font-size` alone: an inline px would outrank player.css, and the
   * portrait/phone cap lives in that stylesheet as
   * `--entei-subtitle-mobile-size: min(max(…))` (a custom property derived from
   * `--entei-subtitle-font-size`) that only reaches the `<p>` — so
   * `{\fs40}A{\c…}B` used to render B at 40px on a 360px phone while the rest
   * of the line was capped. player.css now also forces that same property onto
   * `[data-entei-subtitle-segment]`, which is why a mid-line size change stays
   * capped instead of escaping through the inline style.
   */
  const segmentStyle = (
    segment: AssTextSegment,
    runFontSize: number | null,
  ): React.CSSProperties => ({
    // Only a MID-LINE size change needs an explicit font-size. The equivalent
    // segment CSS in player.css caps it with the very same custom property
    // (`--entei-subtitle-mobile-size`) the <p> uses.
    ...(segment.fontSize !== null && segment.fontSize !== runFontSize
      ? { fontSize: `${segment.fontSize}px` }
      : {}),
    ...(segment.color !== null ? { color: segment.color } : {}),
    ...(segment.bold !== null
      ? { fontWeight: segment.bold ? 700 : 400 }
      : {}),
    ...(segment.italic !== null
      ? { fontStyle: segment.italic ? 'italic' : 'normal' }
      : {}),
  });

  /**
   * Text lines of one group, rendered as sibling <p> (ASS layers several
   * Dialogue lines at the same `\an` as one block).
   *
   * A line with a single segment renders its text directly (legacy DOM, the
   * common case). A line whose style changes mid-way renders one <span> per
   * segment so each override applies only to the text AFTER it.
   */
  const renderLines = (group: OverlayCueGroup) =>
    group.map((item) => {
      const leadSegment = item.segments[0];
      const ass = item.ass;
      const textStyle = {
        '--entei-subtitle-font-size': `${ass?.fontSize ?? appearance.fontSize}px`,
        color: ass?.color ?? appearance.textColor,
        fontWeight:
          ass?.bold === null || ass?.bold === undefined
            ? undefined
            : ass.bold
              ? 700
              : 400,
        fontStyle:
          ass?.italic === null || ass?.italic === undefined
            ? undefined
            : ass.italic
              ? 'italic'
              : 'normal',
        textAlign: item.horizontal,
      } as React.CSSProperties;
      const singleSegment = item.segments.length <= 1;
      return (
        <p
          key={item.key}
          className="entei-subtitle-overlay-text"
          // The document language is the UI language (`id`), so `word-break:
          // auto-phrase` would segment Japanese as Indonesian and break
          // mid-word. Tagging the text with its own language enables the ICU
          // phrase dictionary. The caller's known track language wins; the
          // heuristic is the fallback (see resolveSubtitleLang).
          lang={resolveSubtitleLang(subtitleLang, item.text)}
          style={textStyle}
        >
          {singleSegment || !leadSegment
            ? item.text
            : item.segments.map((segment, segmentIndex) => (
                <span
                  key={`${item.key}-seg-${segmentIndex}`}
                  // No class: the segment must inherit every layout rule of
                  // .entei-subtitle-overlay-text (blur, wrapping, selection)
                  // and only override the properties its tags authored.
                  data-entei-subtitle-segment=""
                  style={segmentStyle(segment, ass?.fontSize ?? null)}
                >
                  {segment.text}
                </span>
              ))}
        </p>
      );
    });

  // Inline styles for configurable appearance (all oklch values). Position is
  // NOT written inline — `bottom` / `top` / `transform` are resolved by
  // player.css from `data-ass-align` so the chrome-retreat rules (which raise
  // specificity via `[data-chrome-visible]`) can win. Inline declarations would
  // outrank every stylesheet rule and permanently defeat the retreat.
  // Kept inline: the tunable offset custom property, horizontal left/right
  // (only when not centered), padding, and background color.
  const buildBlockStyle = (gHorizontal: AssHorizontal) =>
    ({
      '--entei-subtitle-bottom': `${appearance.verticalPosition}px`,
      ...(gHorizontal === 'left'
        ? { left: 'var(--entei-space-24)', right: 'auto' }
        : gHorizontal === 'right'
          ? { left: 'auto', right: 'var(--entei-space-24)' }
          : {}),
      padding: `${appearance.backgroundPadding}px ${appearance.backgroundPadding * 2}px`,
      backgroundColor: appearance.backgroundColor,
    }) as React.CSSProperties;

  // SINGLE group → render exactly the LEGACY DOM (the wrapper itself is the
  // positioned block and the style/test/Yomitan contract sits on it).
  if (groups.length === 1 && leadGroup) {
    return (
      <div
        className={[
          'entei-subtitle-overlay',
          blurred ? 'entei-subtitle-overlay--blurred' : '',
        ]
          .filter(Boolean)
          .join(' ')}
        data-entei-subtitle-overlay=""
        data-ass-align={`${vertical}-${horizontal}`}
        data-overlay-revealed={overlayRevealed}
        style={buildBlockStyle(lead.horizontal)}
        onPointerEnter={handleEnter}
        onPointerLeave={handleLeave}
        onTouchStart={onTouchTap}
      >
        {renderLines(leadGroup)}
      </div>
    );
  }

  // MULTIPLE groups (different `\an` at the same time) → a full-surface,
  // transparent container whose children are independently positioned blocks.
  return (
    <div
      className={[
        'entei-subtitle-overlay-stack',
        blurred ? 'entei-subtitle-overlay-stack--blurred' : '',
      ]
        .filter(Boolean)
        .join(' ')}
      data-entei-subtitle-overlay=""
      data-ass-align={`${vertical}-${horizontal}`}
      data-overlay-revealed={overlayRevealed}
      data-overlay-blurred={blurred ? '' : undefined}
      onPointerEnter={handleEnter}
      onPointerLeave={handleLeave}
      onTouchStart={onTouchTap}
    >
      {groups.map((group, gi) => {
        const first = group[0];
        if (!first) return null;
        return (
          <div
            key={`${first.vertical}-${first.horizontal}-${first.key}-${gi}`}
            className="entei-subtitle-overlay entei-subtitle-overlay--stacked"
            data-ass-align={`${first.vertical}-${first.horizontal}`}
            style={buildBlockStyle(first.horizontal)}
          >
            {renderLines(group)}
          </div>
        );
      })}
    </div>
  );
}
