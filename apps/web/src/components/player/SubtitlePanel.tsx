/**
 * SubtitlePanel — Scrollable subtitle cue list.
 * ---------------------------------------------------------------------------
 * Uses shadcn ScrollArea for the cue list scroll container.
 * Scroll-to-active-cue queries the Radix viewport element.
 * ul > li > button semantics; aria-current on active cue.
 * Reduced-motion: reads matchMedia directly in scroll effect.
 * Row mining: each cue row has an optional Pickaxe button for mining that cue.
 *
 * Virtual windowing: a real movie carries thousands of cues, so mounting
 * every row made the panel take seconds to mount and to remount on every
 * Captions ⇄ Context tab switch. Only the rows near the viewport are mounted
 * now; the rest are replaced by two spacers. See
 * `features/player/use-cue-virtual-list.ts` for the scrolling contract and
 * `features/player/cue-virtual-window.ts` for the pure window math.
 * --------------------------------------------------------------------------- */

'use client';

import { useEffect, useCallback, useMemo } from 'react';
import type { SubtitleCue } from '@/features/player/subtitle-reader';
import { resolveSubtitleLang } from '@/features/player/subtitle-reader';
import {
  interpretAssDisplay,
} from '@/features/player/subtitle-style';
import { formatTime } from '@/features/player/control-helpers';
import { useCueVirtualList } from '@/features/player/use-cue-virtual-list';
import { ScrollArea } from './ui/scroll-area';
import { SubtitlePicker } from './SubtitlePicker';
import { TypewriterLoading } from './TypewriterLoading';
import { Pickaxe } from 'lucide-react';

interface SubtitlePanelProps {
  cues: SubtitleCue[];
  activeCueId: number | null;
  /**
   * EVERY cue active at the current time (same-time ASS layering). When
   * present, every listed cue is highlighted; `activeCueId` remains the
   * single representative cue used for auto-scroll. Falls back to
   * `[activeCueId]` when omitted so single-cue callers keep working.
   */
  activeCueIds?: number[];
  onCueClick: (cue: SubtitleCue) => void;
  onSubtitleSelect?: (file: File) => void;
  subtitleAccept?: string;
  noSubtitlesLabel?: string;
  seekToLabel?: string;
  chooseSubtitleLabel?: string;
  /** While true (native torrent subtitle relay is loading) the empty state
   *  is replaced with a centered loading indicator. */
  isLoadingSubtitles?: boolean;
  /** Localized label for the loading state. */
  preparingSubtitlesLabel?: string;
  /** AM-4 Row Mining: callback to mine a specific cue. */
  onMineCue?: (cue: SubtitleCue) => void;
  /** Whether row mining is available (media loaded, not capturing). */
  canMineRow?: boolean;
  /** Whether mining capture is currently in flight. */
  isMining?: boolean;
  /** Localized label for the mine button. */
  mineRowLabel?: string;
  /** Localized label when mining is unavailable. */
  mineRowDisabledLabel?: string;
  /** Localized label when mining is in progress. */
  mineCapturingLabel?: string;
  /**
   * Language of the subtitle TRACK when the caller knows it (embedded track
   * `lang`, jimaku result); the text heuristic is the fallback.
   */
  subtitleLang?: string | null;
}

/**
 * Display projection of a cue for the panel list: the raw `SubtitleCue.text`
 * is never mutated; the display string has ASS override tags removed.
 */
interface PanelCue {
  cue: SubtitleCue;
  displayText: string;
}

/**
 * Build the panel rows: strip ASS override tags from the display text and
 * collapse only CONSECUTIVE duplicate lines (ASS multi-Dialogue / rolling
 * cues often repeat the same line back-to-back).  Non-consecutive repeats are
 * kept because they are genuine separate lines of dialogue.
 */
function buildPanelRows(cues: readonly SubtitleCue[]): PanelCue[] {
  const rows: PanelCue[] = [];
  for (const cue of cues) {
    const displayText = interpretAssDisplay(cue.text).text;
    // Cues that are empty once tags are stripped (e.g. only `\an8`) are not
    // shown as rows.
    if (displayText.length === 0) continue;
    const prev = rows[rows.length - 1];
    if (prev !== undefined && prev.displayText === displayText) continue;
    rows.push({ cue, displayText });
  }
  return rows;
}

