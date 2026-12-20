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
 * Both live INSIDE the dropdown, so the panel controls the Select (`open`) to
 * close it before an action runs, and intercepts Tab / Shift+Tab / arrow keys
 * to make that group reachable by keyboard (Radix Select swallows Tab).
 * ---------------------------------------------------------------------------
 * The Tracker ON/OFF switch + MiningHistoryPanel moved to the Tracker
 * dashboard (/tracker/) per docs/NADESHIKO_INTEGRATION.md §3.2.
 * ---------------------------------------------------------------------------
 */
'use client';

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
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
import type { SubtitleCue } from '@/features/player/subtitle-reader';
import type { Dictionary } from '@i18n/types';

type RightPanelTab = 'captions' | 'context';

interface RightPanelProps {
  /** Whether the panel is visible at all (controlled by existing toggle). */
  visible: boolean;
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
  /* The dropdown is CONTROLLED on purpose: the action buttons live inside it,
     so pressing one has to close the menu before its handler opens the Jimaku
     modal (or starts a sync) — otherwise the dropdown keeps floating over the
     dialog and blocks its close button. */
  const [open, setOpen] = useState(false);
  /** The Jimaku.cc / JimakuSync pair — also the keyboard entry point (below). */
  const actionsRef = useRef<HTMLDivElement | null>(null);

  /* Hiding the panel unmounts the Select without closing it, so the state
   * would survive and the menu would pop open by itself the next time the
   * panel is shown. Clear it while hidden (`open && visible` below is only
   * the belt to this braces). */
  useEffect(() => {
    if (!visible) setOpen(false);
  }, [visible]);

  const handleTabChange = useCallback((tab: RightPanelTab) => {
    setActiveTab(tab);
  }, []);

  /* The dropdown lists the ACTIVE tab first. `item-aligned` placement (below)
   * pins the SELECTED item onto the trigger, so a second-place selection opened
   * the popup upwards over the title bar and its close button. With the active
   * entry at the top the popup always unfolds downwards and the trigger stays
   * uncovered. Switch tabs and the order follows on the next render. */
  const orderedTabs: readonly RightPanelTab[] =
    activeTab === 'captions'
      ? (['captions', 'context'] as const)
      : (['context', 'captions'] as const);

  if (!visible) return null;

  const hasActions = !hideSyncSubtitle || onOpenJimakuSearch !== undefined;

  /** Enabled buttons of the action group, in DOM order. */
  const actionButtons = (): HTMLButtonElement[] =>
    Array.from(
      actionsRef.current?.querySelectorAll<HTMLButtonElement>(
        'button:not(:disabled)',
      ) ?? [],
    );

  /** Hand focus back to the list: the checked item, else the first one. */
  const focusSelectedItem = (content: HTMLElement) => {
    const anchor =
      content.querySelector<HTMLElement>(
        '[data-slot="select-item"][data-state="checked"]',
      ) ?? content.querySelector<HTMLElement>('[data-slot="select-item"]');
    anchor?.focus();
  };

  /* Radix Select owns every key inside its content: the popup is a focus trap
   * and Tab is swallowed unconditionally, so the action buttons that share the
   * dropdown would be unreachable from the keyboard. The group STAYS inside
   * the dropdown (design), and Tab / Shift+Tab / ArrowLeft / ArrowRight are
   * intercepted here to walk into it and back out. Radix composes this handler
   * BEFORE its own, so `preventDefault()` stops it from re-handling the key. */
  const handleContentKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const buttons = actionButtons();
    if (buttons.length === 0) return;
    if (event.altKey || event.ctrlKey || event.metaKey) return;

    const current = buttons.indexOf(document.activeElement as HTMLButtonElement);

    if (event.key === 'Tab') {
      event.preventDefault();
      if (event.shiftKey) {
        if (current <= 0) focusSelectedItem(event.currentTarget);
        else buttons[current - 1]?.focus();
        return;
      }
      if (current === -1) buttons[0]?.focus();
      else if (current + 1 < buttons.length) buttons[current + 1]?.focus();
      else focusSelectedItem(event.currentTarget);
      return;
    }

    if (current === -1) return;
    if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
      event.preventDefault();
      const next = current + (event.key === 'ArrowRight' ? 1 : -1);
      buttons[Math.min(buttons.length - 1, Math.max(0, next))]?.focus();
    }
  };

  /** Close the dropdown, THEN run the action: never both on screen at once. */
  const runAction = (action: () => void) => {
    setOpen(false);
    action();
  };

  /** Subtitle actions live INSIDE the switcher dropdown (design: the dropdown
   *  holds the two panel choices and, under a divider, the Jimaku.cc /
   *  JimakuSync pair). Radix Select closes on item selection only, so these
   *  plain buttons have to keep their press away from the item machinery:
   *  the pointer/click events stop here instead of reaching the content. */
  const dropdownActions = hasActions && (
    <div
      ref={actionsRef}
      className="entei-right-panel-dropdown-actions"
      onPointerDown={(event) => event.stopPropagation()}
      onPointerUp={(event) => event.stopPropagation()}
      onClick={(event) => event.stopPropagation()}
    >
      <ButtonGroup
        className="entei-right-panel-action-group"
        /* A `role="group"` inside `role="listbox"` is not announced as an
           operable element on its own, so the group names itself: a screen
           reader reaches it as "Jimaku.cc / JimakuSync group" instead of
           falling straight from the list items to an unnamed container.
           Note: composed from existing locale strings — a dedicated key
           ("Subtitle actions") would need the three locale files. */
        aria-label={`${dict.jimakuSearchOpenButton} / ${dict.subtitleSyncButtonLabel}`}
      >
        {onOpenJimakuSearch && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="entei-right-panel-action-btn"
            onClick={() => {
              if (onOpenJimakuSearch) runAction(onOpenJimakuSearch);
            }}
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
            onClick={() => {
              if (onSyncSubtitle) runAction(onSyncSubtitle);
            }}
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
        open={open && visible}
        onOpenChange={setOpen}
        value={activeTab}
        onValueChange={(next) => handleTabChange(next as RightPanelTab)}
      >
        {/* Border-free trigger: the panel switcher sits on the panel surface
            itself, so the shadcn `border` + `dark:bg-input/30` are dropped by
            `.entei-right-panel-select-trigger` (player.css). */}
        <SelectTrigger
          className="entei-right-panel-select-trigger"
          aria-label={dict.rightPanelTabsLabel}
          /* Sync progress has to be visible with the dropdown CLOSED: the
             trigger itself carries `aria-busy` plus a spinner for the whole
             `isSyncingSubtitle` window (same `entei-spin` as the button). */
          aria-busy={isSyncingSubtitle || undefined}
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
            {isSyncingSubtitle && (
              <LoaderCircle
                size={14}
                className="entei-spin"
                aria-hidden="true"
              />
            )}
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
          onKeyDown={handleContentKeyDown}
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
          {dropdownActions}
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
