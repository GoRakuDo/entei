/**
 * OnboardingApp — first-run onboarding (`/onboarding/`).
 * ---------------------------------------------------------------------------
 * UI + step flow. The Discord pill is the ONLY native call: inside Tauri it
 * runs the real OAuth2 (Authorization Code + PKCE) flow through the
 * `discord_oauth_start` app command and pre-fills the account step with the
 * signed-in identity. Everything else (key derivation, encrypted password
 * The flow is:
 *   - welcome (ENTEI wordmark + Discord pill; the same on desktop and Android)
 *     → account | welcome-back
 *   - after the native Discord sign-in the step is auto-detected: an identity
 *     already on disk opens "Welcome back" (password only), none opens the
 *     new-account form
 *   - `?mode=restore` opens the "Welcome back" variant with a single password
 *   - in a plain browser (no Tauri runtime) the pill stays the mock: it just
 *     advances the step, so the shipped web build and its tests are unchanged
 *   - the Discord avatar is saved by the native side (`<app_data_dir>/avatars/`)
 *     and mounted through the asset protocol; the remote CDN URL is never
 *     handed to the `<img>`. On account creation the same file is read back
 *     into a data URL and stored on the local profile (`setLocalProfileAvatar`)
 *     so `/profile/` and the Home composer show it instead of the default
 *   - validation is field-label based (no inline error paragraphs):
 *       · nickname empty or a legacy `Kitsune-XXXX` placeholder (new account)
 *                                       → red label `nicknameRequired`
 *       · password shorter than 8 chars → red label `passwordTooShort`
 *       · password empty (restore)      → red label `passwordEmpty`
 *       · username held by another identity → red label `usernameTaken`
 *       · the taken check is a REAL claim read (`fetchHandleOwnership`), not a
 *         mock constant; a node that cannot be reached is fail-soft (allowed
 *         through) and the contract itself refuses the claim on submit
 *   - the fresh-device backup probe is THREE-WAY (`probeIdentityBackup`):
 *       found → Welcome back (cloud restore), missing → new account,
 *       failed (offline / timeout) → a retry step (`backup-failed`) offering
 *       "try again" and "continue without a backup". A transient failure is
 *       never read as "no backup" (that would mint a second identity).
 *   - an identity already created by a failed attempt (handle `taken` race) is
 *     reused on the next submit instead of calling create again.
 *   - after unlock/restore the account profile mirror is awaited with a bounded
 *     timeout; when it lands nowhere and this device has no real local profile
 *     either, the reader stays on the step (submit retryable) instead of
 *     landing on Home with empty/wrong account values. The after-create
 *     profile publish is bounded the same way so a silent node cannot hang.
 *   - a valid submit navigates straight to `/` (there is no completion screen)
 *
 * Follows the app language via `document.documentElement.lang` and the
 * `entei:locale-change` CustomEvent (same contract as TrackerDashboard).
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { CircleAlert, Eye, EyeOff } from 'lucide-react';
import { toast } from 'sonner';
import { convertFileSrc } from '@tauri-apps/api/core';
import { HexAvatar } from '@/components/ui/hex-avatar';
import { isTauri } from '@/features/player/tauri-bridge';
import { tracedInvoke, trace } from '@/features/trace/trace-logger';
import { dispatchAppReady } from '@/features/boot/boot-cover';
import {
  createFreenetIdentity,
  fetchFreenetIdentityStatus,
  hostFreenetIdentityContracts,
  identityRuntimeAvailable,
  unlockFreenetIdentity,
  type FreenetIdentityStatus,
} from '@/features/timeline/freenet-identity';
import { readDiscordUserId, saveDiscordUserId } from '@/features/onboarding/discord-user-id';
import {
  publishStoredIdentityBackup,
  restoreIdentityFromBackup,
} from '@/features/timeline/freenet-identity-backup-runtime';
import {
  IDENTITY_HANDLE_STORAGE_KEY,
  pinIdentityHandle,
  updateIdentityHandle,
} from '@/features/timeline/freenet-identity-handle';
import { probeIdentityBackup } from '@/features/onboarding/identity-backup-probe';
import {
  claimFreenetHandle,
  fetchHandleOwnership,
} from '@/features/timeline/freenet-handle-runtime';
import {
  PROFILE_STORAGE_KEY,
  createInitialProfile,
  deriveProfileUsername,
  hasUnpublishedLocalProfileChanges,
  isPlaceholderProfileName,
  localAvatarEditedAt,
  normalizeProfileUsername,
  readLocalProfile,
  restoreLocalProfile,
  setLocalProfileAvatar,
  setLocalProfileNameAndUsername,
  type LocalProfile,
} from '@/features/player/profile/profile-store';
import {
  hydrateLocalProfileFromFreenet,
  publishLocalProfileToFreenet,
} from '@/features/timeline/freenet-profile-runtime';
import {
  syncOwnPersonBundle,
} from '@/features/timeline/person-bundle-runtime';
import { shareLocalAvatar } from '@/features/timeline/freenet-avatar';
import {
  FREENET_HANDLE_MAX_BYTES,
  canonicalizeHandle,
} from '@/features/timeline/freenet-handle';
import { readAvatarFileDataUrl } from '@/features/player/profile/avatar-file';
import { getDictionary } from '@i18n/index';
import type { Dictionary, Locale } from '@i18n/types';
import { LOCALE_CHANGE_EVENT, type LocaleChangeDetail } from '@i18n/locale-events';
import { DictionarySetupStep } from '@/components/onboarding/DictionarySetupStep';
import {
  dictionaryAutodownloadClient,
  type DictionaryAutodownloadClient,
} from '@/features/onboarding/dictionary-autodownload';
import '@styles/onboarding.css';

type Step = 'welcome' | 'account' | 'restore' | 'dictionary' | 'backup-failed';

const MIN_PASSWORD_LENGTH = 8;
/**
 * Upper bound for the post-unlock/restore profile mirror and the after-create
 * profile publish.
 *
 * The stdlib's `FreenetWsApi` has a 30 s per-request timeout and the WS connect
 * bound is 5 s (`FREENET_TIMELINE_CONNECT_TIMEOUT_MS`). This bound sits safely
 * above connect + one short GET/PUT, so a healthy node finishes well inside it
 * while a silent node cannot hang onboarding forever; past the bound the flow
 * moves on (fail-soft, same as the existing offline contract). A hydration that
 * resolves AFTER the bound keeps running detached: it only ever mirrors the
 * ACCOUNT values (never local edits), so a late completion is harmless — the
 * reader has already been asked to retry or has moved on.
 */
const PROFILE_SYNC_TIMEOUT_MS = 10_000;

/**
 * Snapshot of the two local writes a create attempt makes before the handle
 * claim settles (profile row + pinned handle). Restored verbatim when the
 * claim loses the race (`taken`), so another identity's handle never stays
 * pinned locally and the reader's previous profile is not clobbered.
 */
