/**
 * RightPanel — Panel switcher (Subtitle / Konteks) + subtitle actions.
 * ---------------------------------------------------------------------------
 * Desktop layout: placed inside a ResizablePanel (handled by PlayerApp).
 * Mobile layout: placed vertically below the player.
 * Panel state is NOT persisted; defaults to captions on each mount.
 * ---------------------------------------------------------------------------
 * The panel switcher is a border-free shadcn `Select` (the old
 * `.entei-right-panel-tab` button pair is gone): opening it lists the same two
 * choices and the shadcn `SelectItem` check marks the current one. The two
 * subtitle actions below it form ONE `ButtonGroup` — `Jimaku.cc` (opens the
 * Jimaku search modal, unchanged) and `JimakuSync` (runs the existing sync).
 * ---------------------------------------------------------------------------
 * The Tracker ON/OFF switch + MiningHistoryPanel moved to the Tracker
 * dashboard (/tracker/) per docs/NADESHIKO_INTEGRATION.md §3.2.
 * ---------------------------------------------------------------------------
 */
'use client';

import { useState, useCallback, useMemo } from 'react';
import {
  BrainCircuit,
  Captions,
  LoaderCircle,
  Search,
} from 'lucide-react';
import { TimerReset } from '@keyline-icons/react';
import { Button } from '@/components/player/ui/button';
import { ButtonGroup } from '@/components/player/ui/button-group';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/player/ui/select';
import { SubtitlePanel } from '@/components/player/SubtitlePanel';
import { NadeshikoPanel } from '@/components/player/NadeshikoPanel';
import { PlaybackRatePanel } from '@/components/player/PlaybackRatePanel';
import type { SubtitleCue } from '@/features/player/subtitle-reader';
import type { PlayMode } from '@/features/player/control-helpers';
import type { Dictionary } from '@i18n/types';

type RightPanelTab = 'captions' | 'context';

/** 'speed' (Android portrait) replaces the whole panel body with the speed UI. */
export type RightPanelView = 'standard' | 'speed';

interface RightPanelProps {
  /** Whether the panel is visible at all (controlled by existing toggle). */
  visible: boolean;
  /**
   * Android portrait: 'speed' swaps the panel body for the playback-speed UI
   * instead of the tab switcher + subtitle/context tabs. The active tab state
   * is untouched, so closing the speed view restores the previous tab.
   */
  view?: RightPanelView;
  /** Speed view props (same values the PlayerControls rate UI uses). */
  playbackRate?: number;
  onPlaybackRateChange?: (rate: number) => void;
  playMode?: PlayMode;
  onPlayModeChange?: (mode: PlayMode) => void;
  onCloseSpeedPanel?: () => void;
  dict: Dictionary['playerUI'];
  /** Subtitle panel props */
  cues: SubtitleCue[];
  /** Torrent subtitle relay is still being read into the caption panel. */
  isLoadingSubtitles?: boolean;
  activeCueId: number | null;
  /** Every cue active at the current time (same-time layering). */
  activeCueIds?: number[];
  onCueClick: (cue: SubtitleCue) => void;
  onSubtitleSelect: (file: File) => void;
  subtitleAccept: string;
  /** Subtitle sync (stage 4a): click handler + availability. */
  onSyncSubtitle?: () => void;
  canSyncSubtitle?: boolean;
  isSyncingSubtitle?: boolean;
  /** Hide the sync button entirely (YouTube source — design §2-11). */
  hideSyncSubtitle?: boolean;
  /** P4 jimaku: opens the search modal (title pre-filled from media name). */
  onOpenJimakuSearch?: () => void;
  /** AM-4 Row Mining: callback to mine a specific cue. */
  onMineCue?: (cue: SubtitleCue) => void;
  /** AM-4 Row Mining: whether row mining is available (media loaded, not capturing). */
  canMineRow?: boolean;
  /** AM-4 Row Mining: whether mining capture is currently in flight. */
  isMining?: boolean;
  /** Language of the loaded subtitle track, when known (embedded / jimaku). */
  subtitleLang?: string | null;
}

