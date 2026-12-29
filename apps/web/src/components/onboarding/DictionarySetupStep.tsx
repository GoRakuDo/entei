/**
 * DictionarySetupStep — Yomitan dictionary auto-install screen (onboarding).
 * ---------------------------------------------------------------------------
 * Shown right after the password step. Five visual states, matching the mock-up:
 *   confirm → Ya starts the install / Skip goes home
 *   running → heading + ProgressLabel (phase label, % value, thin bar)
 *   done    → success heading, 100% / Selesai, Lanjutkan at the bottom
 *   error   → failure heading (Lanjutkan still goes home — never a blocker)
 * While the link probe runs nothing is rendered for the first 300ms (the
 * prefetched probe usually settles well before that): an invalid link or an
 * offline node resolves to `available: false` and the step silently finishes
 * to Home. A probe that takes longer shows a subtle loading state instead of a
 * blank screen.
 * When the probe reports `hasDictionary: true` (the DB already holds a dictionary
 * or a previous download finished) the confirm screen is skipped entirely.
 */
import { useEffect, useRef, useState } from 'react';
import { Progress, ProgressLabel, ProgressValue } from '@/components/ui/progress';
import type { Dictionary } from '@i18n/types';
import type {
  DictionaryAutodownloadClient,
  DictionaryProbeResult,
  DictionarySetupProgress,
} from '@/features/onboarding/dictionary-autodownload';

type SetupState = 'probing' | 'confirm' | 'running' | 'done' | 'error';

interface DictionarySetupStepProps {
  copy: Dictionary['onboarding'];
  client: DictionaryAutodownloadClient;
  /**
   * Probe already started by OnboardingApp on the first screen. When present it
   * is awaited instead of calling `client.probe()` again.
   */
  prefetchedProbe?: Promise<DictionaryProbeResult> | null;
  /** Leave the step (navigate home). Called for Skip, Lanjutkan and silent skip. */
  onFinish: () => void;
}

const INITIAL_PROGRESS: DictionarySetupProgress = { phase: 'downloading', percent: 0 };
const PROBE_FAILURE: DictionaryProbeResult = { available: false, hasDictionary: false };
/** Only a probe slower than this shows the loading state (fast paths never flash). */
const PROBE_INDICATOR_DELAY_MS = 300;

export function DictionarySetupStep({
  copy,
  client,
  prefetchedProbe = null,
  onFinish,
}: DictionarySetupStepProps) {
  const [state, setState] = useState<SetupState>('probing');
  const [showProbeIndicator, setShowProbeIndicator] = useState(false);
  const [progress, setProgress] = useState<DictionarySetupProgress>(INITIAL_PROGRESS);
  const unsubscribeRef = useRef<(() => void) | null>(null);
  const mountedRef = useRef(true);
  /** Set once the step finished (Skip / Lanjutkan / silent skip): structural
   * guard so `onFinish` can never fire twice, StrictMode effect reruns included. */
  const finishedRef = useRef(false);

  const finishOnce = () => {
    if (finishedRef.current) return;
    finishedRef.current = true;
    onFinish();
  };

  useEffect(() => {
    mountedRef.current = true;
    let cancelled = false;
    const indicatorTimer = setTimeout(() => {
      if (!cancelled) setShowProbeIndicator(true);
    }, PROBE_INDICATOR_DELAY_MS);
    void (async () => {
      let result: DictionaryProbeResult;
      if (prefetchedProbe !== null) {
        result = await prefetchedProbe.catch(() => PROBE_FAILURE);
        // The prefetched probe settled before this step as a transient failure:
        // one last retry so a recovered link still offers the dictionary.
        if (!result.available && !result.hasDictionary) {
          result = await client.probe().catch(() => PROBE_FAILURE);
        }
      } else {
        result = await client.probe().catch(() => PROBE_FAILURE);
      }
      clearTimeout(indicatorTimer);
      if (cancelled) return;
      setShowProbeIndicator(false);
      if (result.hasDictionary) {
        // Already installed: never offer the setup (or the confirm screen).
        finishOnce();
        return;
      }
      if (result.available) setState('confirm');
      else finishOnce();
    })();
    return () => {
      cancelled = true;
      mountedRef.current = false;
      clearTimeout(indicatorTimer);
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

  if (state === 'probing' && !showProbeIndicator) return null;

  if (state === 'probing') {
    return (
      <section
        key="dictionary"
        className="entei-onboarding-section entei-onboarding-dictionary"
        data-testid="onboarding-step-dictionary"
        data-state="probing"
        role="status"
        aria-live="polite"
        aria-busy="true"
      >
        <div className="entei-onboarding-dictionary-body">
          <h1 className="entei-onboarding-dictionary-title">{copy.dictionarySetupTitle}</h1>
          <span className="entei-onboarding-spinner" aria-hidden="true" />
        </div>
      </section>
    );
  }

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
              onClick={finishOnce}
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
          onClick={finishOnce}
        >
          {copy.continueLabel}
        </button>
      )}
    </section>
  );
}
