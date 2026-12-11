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
 * - No hardcoded lang; subtitle language is unknown.
 * - Renders nothing when no active cue OR mode is 'hidden'.
 * - 'blurred': CSS filter blur applied; pointer/touch reveal managed by PlayerApp.
 * - All colors are canonical oklch(...) strings.
 * --------------------------------------------------------------------------- */
'use client';

import { useMemo } from 'react';
import type { SubtitleCue } from '@/features/player/subtitle-reader';
import type { CaptionDisplayMode } from '@/features/player/control-helpers';
import { shouldTriggerBlurHover } from '@/features/player/control-helpers';
import {
  assAlignmentHorizontal,
  assAlignmentVertical,
  interpretAssDisplay,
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
}

/**
 * Find the cue text for the active cue ID, with ASS override tags removed.
 * The raw `SubtitleCue.text` is never rewritten — this is display-only.
 */
function getCueText(
  cues: readonly SubtitleCue[],
  activeId: number | null,
): string {
  if (activeId === null) return '';
  const cue = cues.find((c) => c.id === activeId);
  if (!cue) return '';
  // ASS cues may still carry override tags when they arrive through a path
  // that does not pre-strip them (e.g. the torrent subtitle relay).
  return interpretAssDisplay(cue.text).text;
}

/**
 * Interpret ASS override tags of the active cue for positioning and inline
 * styling. Returns null-style fields when the cue carries no ASS tags.
 */
function getCueStyle(cues: readonly SubtitleCue[], activeId: number | null) {
  if (activeId === null) return null;
  const cue = cues.find((c) => c.id === activeId);
  if (!cue) return null;
  return interpretAssDisplay(cue.text);
}

export function SubtitleOverlay({
  cues,
  activeCueId,
  displayMode,
  isRevealed,
  onPointerEnter,
  onPointerLeave,
  onTouchTap,
  appearance,
}: SubtitleOverlayProps) {
  const text = useMemo(
    () => getCueText(cues, activeCueId),
    [cues, activeCueId],
  );

  const ass = useMemo(
    () => getCueStyle(cues, activeCueId),
    [cues, activeCueId],
  );

  // hidden mode: render nothing. Also hides cues that become empty once ASS
  // override tags are stripped (e.g. a cue that is only `\an8`).
  if (!text || displayMode === 'hidden') return null;

  // ASS alignment (\an1-9): vertical bucket chooses which edge anchors the
  // overlay, horizontal bucket sets both the block position and the text
  // alignment. The user's appearance.verticalPosition slider
  // (--entei-subtitle-bottom) is the BOTTOM anchor and only applies when the
  // cue is bottom-aligned (\an1/2/3 or no \an); for top/middle cues it is
  // left untouched.
  const vertical = assAlignmentVertical(ass?.alignment ?? null);
  const horizontal = assAlignmentHorizontal(ass?.alignment ?? null);
  // Inline styles must win over the :has(.entei-controls-layer--hidden) CSS
  // drop rule, so bottom-anchored cues restate `bottom` explicitly.
  const blockPosition: React.CSSProperties =
    vertical === 'top'
      ? { top: 'var(--entei-space-24)', bottom: 'auto' }
      : vertical === 'middle'
        ? {
            top: '50%',
            bottom: 'auto',
            transform: 'translate(-50%, -50%)',
          }
        : { bottom: `${appearance.verticalPosition}px` };

  // Build class list
  const className = [
    'entei-subtitle-overlay',
    displayMode === 'blurred' && !isRevealed
      ? 'entei-subtitle-overlay--blurred'
      : '',
  ]
    .filter(Boolean)
    .join(' ');

  // Inline styles for configurable appearance (all oklch values).
  // Position/size are exposed as CSS custom properties (not inline `bottom`/
  // `fontSize`) so player.css can override them per breakpoints and animate
  // the subtitle downward when the controls layer auto-hides.
  const overlayStyle = {
    '--entei-subtitle-bottom': `${appearance.verticalPosition}px`,
    ...(horizontal === 'left'
      ? { left: 'var(--entei-space-24)', right: 'auto' }
      : horizontal === 'right'
        ? { left: 'auto', right: 'var(--entei-space-24)' }
        : {}),
    ...blockPosition,
    padding: `${appearance.backgroundPadding}px ${appearance.backgroundPadding * 2}px`,
    backgroundColor: appearance.backgroundColor,
  } as React.CSSProperties;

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
    textAlign: horizontal,
  } as React.CSSProperties;

  return (
    <div
      className={className}
      data-entei-subtitle-overlay=""
      // ASS alignment places the whole overlay block; expose it here.
      data-ass-align={`${vertical}-${horizontal}`}
      data-overlay-revealed={
        displayMode === 'blurred' && isRevealed ? '' : undefined
      }
      style={overlayStyle}
      onPointerEnter={(e) => {
        // Only mouse hover triggers the cancel-restore callback.
        // Touch/pen must not schedule or cancel the 1-second restore timer.
        if (shouldTriggerBlurHover(e.pointerType)) onPointerEnter?.(e);
      }}
      onPointerLeave={(e) => {
        // Only mouse hover-leave triggers the 1-second restore timer.
        // Touch/pen must not schedule the restore timer.
        if (shouldTriggerBlurHover(e.pointerType)) onPointerLeave?.(e);
      }}
      onTouchStart={onTouchTap}
    >
      <p className="entei-subtitle-overlay-text" style={textStyle}>
        {text}
      </p>
    </div>
  );
}