interface LocalProfileWriteSnapshot {
  /** Whether a profile was already persisted BEFORE the attempt. */
  stored: boolean;
  profile: LocalProfile;
  /** Unpublished-edits marker before the attempt. */
  dirty: boolean;
  /** Last local avatar edit timestamp before the attempt. */
  avatarEditedAt: number;
  handleStorage: string | null;
}

/**
 * Capture the rollback target WITHOUT writing: an already stored profile is
 * read as-is (valid JSON is not rewritten), and with nothing stored yet the
 * target is the empty initial profile (never materialized by reading it).
 */
function snapshotLocalProfileWrite(): LocalProfileWriteSnapshot {
  let stored = false;
  try {
    stored = localStorage.getItem(PROFILE_STORAGE_KEY) !== null;
  } catch {
    stored = false;
  }
  return {
    stored,
    profile: stored ? readLocalProfile() : createInitialProfile(),
    dirty: hasUnpublishedLocalProfileChanges(),
    avatarEditedAt: localAvatarEditedAt(),
    handleStorage: readIdentityHandleStorage(),
  };
}

function readIdentityHandleStorage(): string | null {
  try {
    return localStorage.getItem(IDENTITY_HANDLE_STORAGE_KEY);
  } catch {
    return null;
  }
}

function restoreIdentityHandleStorage(value: string | null): void {
  try {
    if (value === null) localStorage.removeItem(IDENTITY_HANDLE_STORAGE_KEY);
    else localStorage.setItem(IDENTITY_HANDLE_STORAGE_KEY, value);
  } catch {
    // Storage unavailable: nothing was persisted, so there is nothing to roll back.
  }
}

/** Resolve `fallback` when `promise` does not settle within `ms`. */
function withTimeout<T>(promise: Promise<T>, fallback: T, ms: number): Promise<T> {
  return new Promise<T>((resolve) => {
    let settled = false;
    const finish = (value: T) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => finish(fallback), ms);
    promise.then(
      (value) => finish(value),
      () => finish(fallback),
    );
  });
}
/**
 * Delay before the welcome pill is swapped for the processing indicator while
 * the fresh-device backup probe runs. A probe that settles faster than this
 * never shows the indicator at all (no flash); a slower one (e.g. 3G) shows it
 * until the probe settles, with no screen-side deadline.
 */
const BACKUP_PROBE_INDICATOR_DELAY_MS = 1000;
const BRAND_NAME = 'ENTEI';
// Mock Discord identity (browser build only — inside Tauri the real OAuth2
// identity replaces it; see `discord_oauth_start`).
const MOCK_DISPLAY_NAME = 'Yosia Kefas';
const MOCK_HANDLE = '@yosia_id';
/** Default onboarding portrait, kept when no Discord avatar was fetched. */
const PLACEHOLDER_AVATAR = '/avatars/1.webp';

/** Identity returned by the native `discord_oauth_start` command (camelCase). */
interface DiscordIdentity {
  id: string;
  username: string;
  globalName: string | null;
  /** Local path of the avatar saved by the native side (empty when it failed). */
  avatarPath: string;
}

/**
 * Narrow the IPC reply to a usable identity. `null` means "not what we asked
 * for" (missing reply, missing fields), which the caller turns into an error —
 * a half-filled account step would be worse than a clear failure.
 */
function parseDiscordIdentity(raw: unknown): DiscordIdentity | null {
  if (raw === null || typeof raw !== 'object') return null;
  const candidate = raw as Record<string, unknown>;
  const { id, username, globalName, avatarPath } = candidate;
  if (typeof id !== 'string' || typeof username !== 'string' || !username) return null;
  return {
    id,
    username,
    globalName: typeof globalName === 'string' && globalName ? globalName : null,
    avatarPath: typeof avatarPath === 'string' ? avatarPath : '',
  };
}

/**
 * The `<img>` source for the locally saved avatar, or `null` when there is none.
 *
 * `convertFileSrc` is the app's existing way to mount a native file (PlayerApp
 * loads local media the same way): the asset protocol serves the path, so the
 * avatar is read from disk and never from Discord's CDN.
 */
function localAvatarSrc(avatarPath: string): string | null {
  return avatarPath === '' ? null : convertFileSrc(avatarPath);
}

/** Profile identity committed by the account step (already persisted). */
type SavedProfileIdentity = { name: string; username: string };

/** Which field carries the red label, plus which copy it shows. */
type FieldError = 'nickname' | 'password' | 'username' | null;

export interface OnboardingAppProps {
  /** Navigation hook (defaults to a real same-tab navigation). Tests inject a spy. */
  onNavigate?: (path: string) => void;
  /** Yomitan dictionary autodownload client (defaults to the native placeholder). */
  dictionaryClient?: DictionaryAutodownloadClient;
}

function getInitialLocale(): Locale {
  const lang = typeof document !== 'undefined' ? document.documentElement.lang : '';
  if (lang === 'ja' || lang === 'en') return lang;
  return 'id';
}

function getInitialMode(): 'new' | 'restore' {
  if (typeof window === 'undefined') return 'new';
  const params = new URLSearchParams(window.location.search);
  return params.get('mode') === 'restore' ? 'restore' : 'new';
}

function defaultNavigate(path: string): void {
  window.location.href = path;
}

function DiscordIcon() {
  return (
    <svg
      className="entei-onboarding-discord-icon"
      viewBox="0 0 24 24"
      width={20}
      height={20}
      aria-hidden="true"
      focusable="false"
    >
      <path
        fill="currentColor"
        d="M20.317 4.369A19.79 19.79 0 0 0 15.885 3c-.2.36-.43.84-.6 1.23a14.7 14.7 0 0 0-4.57 0A12.6 12.6 0 0 0 10.1 3a19.74 19.74 0 0 0-4.43 1.37C2.6 8.6 1.9 12.72 2.25 16.78a19.9 19.9 0 0 0 5.99 3.02c.48-.65.9-1.34 1.26-2.07a12.9 12.9 0 0 1-1.99-.95c.17-.12.33-.25.49-.38a14.2 14.2 0 0 0 12 0c.16.13.32.26.49.38-.63.38-1.3.7-2 .95.36.73.78 1.42 1.26 2.07a19.86 19.86 0 0 0 5.99-3.02c.42-4.7-.7-8.78-2.92-12.41ZM8.84 14.33c-1.18 0-2.15-1.08-2.15-2.4 0-1.33.95-2.41 2.15-2.41 1.2 0 2.17 1.09 2.15 2.4 0 1.33-.95 2.41-2.15 2.41Zm6.32 0c-1.18 0-2.15-1.08-2.15-2.4 0-1.33.95-2.41 2.15-2.41 1.2 0 2.17 1.09 2.15 2.4 0 1.33-.94 2.41-2.15 2.41Z"
      />
    </svg>
  );
}