export function RightPanel({
  visible,
  view = 'standard',
  playbackRate = 1,
  onPlaybackRateChange = () => {},
  playMode = 'normal',
  onPlayModeChange = () => {},
  onCloseSpeedPanel,
  dict,
  cues,
  isLoadingSubtitles = false,
  activeCueId,
  activeCueIds,
  onCueClick,
  onSubtitleSelect,
  subtitleAccept,
  onSyncSubtitle,
  canSyncSubtitle = false,
  isSyncingSubtitle = false,
  hideSyncSubtitle = false,
  onOpenJimakuSearch,
  onMineCue,
  canMineRow,
  isMining,
  subtitleLang,
}: RightPanelProps) {
  const [activeTab, setActiveTab] = useState<RightPanelTab>('captions');

  const handleTabChange = useCallback((tab: RightPanelTab) => {
    setActiveTab(tab);
  }, []);

  /* The dropdown lists the ACTIVE tab first. `item-aligned` placement (below)
   * pins the SELECTED item onto the trigger, so a second-place selection opened
   * the popup upwards over the title bar and its close button. With the active
   * entry at the top the popup always unfolds downwards and the trigger stays
   * uncovered. Switch tabs and the order follows on the next render. */
  const orderedTabs = useMemo<readonly RightPanelTab[]>(
    () =>
      activeTab === 'captions'
        ? (['captions', 'context'] as const)
        : (['context', 'captions'] as const),
    [activeTab],
  );

  if (!visible) return null;

  if (view === 'speed') {
    return (
      <div className="entei-right-panel-inner">
        <div
          id="right-panel-speed"
          role="region"
          aria-label={dict.rateLabel}
          className="entei-right-panel-content"
        >
          <PlaybackRatePanel
            variant="sheet"
            dict={dict}
            playbackRate={playbackRate}
            onPlaybackRateChange={onPlaybackRateChange}
            playMode={playMode}
            onPlayModeChange={onPlayModeChange}
            onClose={onCloseSpeedPanel}
          />
        </div>
      </div>
    );
  }

  const hasActions = !hideSyncSubtitle || onOpenJimakuSearch !== undefined;

  /** Subtitle actions live INSIDE the switcher dropdown (design: the dropdown
   *  holds the two panel choices and, under a divider, the Jimaku.cc /
   *  JimakuSync pair). Radix Select closes on item selection only, so these
   *  plain buttons have to keep their press away from the item machinery:
   *  the pointer/click events stop here instead of reaching the content. */
  const dropdownActions = hasActions && (
    <div
      className="entei-right-panel-dropdown-actions"
      onPointerDown={(event) => event.stopPropagation()}
      onPointerUp={(event) => event.stopPropagation()}
      onClick={(event) => event.stopPropagation()}
    >
      <ButtonGroup className="entei-right-panel-action-group">
        {onOpenJimakuSearch && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="entei-right-panel-action-btn"
            onClick={onOpenJimakuSearch}
            aria-label={dict.jimakuSearchOpenButton}
            title={dict.jimakuSearchOpenButton}
          >
            <Search size={16} aria-hidden="true" />
            <span className="entei-right-panel-action-label">
              {dict.jimakuSearchOpenButton}
            </span>
          </Button>
        )}
        {!hideSyncSubtitle && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="entei-right-panel-action-btn"
            onClick={onSyncSubtitle}
            aria-label={dict.subtitleSyncButtonLabel}
            title={dict.subtitleSyncButton}
            disabled={!canSyncSubtitle || isSyncingSubtitle}
          >
            {/* The spinner is driven by `isSyncingSubtitle` alone: it stays up
                for the whole `runSync` window (try/finally in PlayerApp),
                which is exactly how long a torrent whose remaining pieces
                still have to arrive keeps waiting. */}
            {isSyncingSubtitle ? (
              <LoaderCircle
                size={16}
                className="entei-spin"
                aria-hidden="true"
              />
            ) : (
              <>
                <TimerReset size={16} aria-hidden="true" />
                <span className="entei-right-panel-action-label">
                  {dict.subtitleSyncButton}
                </span>
              </>
            )}
          </Button>
        )}
      </ButtonGroup>
    </div>
  );

  const tabSelect = (
    <div className="entei-right-panel-tabs-bar">
      <Select
        value={activeTab}
        onValueChange={(next) => handleTabChange(next as RightPanelTab)}
      >
        {/* Border-free trigger: the panel switcher sits on the panel surface
            itself, so the shadcn `border` + `dark:bg-input/30` are dropped by
            `.entei-right-panel-select-trigger` (player.css). */}
        <SelectTrigger
          className="entei-right-panel-select-trigger"
          aria-label={dict.rightPanelTabsLabel}
        >
          <SelectValue>
            {activeTab === 'captions' ? (
              <Captions size={16} aria-hidden="true" />
            ) : (
              <BrainCircuit size={16} aria-hidden="true" />
            )}
            <span>
              {activeTab === 'captions'
                ? dict.rightPanelTabCaptions
                : dict.contextTabLabel}
            </span>
          </SelectValue>
        </SelectTrigger>
        <SelectContent
          className="entei-right-panel-select-content"
          /* `item-aligned` is Radix's default popup placement (and what
             shadcn's base Select calls `alignItemWithTrigger`): the selected
             item lands EXACTLY on top of the trigger, the rest continues
             below it. `popper` (this component's default) would hang the list
             under the trigger instead. */
          position="item-aligned"
        >
          <SelectGroup>
            {orderedTabs.map((tab) => (
              <SelectItem key={tab} value={tab}>
                {tab === 'captions' ? (
                  <Captions size={16} aria-hidden="true" />
                ) : (
                  <BrainCircuit size={16} aria-hidden="true" />
                )}
                <span>
                  {tab === 'captions'
                    ? dict.rightPanelTabCaptions
                    : dict.contextTabLabel}
                </span>
              </SelectItem>
            ))}
          </SelectGroup>
          {dropdownActions && (
            <>
              {dropdownActions}
            </>
          )}
        </SelectContent>
      </Select>
    </div>
  );

  return (
    <div className="entei-right-panel-inner">
      {tabSelect}
      {activeTab === 'captions' && (
        <div
          id="right-panel-captions"
          role="region"
          aria-label={dict.rightPanelTabCaptions}
          className="entei-right-panel-content"
        >
          <SubtitlePanel
            cues={cues}
            activeCueId={activeCueId}
            activeCueIds={activeCueIds}
            onCueClick={onCueClick}
            onSubtitleSelect={onSubtitleSelect}
            subtitleAccept={subtitleAccept}
            noSubtitlesLabel={dict.noSubtitlesLoaded}
            isLoadingSubtitles={isLoadingSubtitles}
            preparingSubtitlesLabel={dict.preparingSubtitles}
            seekToLabel={dict.seekTo}
            chooseSubtitleLabel={dict.chooseSubtitle}
            onMineCue={onMineCue}
            canMineRow={canMineRow}
            isMining={isMining}
            mineRowLabel={dict.mineRowLabel}
            mineRowDisabledLabel={dict.mineRowDisabled}
            mineCapturingLabel={dict.mineButtonCapturing}
            subtitleLang={subtitleLang}
          />
        </div>
      )}
      {activeTab === 'context' && (
        <div
          id="right-panel-context"
          role="region"
          aria-label={dict.contextTabLabel}
          className="entei-right-panel-content"
        >
          <NadeshikoPanel dict={dict} />
        </div>
      )}
    </div>
  );
}
