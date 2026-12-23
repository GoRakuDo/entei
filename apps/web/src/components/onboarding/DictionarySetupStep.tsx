/**
 * DictionarySetupStep — Yomitan dictionary auto-install screen (onboarding).
 * ---------------------------------------------------------------------------
 * Shown right after the password step. Five visual states, matching the mock-up:
 *   confirm → Ya starts the install / Skip goes home
 *   running → heading + ProgressLabel (phase label, % value, thin bar)
 *   done    → success heading, 100% / Selesai, Lanjutkan at the bottom
 *   error   → failure heading (Lanjutkan still goes home — never a blocker)
 * While the link probe runs nothing is rendered: an invalid link or an offline
 * node resolves to `available: false` and the step silently finishes to Home.
 * When the probe reports `hasDictionary: true` (the DB already holds a dictionary
 * or a previous download finished) the confirm screen is skipped entirely.
 */
import { useEffect, useRef, useState } from 'react';
import { Progress, ProgressLabel, ProgressValue } from '@/components/ui/progress';
import type { Dictionary } from '@i18n/types';
import type {
  DictionaryAutodownloadClient,
  DictionarySetupProgress,
} from '@/features/onboarding/dictionary-autodownload';

type SetupState = 'probing' | 'confirm' | 'running' | 'done' | 'error';

interface DictionarySetupStepProps {
  copy: Dictionary['onboarding'];
  client: DictionaryAutodownloadClient;
  /** Leave the step (navigate home). Called for Skip, Lanjutkan and silent skip. */
  onFinish: () => void;
}

const INITIAL_PROGRESS: DictionarySetupProgress = { phase: 'downloading', percent: 0 };

export function DictionarySetupStep({ copy, client, onFinish }: DictionarySetupStepProps) {
  const [state, setState] = useState<SetupState>('probing');
  const [progress, setProgress] = useState<DictionarySetupProgress>(INITIAL_PROGRESS);
  const unsubscribeRef = useRef<(() => void) | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    void (async () => {
      const result = await client
        .probe()
        .catch(() => ({ available: false, hasDictionary: false }));
      if (!mountedRef.current) return;
      if (result.hasDictionary) {
        // Already installed: never offer the setup (or the confirm screen).
        onFinish();
        return;
      }
      if (result.available) setState('confirm');
      else onFinish();
    })();
    return () => {
      mountedRef.current = false;
      unsubscribeRef.current?.();
      unsubscribeRef.current = null;
    };
    // Probe once on mount: a re-probe on every render would restart the flow.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleStart = () => {
    setProgress(INITIAL_PROGRESS);
    setState('running');
    unsubscribeRef.current?.();
    unsubscribeRef.current = client.subscribe((next) => {
      if (!mountedRef.current) return;
      setProgress(next);
      // Only the explicit `done` phase completes the step. The native side also
      // emits 100% when `downloading` finishes (before extract/import run), so
      // percent >= 100 must never flip the UI to Sukses early.
      if (next.phase === 'done') setState('done');
    });
    void client.start().catch(() => {
      if (mountedRef.current) setState('error');
    });
  };

  if (state === 'probing') return null;

  const phaseLabel =
    progress.phase === 'extracting'
      ? copy.dictionaryPhaseExtracting
      : progress.phase === 'importing'
        ? copy.dictionaryPhaseImporting
        : progress.phase === 'done'
          ? copy.dictionaryPhaseDone
          : copy.dictionaryPhaseDownloading;

  const title =
    state === 'confirm'
      ? copy.dictionaryConfirmTitle
      : state === 'done'
        ? copy.dictionarySetupDoneTitle
        : state === 'error'
          ? copy.dictionarySetupFailedTitle
          : copy.dictionarySetupTitle;

  return (
    <section
      key="dictionary"
      className="entei-onboarding-section entei-onboarding-dictionary"
      data-testid="onboarding-step-dictionary"
      data-state={state}
    >
      <div className="entei-onboarding-dictionary-body">
        <h1 className="entei-onboarding-dictionary-title">{title}</h1>

        {state === 'confirm' ? (
          <div className="entei-onboarding-dictionary-actions">
            <button
              type="button"
              className="entei-onboarding-outline-button"
              data-testid="onboarding-dictionary-yes"
              onClick={handleStart}
            >
              {copy.dictionaryConfirmYes}
            </button>
            <button
              type="button"
              className="entei-onboarding-outline-button"
              data-testid="onboarding-dictionary-skip"
              onClick={onFinish}
            >
              {copy.dictionaryConfirmSkip}
            </button>
          </div>
        ) : (
          <Progress
            value={state === 'done' ? 100 : progress.percent}
            label={phaseLabel}
            className="entei-onboarding-dictionary-progress"
            data-testid="onboarding-dictionary-progress"
          >
            <ProgressLabel>{phaseLabel}</ProgressLabel>
            <ProgressValue />
          </Progress>
        )}
      </div>

      {(state === 'done' || state === 'error') && (
        <button
          type="button"
          className="entei-onboarding-outline-button entei-onboarding-dictionary-continue"
          data-testid="onboarding-dictionary-continue"
          onClick={onFinish}
        >
          {copy.continueLabel}
        </button>
      )}
    </section>
  );
}