export function OnboardingApp({
  onNavigate = defaultNavigate,
  dictionaryClient = dictionaryAutodownloadClient,
}: OnboardingAppProps) {
  const [locale, setLocale] = useState<Locale>(getInitialLocale);
  const [step, setStep] = useState<Step>('welcome');
  const [mode, setMode] = useState<'new' | 'restore'>(getInitialMode);
  /**
   * True when the "Welcome back" step was opened because a Discord-keyed
   * identity backup exists on Freenet (fresh device): the password then unlocks
   * the BACKUP and saves it locally instead of unlocking a local file.
   */
  const [cloudRestore, setCloudRestore] = useState(false);
  /** True while a retry of the failed backup probe is in flight. */
  const [backupRetrying, setBackupRetrying] = useState(false);
  /** Discord profile kept for the retry / continue-without-backup actions. */
  const pendingProfileRef = useRef<DiscordIdentity | null>(null);
  /**
   * Identity id (backup `owner`) this session restored from the Discord-keyed
   * backup. Only a matching on-disk identity may skip the backup import on a
   * retry (the password is still verified by unlocking it).
   */
  const cloudRestoreOwnerRef = useRef<string | null>(null);
  const [nickname, setNickname] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  /** Mock-only password visibility toggle (mirrors the API-key field pattern). */
  const [passwordRevealed, setPasswordRevealed] = useState(false);
  const [fieldError, setFieldError] = useState<FieldError>(null);
  const [errorKind, setErrorKind] = useState<'short' | 'empty' | 'taken' | 'wrong' | null>(null);
  /** Discord avatar URL fetched by the native sign-in (placeholder until then). */
  const [avatarSrc, setAvatarSrc] = useState<string | null>(null);
  /**
   * Local path of the avatar the native sign-in saved (`''` when there is
   * none — browser and the `?mode=restore` deep link). Read back into the
   * local profile on account creation.
   */
  const [discordAvatarPath, setDiscordAvatarPath] = useState('');
  /** True while the native OAuth flow is open — the pill is disabled, not hidden. */
  const [discordPending, setDiscordPending] = useState(false);
  /**
   * True while the Discord-keyed identity backup probe runs on a fresh device:
   * the welcome Discord pill is swapped in place for the spinner + processing
   * copy so the new-account form never flashes in before a backup is found.
   */
  const [accountProcessing, setAccountProcessing] = useState(false);
  /**
   * Double-start guard for the sign-in. A ref (not the state above): the state
   * update is asynchronous, so two clicks landing in the same tick would both
   * see `false` and start two OAuth flows on one port.
   */
  const discordSignInRef = useRef(false);
  /**
   * Double-start guard for the identity create/unlock. A ref for the same
   * reason as the OAuth guard: two submits in one tick would both pass a state
   * check, and creating twice would fail the second call on the Rust side.
   */
  const identityPendingRef = useRef(false);
  /** First focusable field of the current step (focus lands here on step change). */
  const firstFieldRef = useRef<HTMLInputElement | null>(null);
  /** Boot cover release signal: sent once the identity probe settled. */
  const appReadySentRef = useRef(false);
  /** Bumped per fresh-device backup probe so a stale answer never owns the step. */
  const backupProbeRef = useRef(0);
  /** Set once onboarding has left for Home (a late probe must not touch the step). */
  const finishedRef = useRef(false);

  useEffect(() => {
    // The step change replaces the button that was pressed, so focus would fall
    // back to <body>. Hand it to the step's first field instead.
    firstFieldRef.current?.focus();
  }, [step]);

  useEffect(() => {
    const handler = (e: Event) => {
      const detail = (e as CustomEvent<LocaleChangeDetail>).detail;
      if (detail?.locale) setLocale(detail.locale);
    };
    window.addEventListener(LOCALE_CHANGE_EVENT, handler);
    return () => window.removeEventListener(LOCALE_CHANGE_EVENT, handler);
  }, []);

  // Boot cover: wait for the identity judgement (desktop status probe, fail-soft
  // and side-effect free) before releasing the cover. Outside the identity
  // runtime this resolves without any IPC.
  useEffect(() => {
    let active = true;
    const probe = identityRuntimeAvailable()
      ? fetchFreenetIdentityStatus()
      : Promise.resolve(null);
    void probe.then(() => {
      if (!active || appReadySentRef.current) return;
      appReadySentRef.current = true;
      dispatchAppReady();
    });
    return () => {
      active = false;
    };
  }, []);

  const dict = useMemo<Dictionary>(() => getDictionary(locale), [locale]);
  const t = dict.onboarding;

  const clearErrors = () => {
    setFieldError(null);
    setErrorKind(null);
  };

  /**
   * Enter the step that matches the local identity state: an existing identity
   * asks for the password (restore / "Welcome back"), a missing one creates a
   * new account. The signed-in Discord profile seeds both variants so the
   * restore step never shows someone else's name. `null` keeps the mock
   * placeholders (`?mode=restore` deep link and the plain browser).
   */
  const enterAccountStep = (
    profile: DiscordIdentity | null,
    next: 'new' | 'restore',
    fromBackup = false,
  ) => {
    clearErrors();
    setPassword('');
    setAccountProcessing(false);
    setCloudRestore(fromBackup);
    if (profile !== null) {
      setUsername(profile.username);
      setNickname(profile.globalName ?? profile.username);
      setAvatarSrc(localAvatarSrc(profile.avatarPath));
      setDiscordAvatarPath(profile.avatarPath);
    }
    setMode(next);
    setStep(next === 'restore' ? 'restore' : 'account');
  };

  const goToAccount = () => enterAccountStep(null, 'new');

  const goToRestore = () => enterAccountStep(null, 'restore');

  /**
   * Auto-detect after sign-in/continue: an identity on disk means the reader is
   * coming back and only needs the password; none means a fresh account. A
   * failed status probe falls back to `new` (fail-soft).
   *
   * A fresh device may also have this Discord account's encrypted identity
   * backed up on Freenet. That probe is AWAITED on the welcome step with NO
   * screen-side deadline: the step flips the moment the probe settles (backup
   * → "Welcome back" restore variant; none, failure or an unreachable node →
   * new-account form), so the new-account form never flashes in first. The
   * processing indicator only takes over the Discord pill once the probe has
   * run for a full second (a fast answer shows nothing), and then stays until
   * the probe settles. The probe's own connection timeout
   * (`FREENET_TIMELINE_CONNECT_TIMEOUT_MS`) bounds a dead node; a slow link
   * simply waits.
   */
  const enterByIdentityStatus = async (profile: DiscordIdentity | null) => {
    const status = await fetchFreenetIdentityStatus();
    if (status?.exists) {
      pendingProfileRef.current = null;
      enterAccountStep(profile, 'restore');
      return;
    }
    const discordUserId = readDiscordUserId();
    if (discordUserId === null) {
      pendingProfileRef.current = null;
      enterAccountStep(profile, 'new');
      return;
    }
    setAccountProcessing(false);
    const token = ++backupProbeRef.current;
    let indicatorTimer: ReturnType<typeof setTimeout> | null = null;
    indicatorTimer = setTimeout(() => {
      if (token !== backupProbeRef.current) return;
      setAccountProcessing(true);
    }, BACKUP_PROBE_INDICATOR_DELAY_MS);
    try {
      // Three-way probe: only a real `missing` answer opens the new-account
      // form. A transient failure (offline / timeout) must NOT be read as
      // "no backup" — that would create a second identity for this Discord
      // account. The reader chooses retry or continue-without-backup instead.
      const probe = await probeIdentityBackup(discordUserId);
      // A newer sign-in owns the step now; leave its indicator alone.
      if (token !== backupProbeRef.current) return;
      if (indicatorTimer !== null) clearTimeout(indicatorTimer);
      setAccountProcessing(false);
      if (finishedRef.current || identityPendingRef.current) return;
      if (probe.status === 'found') {
        pendingProfileRef.current = null;
        enterAccountStep(profile, 'restore', true);
        return;
      }
      if (probe.status === 'missing') {
        pendingProfileRef.current = null;
        enterAccountStep(profile, 'new');
        return;
      }
      pendingProfileRef.current = profile;
      clearErrors();
      setCloudRestore(false);
      setMode('new');
      setStep('backup-failed');
    } finally {
      if (indicatorTimer !== null) clearTimeout(indicatorTimer);
    }
  };

  /** Re-run the backup probe after a transient failure (same Discord profile). */
  const retryBackupProbe = () => {
    if (discordSignInRef.current) return;
    discordSignInRef.current = true;
    setBackupRetrying(true);
    void enterByIdentityStatus(pendingProfileRef.current).finally(() => {
      discordSignInRef.current = false;
      setBackupRetrying(false);
    });
  };

  /** Explicitly choose the new-account form without a backup lookup. */
  const continueWithoutBackup = () => {
    if (discordSignInRef.current) return;
    const profile = pendingProfileRef.current;
    pendingProfileRef.current = null;
    enterAccountStep(profile, 'new');
  };

  /**
   * Mirror the account profile after unlock/restore with a bounded wait.
   *
   * `true` when the mirror landed OR when this device already holds a real
   * (non-placeholder) local profile (a returning device whose node is
   * unreachable: nothing is missing, so finishing is safe). `false` means the
   * reader would land on Home without the account's values — the caller stays
   * on the step and lets the reader retry.
   */
  const hydrateProfileAfterSignIn = async (authorId: string | null): Promise<boolean> => {
    // `hydrateLocalProfileFromFreenet` never throws (fail-soft, returns false).
    const hydrated = await withTimeout(
      hydrateLocalProfileFromFreenet(authorId),
      false,
      PROFILE_SYNC_TIMEOUT_MS,
    );
    // Reflect the person box on unlock too (docs §10.16): profile hydration,
    // likes and own posts. Fail-soft and fire-and-forget.
    void syncOwnPersonBundle(authorId).catch(() => undefined);
    if (hydrated) return true;
    return !isPlaceholderProfileName(readLocalProfile().name);
  };

  /**
   * Identity submit (docs §10.4): on Tauri — desktop AND Android — the
   * password seals (account) or unlocks (restore) the local Freenet identity;
   * a failure shows a toast and stays on the step. Only a plain browser keeps
   * the original mock advance (no identity runtime there).
   *
   * `prepareProfile` runs BEFORE the identity call, for BOTH steps:
   * - account: the signed timeline handle is fixed to the identity on first
   *   publish (`freenet-identity-handle.ts`), so the profile must already carry
   *   the name AND username the reader chose or they are silently lost — leaving
   *   every later post attributed to the random placeholder profile name. It
   *   returns the saved pair so the pin below uses exactly what was saved.
   * - restore: only the Discord avatar is saved (the existing profile name and
   *   username are kept — the reader is coming back, not naming a new account),
   *   and it is saved before the unlock so a failed password does not lose it.
   * Both are awaited because the avatar is read from disk into a data URL.
   *
   * Order on `create` (a new account):
   *   1. **taken pre-check** (`fetchHandleOwnership`) — BEFORE any disk write:
   *      a handle held by another identity stops here with the `taken` label, so
   *      neither the profile row nor the avatar is touched and no key material
   *      exists yet;
   *   2. **snapshot** of the local profile + pinned handle (rollback target);
   *   3. `prepareProfile()` — the chosen display name AND username are saved so
   *      the pin below writes exactly what the reader sees;
   *   4. **key material**: `createFreenetIdentity`, or the identity an earlier
   *      failed attempt already created (reused; unlocked with the password if
   *      it is locked);
   *   5. **claim** (`claimFreenetHandle`) of the handle that was saved — signing
   *      needs the seed step 4 created. `taken` here rolls the snapshot back
   *      (local profile + handle pin) before showing the `taken` label;
   *   6. `pinIdentityHandle` — only AFTER the claim settled, so a failed claim
   *      never leaves another identity's handle pinned to this one.
   * Steps 1 and 5 use the SAME value: the canonical handle the profile will
   * actually hold (`handleToClaim`, already canonicalised by the caller and
   * written as `saved.username`; `saved.username` is preferred at step 5 when
   * present). A reader who types no username therefore still claims their
   * `@handle` — otherwise the name they post under would stay unclaimed for
   * anyone else to take first.
   *
   * A pre-check that cannot reach the node is fail-soft (it proceeds); the
   * contract refuses a conflicting claim either way, and an unreachable node
   * must not trap the reader in onboarding.
   */
  const submitIdentity = (
    kind: 'create' | 'unlock',
    prepareProfile?: () =>
      | SavedProfileIdentity
      | null
      | void
      | Promise<SavedProfileIdentity | null | void>,
    handleToClaim?: string,
  ) => {
    if (!identityRuntimeAvailable()) return false;
    // A second press while the first is still in flight is a duplicate submit,
    // NOT the browser mock path: returning false here would fall through to
    // `finishMockSubmit()` and navigate Home without unlocking (Home then
    // bounces straight back to onboarding).
    if (identityPendingRef.current) return true;
    identityPendingRef.current = true;
    let unlockingExisting = false;
    void (async () => {
      try {
        const precheckHandle = handleToClaim ?? '';
        if (kind === 'create' && precheckHandle.length > 0) {
          // 1. Pre-check BEFORE the profile write. `null` (node unreachable,
          //    not hosted, unclaimed) is "unknown / free" and falls through.
          const holder = await fetchHandleOwnership(precheckHandle);
          const self = (await fetchFreenetIdentityStatus())?.authorId ?? null;
          if (holder !== null && holder.claimed && holder.owner !== self) {
            setFieldError('username');
            setErrorKind('taken');
            return;
          }
        }
        // 2. Snapshot the local state a create attempt may write, so a claim
        //    that loses the race can be rolled back exactly.
        const snapshot: LocalProfileWriteSnapshot | null =
          kind === 'create' ? snapshotLocalProfileWrite() : null;
        // 3. Only now does anything touch the disk.
        const prepared = await prepareProfile?.();
        const saved = prepared ?? null;
        if (kind === 'create') {
          // `persistChosenName` returns `null` for an empty or legacy
          // placeholder display name: never create / pin / claim with one (it
          // would leak as an author name and claim a derived fallback handle).
          if (saved === null) {
            setFieldError('nickname');
            setErrorKind('empty');
            return;
          }
          // 4. Key material. An identity is created at most once: a previous
          // submit that stopped at the handle claim (`taken`) already created
          // it, so reuse that identity instead of calling create again (Rust
          // refuses a second create and the reader would be stuck forever).
          const existing = await fetchFreenetIdentityStatus();
          let status: FreenetIdentityStatus;
          if (existing?.exists) {
            if (existing.unlocked) {
              status = existing;
            } else {
              unlockingExisting = true;
              status = await unlockFreenetIdentity(password);
              unlockingExisting = false;
            }
          } else {
            status = await createFreenetIdentity(password);
          }
          // Host this identity's per-identity instances (profile + person box)
          // in the running node: a session that created/unlocked an identity
          // after node startup has none hosted yet, so the first publish would
          // fail. Idempotent and fail-soft, bounded so a starting node cannot
          // hang onboarding.
          await withTimeout(
            hostFreenetIdentityContracts(),
            null,
            PROFILE_SYNC_TIMEOUT_MS,
          );
          if (status.authorId !== null) {
            // 5. Claim exactly the handle that was saved. `taken` (a race:
            // someone claimed between the pre-check and here) blocks the reader
            // with the same label AND rolls the local profile / handle writes
            // back so another identity's handle is never left pinned locally;
            // any other failure (offline, locked, no bundled WASM) is fail-soft
            // and traced, never a dead end.
            const outcome = await claimFreenetHandle(saved.username);
            if (outcome.status === 'taken') {
              if (snapshot !== null) {
                // One rollback path (`restoreLocalProfile`): restores the local
                // cache AND the durable SQLite `user_profile` row (it is what
                // `loadLocalProfile` reads next launch), and puts the dirty /
                // avatar-edit markers back. With nothing stored before the
                // attempt, the target is the initial (empty) profile so the
                // taken handle cannot survive in SQLite either.
                restoreLocalProfile(snapshot.profile, {
                  dirty: snapshot.dirty,
                  avatarEditedAt: snapshot.avatarEditedAt,
                });
                restoreIdentityHandleStorage(snapshot.handleStorage);
              }
              setFieldError('username');
              setErrorKind('taken');
              return;
            }
            // 6. Claim settled: pin the identity's signed handle to exactly the
            // chosen username. `pinIdentityHandle` never overwrites an existing
            // pin (same authorId), so a pin left by an earlier attempt in this
            // flow (e.g. claim succeeded, then the attempt stayed on the step
            // and the reader changed the username) is explicitly updated to the
            // handle that was just claimed.
            const chosen = `@${saved.username}`;
            const pinned = pinIdentityHandle(status.authorId, chosen);
            if (pinned !== chosen) updateIdentityHandle(status.authorId, chosen);
          }
          // The profile belongs to the ACCOUNT: publish the chosen profile to
          // Freenet so another device restoring this identity hydrates the same
          // display name / @username / avatar. Fail-soft and BOUNDED: the
          // stdlib request timeout is 30 s, so this tighter bound keeps a
          // silent node from hanging onboarding (the local cache keeps the
          // values either way).
          const localProfile = readLocalProfile();
          let publicAvatar = '';
          try {
            const shared = await shareLocalAvatar(localProfile.avatar);
            if (shared.kind === 'shared') publicAvatar = shared.dataUrl;
          } catch {
            // Publish the profile without a shared picture.
          }
          await withTimeout(
            publishLocalProfileToFreenet(localProfile, publicAvatar).catch(
              () => undefined,
            ),
            undefined,
            PROFILE_SYNC_TIMEOUT_MS,
          );
        } else {
          const unlocked = await unlockFreenetIdentity(password);
          // Host this identity's per-identity instances (profile + person box)
          // after unlock (idempotent, fail-soft, bounded).
          await withTimeout(
            hostFreenetIdentityContracts(),
            null,
            PROFILE_SYNC_TIMEOUT_MS,
          );
          // The account profile is the source of truth: after unlock, mirror it
          // into this device's local profile cache (overwrites a legacy random
          // or stale local value). When the mirror cannot land and this device
          // has no real local profile either, stay on the step (submit stays
          // retryable) instead of landing on Home with the wrong/empty values.
          const hydrated = await hydrateProfileAfterSignIn(unlocked.authorId);
          if (!hydrated) {
            toast.error(t.profileSyncFailed, {
              id: 'onboarding-profile-sync-error',
              icon: <CircleAlert aria-hidden="true" />,
            });
            return;
          }
        }
        // Discord-linked: publish the encrypted identity to the backup contract
        // (once — an unchanged backup is skipped). Fail-soft and detached: the
        // runtime never throws, and onboarding never waits on a missing node
        // to finish.
        void publishStoredIdentityBackup().catch(() => undefined);
        clearErrors();
        finishOnboarding();
      } catch {
        // No IPC detail in the toast (the password is never part of one).
        // An unlock (restore, or reusing a locked identity on create) is a
        // password problem: turn the label red (the toast alone was too easy
        // to miss and the reader pressed again).
        if (kind === 'unlock' || unlockingExisting) {
          setFieldError('password');
          setErrorKind('wrong');
        }
        toast.error(
          kind === 'create' && !unlockingExisting
            ? t.identityCreateFailed
            : t.identityUnlockFailed,
          { id: 'onboarding-identity-error', icon: <CircleAlert aria-hidden="true" /> },
        );
      } finally {
        identityPendingRef.current = false;
      }
    })();
    return true;
  };

  /**
   * Persist the chosen display name AND username into the local profile.
   *
   * Kept next to the identity write on purpose: the timeline handle is the
   * chosen username (`@username`), and it is signed into every post, so a
   * profile that does not hold both at the moment the identity is pinned would
   * leave the new identity stuck on a random placeholder (or a name-derived
   * slug) the reader never chose. Bio is left as it is — the dashboard owns it.
   */
  const persistChosenName = (handle = ''): SavedProfileIdentity | null => {
    // The display name is required for a new account (empty and legacy
    // `Kitsune-XXXX` placeholders are refused, never silently replaced by the
    // username). `handle` is the canonical slug we are about to claim — passing
    // it here makes the profile store EXACTLY the claimed value (a Japanese-only
    // display name would otherwise be saved as a non-canonical slug while a
    // canonical fallback was what got claimed).
    const name = nickname.trim();
    if (isPlaceholderProfileName(name)) return null;
    const saved = setLocalProfileNameAndUsername(name, handle.length > 0 ? handle : username);
    return { name: saved.name, username: saved.username };
  };

  /**
   * Save the Discord avatar the native sign-in downloaded into the local
   * profile (the dashboard and the Home composer read `profile.avatar`).
   *
   * Fail-soft on purpose: an unreadable file, an unexpected format or an image
   * that cannot fit the profile cap just leaves the default avatar in place —
   * the sign-in succeeded, so no toast. Only desktop has a native avatar at
   * all: the browser and Android (no native Discord flow) leave
   * `discordAvatarPath` empty.
   */
  const persistDiscordAvatar = async (): Promise<void> => {
    const avatar = await readAvatarFileDataUrl(discordAvatarPath);
    if (avatar !== null) setLocalProfileAvatar(avatar);
  };

  /** The account step's profile write: chosen name + username first, then the avatar. */
  const persistAccountProfile = async (
    handle = '',
  ): Promise<SavedProfileIdentity | null> => {
    const saved = persistChosenName(handle);
    await persistDiscordAvatar();
    return saved;
  };

  /**
   * Leave onboarding for Home once the identity is ready. On desktop Tauri the
   * dictionary autodownload step sits between the password and Home; on
   * Android and in the browser `dictionaryClient.supported()` is false, so it
   * is skipped synchronously and navigation is immediate.
   */
  const finishOnboarding = () => {
    finishedRef.current = true;
    clearErrors();
    if (dictionaryClient.supported()) {
      setStep('dictionary');
      return;
    }
    onNavigate('/');
  };

  /**
   * The no-identity-runtime path (plain browser): keep the mock advance. Those paths never carry a native avatar (`discordAvatarPath` is
   * empty), but when one IS present the read has to finish while the document
   * is still alive — navigating first would unload the page mid-fetch.
   */
  const finishMockSubmit = () => {
    if (discordAvatarPath === '') {
      finishOnboarding();
      return;
    }
    void persistDiscordAvatar().finally(() => {
      finishOnboarding();
    });
  };


  /**
   * The handle a new account will actually hold: the typed username, else a
   * slug derived from the display name — run through `canonicalizeHandle` so it
   * is always a handle the contract accepts. Claiming THIS value (not the raw
   * input) is what keeps "one handle per person" true when the reader leaves
   * the username field empty; canonicalising it is what keeps the claim from
   * silently never happening for a Japanese-only (or over-long) display name
   * (`deriveProfileUsername` keeps `\p{L}`, which is not a canonical handle).
   *
   * `persistChosenName(handle)` writes the same value, so the profile's
   * `@username` and the claimed handle cannot disagree.
   */
  const effectiveAccountHandle = (): string => {
    const name = nickname.trim();
    if (isPlaceholderProfileName(name)) return '';
    const typed = normalizeProfileUsername(username);
    const raw = typed.length > 0 ? typed : deriveProfileUsername(name);
    const handle = canonicalizeHandle(raw);
    if (handle !== raw) {
      // Never skip a claim silently: record WHY the handle was replaced
      // (non-ASCII-only name → generated fallback, or over the 24-byte cap).
      trace('handle', 'onboarding_handle_canonicalized', {
        source: typed.length > 0 ? 'username' : 'display-name',
        raw,
        handle,
        truncated: raw.length > FREENET_HANDLE_MAX_BYTES,
      });
    }
    return handle;
  };

  const submitAccount = () => {
    // The display name is required for a new account: an empty name (or a
    // legacy `Kitsune-XXXX` placeholder) must not create an identity or pin /
    // claim a handle (it would leak as an author name).
    if (isPlaceholderProfileName(nickname)) {
      setFieldError('nickname');
      setErrorKind('empty');
      return;
    }
    if (password.length < MIN_PASSWORD_LENGTH) {
      setFieldError('password');
      setErrorKind('short');
      return;
    }
    // The handle is the effective (canonical) account handle. It is checked
    // against the real claim BEFORE the profile write and claimed right after
    // the identity exists; the profile saves the same value.
    const handle = effectiveAccountHandle();
    if (submitIdentity('create', () => persistAccountProfile(handle), handle)) return;
    // No identity runtime (plain browser): no identity, no handle claim —
    // the mock advance is unchanged.
    persistChosenName(handle);
    finishMockSubmit();
  };

  /**
   * Cloud restore submit: unlock the Discord-keyed backup blob with the
   * password, save it as this device's identity and unlock it. A wrong password
   * shows the same unlock-failed toast as a local unlock. If the backup
   * vanished between the pre-check and submit, fall back to the new-account
   * form (same Discord profile, same password field).
   *
   * The backup import is skipped ONLY when the on-disk identity is the exact
   * owner this session already restored (`cloudRestoreOwnerRef`, e.g. a retry
   * after the profile mirror failed). In that case the password is still
   * verified by unlocking when the identity is locked. Any other on-disk
   * identity goes through the import again — otherwise a wrong password could
   * be accepted by reusing a pre-existing identity.
   */
  const submitCloudRestore = () => {
    if (!identityRuntimeAvailable() || identityPendingRef.current) return;
    const discordUserId = readDiscordUserId();
    if (discordUserId === null) {
      setCloudRestore(false);
      setMode('new');
      setStep('account');
      return;
    }
    identityPendingRef.current = true;
    void (async () => {
      try {
        // Only reuse an on-disk identity that THIS session restored from the
        // backup (a previous attempt that failed at the profile mirror): any
        // other case goes through the backup import so the password is really
        // verified. A locked identity is always unlocked (with the password).
        const existing = await fetchFreenetIdentityStatus();
        let authorId: string | null = null;
        const restoredOwner = cloudRestoreOwnerRef.current;
        if (
          existing?.exists &&
          existing.authorId !== null &&
          restoredOwner !== null &&
          existing.authorId === restoredOwner
        ) {
          authorId = existing.unlocked
            ? existing.authorId
            : (await unlockFreenetIdentity(password)).authorId;
        } else {
          const outcome = await restoreIdentityFromBackup(discordUserId, password);
          if (outcome.status === 'missing') {
            clearErrors();
            setCloudRestore(false);
            setMode('new');
            setPassword('');
            setStep('account');
            return;
          }
          if (outcome.status !== 'restored') throw new Error('identity backup restore failed');
          // The backup owner IS the identity id; used when the status probe
          // cannot confirm it yet.
          cloudRestoreOwnerRef.current = outcome.owner;
          // Prefer the on-disk identity's own authorId (the backup owner is
          // the identity id too, but the status is the authority when present).
          authorId =
            (await fetchFreenetIdentityStatus())?.authorId ?? outcome.owner;
        }
        // Host this identity's per-identity instances after restore/unlock
        // (idempotent, fail-soft, bounded).
        await withTimeout(
          hostFreenetIdentityContracts(),
          null,
          PROFILE_SYNC_TIMEOUT_MS,
        );
        await persistDiscordAvatar();
        // Hydrate the local profile cache from the ACCOUNT profile (the same
        // display name / @username / avatar another device published). Bounded
        // wait; when it cannot land on this fresh device (empty local profile)
        // stay on the step so the reader can retry instead of landing on Home
        // with empty account values.
        const hydrated = await hydrateProfileAfterSignIn(authorId);
        if (!hydrated) {
          toast.error(t.profileSyncFailed, {
            id: 'onboarding-profile-sync-error',
            icon: <CircleAlert aria-hidden="true" />,
          });
          return;
        }
        clearErrors();
        finishOnboarding();
      } catch {
        setFieldError('password');
        setErrorKind('wrong');
        toast.error(t.identityUnlockFailed, {
          id: 'onboarding-identity-error',
          icon: <CircleAlert aria-hidden="true" />,
        });
      } finally {
        identityPendingRef.current = false;
      }
    })();
  };

  const submitRestore = () => {
    if (password.length === 0) {
      setFieldError('password');
      setErrorKind('empty');
      return;
    }
    if (cloudRestore) {
      submitCloudRestore();
      return;
    }
    // Restore saves ONLY the Discord avatar: `profile.name` and
    // `profile.username` belong to the existing profile and are never rewritten
    // by a returning sign-in.
    if (submitIdentity('unlock', persistDiscordAvatar)) return;
    finishMockSubmit();
  };

  /**
   * Discord pill.
   *
   * Restore: unchanged (password-only mock). Browser build: unchanged (mock
   * step advance). Inside Tauri: the real OAuth2 + PKCE flow, and its reply
   * seeds the account step. A failure shows a toast and stays on the welcome
   * step — falling back to the mock would silently pretend a sign-in worked.
   *
   * Android runs the same native flow as desktop: the Rust command opens the
   * authorize URL in the system browser (Intent on Android, `open::that` on
   * desktop), so the web layer makes no platform split here.
   */
  const startDiscordSignIn = () => {
    if (mode === 'restore') {
      goToRestore();
      return;
    }
    if (!isTauri()) {
      goToAccount();
      return;
    }
    if (discordSignInRef.current) return;
    discordSignInRef.current = true;
    setDiscordPending(true);
    void (async () => {
      try {
        const profile = parseDiscordIdentity(await tracedInvoke('discord_oauth_start'));
        if (profile === null) throw new Error('discord_oauth_start returned no identity');
        // Remember which Discord account this device is linked to: it is the
        // identity backup key (publish after create/unlock, look up on a fresh
        // device after the same Discord sign-in).
        saveDiscordUserId(profile.id);
        await enterByIdentityStatus(profile);
      } catch {
        // No IPC detail in the toast: the native error already reached the
        // trace journal (`onboarding/discord_oauth_failed`).
        toast.error(t.discordAuthFailed, {
          id: 'onboarding-discord-auth-error',
          icon: <CircleAlert aria-hidden="true" />,
        });
      } finally {
        discordSignInRef.current = false;
        setDiscordPending(false);
        setAccountProcessing(false);
      }
    })();
  };

  const nicknameLabel =
    fieldError === 'nickname' && errorKind === 'empty' ? t.nicknameRequired : t.nicknameLabel;

  const passwordLabel =
    fieldError === 'password' && errorKind === 'short'
      ? t.passwordTooShort
      : fieldError === 'password' && errorKind === 'empty'
        ? t.passwordEmpty
        : fieldError === 'password' && errorKind === 'wrong'
          ? t.passwordWrong
          : t.passwordLabel;

  const usernameLabel =
    fieldError === 'username' && errorKind === 'taken' ? t.usernameTaken : t.usernameLabel;

  const nicknameInvalid = fieldError === 'nickname';
  const passwordInvalid = fieldError === 'password';
  const usernameInvalid = fieldError === 'username';
  /** Live-region copy: the same localized message the red label shows. */
  const alertMessage = nicknameInvalid
    ? nicknameLabel
    : passwordInvalid
      ? passwordLabel
      : usernameInvalid
        ? usernameLabel
        : '';
  /* The red label alone is visual-only; this visually-hidden alert carries the
     same message to screen readers. Both form steps render it, never at once. */
  const errorAnnouncement = (
    <p className="entei-sr-only" role="alert" data-testid="onboarding-alert">
      {alertMessage}
    </p>
  );

  return (
    <div className="entei-onboarding-root">
      <div className="entei-onboarding-stack">
        {step === 'welcome' && (
          <section
            key="welcome"
            className="entei-onboarding-section entei-onboarding-welcome"
            data-testid="onboarding-step-welcome"
          >
            <div className="entei-onboarding-brand">
              <h1 className="entei-onboarding-wordmark">{BRAND_NAME}</h1>
              <span className="entei-onboarding-credit">{t.brandCredit}</span>
            </div>

            <div className="entei-onboarding-welcome-body">
              {accountProcessing ? (
                <div
                  className="entei-onboarding-discord entei-onboarding-discord-processing"
                  data-testid="onboarding-account-processing"
                  role="status"
                  aria-live="polite"
                  aria-busy="true"
                >
                  <span className="entei-onboarding-spinner" aria-hidden="true" />
                  <span className="entei-onboarding-discord-text">{t.accountProcessing}</span>
                </div>
              ) : (
                <button
                  type="button"
                  className="entei-onboarding-discord"
                  data-testid="onboarding-discord-button"
                  disabled={discordPending}
                  aria-busy={discordPending}
                  onClick={startDiscordSignIn}
                >
                  <span className="entei-onboarding-discord-text">
                    {discordPending ? t.discordSignInWaiting : t.discordSignIn}
                  </span>
                  <DiscordIcon />
                  <span className="entei-onboarding-discord-brand">Discord</span>
                </button>
              )}
              <p className="entei-onboarding-terms">{t.discordTerms}</p>
            </div>
          </section>
        )}

        {step === 'account' && (
          <section
            key="account"
            className="entei-onboarding-section entei-onboarding-form-step"
            data-testid="onboarding-step-account"
          >
            <div className="entei-onboarding-avatar-block">
              <div className="entei-onboarding-avatar-glow">
                <HexAvatar
                  className="entei-onboarding-hex"
                  src={avatarSrc ?? PLACEHOLDER_AVATAR}
                  alt={t.avatarPlaceholderAlt}
                />
              </div>
            </div>

            <form
              className="entei-onboarding-form"
              noValidate
              onSubmit={(e) => {
                e.preventDefault();
                submitAccount();
              }}
            >
              {errorAnnouncement}

              <div className="entei-onboarding-field">
                <label
                  className="entei-onboarding-label"
                  data-invalid={nicknameInvalid ? 'true' : undefined}
                  htmlFor="onboarding-nickname"
                >
                  {nicknameLabel}
                </label>
                <input
                  id="onboarding-nickname"
                  ref={firstFieldRef}
                  className="entei-onboarding-input"
                  type="text"
                  value={nickname}
                  autoComplete="nickname"
                  aria-invalid={nicknameInvalid}
                  onChange={(e) => {
                    setNickname(e.target.value);
                    if (fieldError === 'nickname') clearErrors();
                  }}
                />
              </div>

              <div className="entei-onboarding-field">
                <label
                  className="entei-onboarding-label"
                  data-invalid={usernameInvalid ? 'true' : undefined}
                  htmlFor="onboarding-username"
                >
                  {usernameLabel}
                </label>
                <input
                  id="onboarding-username"
                  className="entei-onboarding-input"
                  type="text"
                  value={username}
                  maxLength={FREENET_HANDLE_MAX_BYTES}
                  autoComplete="username"
                  aria-invalid={usernameInvalid}
                  onChange={(e) => {
                    setUsername(e.target.value);
                    if (fieldError === 'username') clearErrors();
                  }}
                />
              </div>

              <div className="entei-onboarding-field">
                <label
                  className="entei-onboarding-label"
                  data-invalid={passwordInvalid ? 'true' : undefined}
                  htmlFor="onboarding-password"
                >
                  {passwordLabel}
                </label>
                <div className="entei-onboarding-input-row">
                  <input
                    id="onboarding-password"
                    className="entei-onboarding-input"
                    type={passwordRevealed ? 'text' : 'password'}
                    value={password}
                    autoComplete="new-password"
                    aria-invalid={passwordInvalid}
                    onChange={(e) => {
                      setPassword(e.target.value);
                      if (fieldError === 'password') clearErrors();
                    }}
                  />
                  <button
                    type="button"
                    className="entei-onboarding-reveal"
                    aria-label={passwordRevealed ? t.passwordHide : t.passwordShow}
                    aria-pressed={passwordRevealed}
                    title={passwordRevealed ? t.passwordHide : t.passwordShow}
                    data-testid="onboarding-password-toggle"
                    onClick={() => setPasswordRevealed((value) => !value)}
                  >
                    {passwordRevealed ? (
                      <EyeOff size={16} aria-hidden="true" />
                    ) : (
                      <Eye size={16} aria-hidden="true" />
                    )}
                  </button>
                </div>
              </div>

              <button
                type="submit"
                className="entei-onboarding-submit"
                data-testid="onboarding-submit-account"
              >
                {t.continueLabel}
              </button>
            </form>
          </section>
        )}

        {step === 'backup-failed' && (
          <section
            key="backup-failed"
            className="entei-onboarding-section entei-onboarding-form-step"
            data-testid="onboarding-step-backup-failed"
          >
            <div className="entei-onboarding-form">
              <p className="entei-onboarding-terms" role="alert">
                {t.backupCheckFailed}
              </p>
              <button
                type="button"
                className="entei-onboarding-submit"
                data-testid="onboarding-backup-retry"
                disabled={backupRetrying}
                aria-busy={backupRetrying}
                onClick={retryBackupProbe}
              >
                {backupRetrying
                  ? t.backupRetrying
                  : t.backupRetry}
              </button>
              <button
                type="button"
                className="entei-onboarding-outline-button"
                data-testid="onboarding-backup-continue"
                disabled={backupRetrying}
                onClick={continueWithoutBackup}
              >
                {t.backupContinueWithout}
              </button>
            </div>
          </section>
        )}

        {step === 'dictionary' && (
          <DictionarySetupStep
            copy={t}
            client={dictionaryClient}
            onFinish={() => onNavigate('/')}
          />
        )}

        {step === 'restore' && (
          <section
            key="restore"
            className="entei-onboarding-section entei-onboarding-form-step"
            data-testid="onboarding-step-restore"
          >
            <div className="entei-onboarding-avatar-block">
              <div className="entei-onboarding-avatar-glow">
                <HexAvatar
                  className="entei-onboarding-hex"
                  src={avatarSrc ?? PLACEHOLDER_AVATAR}
                  alt={t.avatarPlaceholderAlt}
                />
              </div>
              <span className="entei-onboarding-display-name" data-testid="onboarding-display-name">
                {nickname.trim().length > 0 ? nickname : MOCK_DISPLAY_NAME}
              </span>
              <span className="entei-onboarding-handle">
                {username.trim().length > 0 ? `@${username}` : MOCK_HANDLE}
              </span>
            </div>

            <form
              className="entei-onboarding-form"
              noValidate
              onSubmit={(e) => {
                e.preventDefault();
                submitRestore();
              }}
            >
              {errorAnnouncement}

              <div className="entei-onboarding-field">
                <label
                  className="entei-onboarding-label"
                  data-invalid={passwordInvalid ? 'true' : undefined}
                  htmlFor="onboarding-password"
                >
                  {passwordLabel}
                </label>
                <div className="entei-onboarding-input-row">
                  <input
                    id="onboarding-password"
                    ref={firstFieldRef}
                    className="entei-onboarding-input"
                    type={passwordRevealed ? 'text' : 'password'}
                    value={password}
                    autoComplete="current-password"
                    aria-invalid={passwordInvalid}
                    onChange={(e) => {
                      setPassword(e.target.value);
                      if (fieldError === 'password') clearErrors();
                    }}
                  />
                  <button
                    type="button"
                    className="entei-onboarding-reveal"
                    aria-label={passwordRevealed ? t.passwordHide : t.passwordShow}
                    aria-pressed={passwordRevealed}
                    title={passwordRevealed ? t.passwordHide : t.passwordShow}
                    data-testid="onboarding-password-toggle"
                    onClick={() => setPasswordRevealed((value) => !value)}
                  >
                    {passwordRevealed ? (
                      <EyeOff size={16} aria-hidden="true" />
                    ) : (
                      <Eye size={16} aria-hidden="true" />
                    )}
                  </button>
                </div>
              </div>

              <button
                type="submit"
                className="entei-onboarding-submit"
                data-testid="onboarding-submit-restore"
              >
                {t.continueLabel}
              </button>
            </form>
          </section>
        )}
      </div>
    </div>
  );
}

export default OnboardingApp;