export function SubtitlePanel({
  cues,
  activeCueId,
  activeCueIds,
  onCueClick,
  onSubtitleSelect,
  subtitleAccept,
  noSubtitlesLabel = 'No subtitles loaded. Add an SRT or VTT file.',
  seekToLabel = 'Seek to',
  chooseSubtitleLabel = 'Choose Subtitles',
  isLoadingSubtitles = false,
  // English default matches the existing inline-label pattern (e.g.
  // noSubtitlesLabel): the panel is a pure presentation component and
  // the caller (RightPanel) always passes the localized dictionary value.
  preparingSubtitlesLabel = 'Preparing subtitles…',
  onMineCue,
  canMineRow,
  isMining,
  mineRowLabel = 'Mine this cue',
  mineRowDisabledLabel = 'Mining unavailable',
  mineCapturingLabel = 'Mining…',
  subtitleLang,
}: SubtitlePanelProps) {
  const panelRows = useMemo(() => buildPanelRows(cues), [cues]);

  // The virtual list hook memoises its O(n) work (id map, measured heights,
  // offset table) against the identity of the `cues` array it receives. Passing
  // `panelRows.map(...)` inline allocated a fresh array on every render and
  // invalidated all three memos, so every scroll frame rebuilt them for the
  // whole subtitle. Keep the projected array stable and derive it from
  // `panelRows` (itself stable per `cues`).
  const virtualCues = useMemo(
    () => panelRows.map((row) => row.cue),
    [panelRows],
  );

  const {
    listRef,
    scrollRootRef,
    window: virtualWindow,
    spacers,
    scrollToCue,
  } = useCueVirtualList({
    cues: virtualCues,
    enabled: virtualCues.length > 0,
  });

  const handleCueClick = useCallback(
    (cue: SubtitleCue) => {
      onCueClick(cue);
    },
    [onCueClick],
  );

  // Programmatic scroll to active cue.
  // Desktop: the Radix viewport is the scroll container — the active cue is
  // allowed to drift inside a comfortable middle band and is smoothly
  // recentered once it leaves that band, so the dialogue stays in the middle
  // of the panel instead of slowly walking out of view.
  // Mobile: the page itself scrolls (sticky media area + tabs bar above the
  // visible subtitle area), so the window is scrolled to keep the active cue
  // centered in the visible subtitle area below those headers.
  // When the active cue is outside the mounted window the hook forces the
  // window to contain it and corrects the position against its real
  // geometry — the estimate never decides the final position.
  useEffect(() => {
    const scrollId =
      activeCueId ?? (activeCueIds && activeCueIds.length > 0 ? activeCueIds[0]! : null);
    if (scrollId === null) return;
    scrollToCue(scrollId);
  }, [activeCueId, activeCueIds, scrollToCue]);

  if (panelRows.length === 0 && isLoadingSubtitles) {
    // Native torrent subtitle relay is still being fetched. Replace the
    // otherwise empty state
    // with a centered loading indicator so the panel does not look broken
    // during the multi-second gap.
    return (
      <div className="entei-subtitle-panel">
        <div
          className="entei-subtitle-preparing"
          role="status"
          aria-label={preparingSubtitlesLabel}
        >
          <TypewriterLoading
            aria-hidden="true"
            className="entei-typewriter--panel"
          />
          <p className="entei-subtitle-preparing-text">
            {preparingSubtitlesLabel}
          </p>
        </div>
      </div>
    );
  }

  if (panelRows.length === 0) {
    return (
      <div className="entei-subtitle-panel">
        <div className="entei-subtitle-empty">
          {onSubtitleSelect && subtitleAccept && (
            <SubtitlePicker
              onSelect={onSubtitleSelect}
              accept={subtitleAccept}
              label={chooseSubtitleLabel}
            />
          )}
          <p className="entei-subtitle-empty-text">{noSubtitlesLabel}</p>
        </div>
      </div>
    );
  }

  const visibleCues = panelRows.slice(
    virtualWindow.startIndex,
    virtualWindow.endIndex,
  );

  return (
    <div className="entei-subtitle-panel">
      <ScrollArea ref={scrollRootRef} className="entei-subtitle-scroll-area">
        <ul
          className="entei-subtitle-list"
          ref={listRef}
          style={{
            paddingTop: `${spacers.top}px`,
            paddingBottom: `${spacers.bottom}px`,
          }}
        >
          {visibleCues.map((row, offset) => {
            const cue = row.cue;
            const displayText = row.displayText;
            const isActive =
              activeCueIds !== undefined
                ? activeCueIds.includes(cue.id)
                : cue.id === activeCueId;
            const timeStr = formatTime(cue.start);
            const mineDisabled = !canMineRow || isMining;
            const cueIndex = virtualWindow.startIndex + offset;
            return (
              <li
                key={cue.id}
                className="entei-subtitle-cue-item"
                data-cue-index={cueIndex}
                // Virtual list: only part of the set is mounted, so the
                // assistive-technology position has to be stated explicitly.
                aria-setsize={panelRows.length}
                aria-posinset={cueIndex + 1}
              >
                <div
                  className={`entei-subtitle-cue-row${isActive ? ' entei-subtitle-cue-row--active' : ''}`}
                >
                  <button
                    type="button"
                    className={`entei-subtitle-cue${isActive ? ' entei-subtitle-cue--active' : ''}`}
                    onClick={() => handleCueClick(cue)}
                    aria-current={isActive ? 'true' : undefined}
                    // The accessible name must be the INTERPRETED display
                    // text: `stripAssOverrideTags` leaves `\N` soft breaks and
                    // stray tag debris that `interpretAssDisplay` already
                    // resolved (and it is what the row visibly shows).
                    aria-label={`${seekToLabel} ${timeStr} \u2014 ${displayText}`}
                    // The accessible name embeds the cue text, and the
                    // document language (id) would make a screen reader
                    // pronounce it with Indonesian phonetics. The button
                    // therefore carries the same resolved language as the
                    // visible text span below.
                    lang={resolveSubtitleLang(subtitleLang, displayText)}
                    data-cue-id={cue.id}
                  >
                    <span className="entei-subtitle-cue-time">
                      {formatTime(cue.start)}
                    </span>
                    <span
                      className="entei-subtitle-cue-text"
                      lang={resolveSubtitleLang(subtitleLang, displayText)}
                    >
                      {displayText}
                    </span>
                  </button>
                  {onMineCue && (
                    <button
                      type="button"
                      className="entei-subtitle-cue-mine"
                      onClick={(e) => {
                        e.stopPropagation();
                        if (!mineDisabled) onMineCue(cue);
                      }}
                      disabled={mineDisabled}
                      aria-label={
                        isMining
                          ? mineCapturingLabel
                          : mineDisabled
                            ? mineRowDisabledLabel
                            : mineRowLabel
                      }
                      title={
                        isMining
                          ? mineCapturingLabel
                          : mineDisabled
                            ? mineRowDisabledLabel
                            : mineRowLabel
                      }
                    >
                      <Pickaxe size={16} aria-hidden="true" />
                    </button>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      </ScrollArea>
    </div>
  );
}
