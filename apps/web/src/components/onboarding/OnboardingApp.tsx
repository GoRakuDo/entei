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
 *   - the username input is prefilled with the automatic profile ID
 *     (`YYYYMMDD.NNNNNN`) and locked (readOnly) for general users; only the
 *     Discord OAuth app owner (OWNER_DISCORD_USER_ID) gets an editable input
 *   - a valid submit navigates straight to `/` (there is no completion screen)
 *
 * Follows the app language via `document.documentElement.lang` and the
 * `entei:locale-change` CustomEvent (same contract as TrackerDashboard).
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { CircleAlert, Eye, EyeOff } from 'lucide-react';
import { toast } from 'sonner';
import { addPluginListener, convertFileSrc, invoke } from '@tauri-apps/api/core';
import { HexAvatar } from '@/components/ui/hex-avatar';
import { isAndroid, isTauri } from '@/features/player/tauri-bridge';
import { tracedInvoke, trace } from '@/features/trace/trace-logger';
import { dispatchAppReady } from '@/features/boot/boot-cover';
import {
  createFreenetIdentity,
  fetchFreenetIdentityStatus,
  identityRuntimeAvailable,
  importFreenetIdentityBackup,
  unlockFreenetIdentity,
} from '@/features/timeline/freenet-identity';
import {
  bindDiscordUserIdToAuthor,
  discordIdIsCanonical,
  isOwnerDiscordUserId,
  readDiscordUserId,
  resolveDiscordBindingForSignIn,
} from '@/features/onboarding/discord-user-id';
import { nakamaBackupFetch, nakamaSyncNow, type NakamaBackupFetchResult } from '@/features/nakama/entei-nakama-client';
import {
  beginOnboardingNakamaPublish,
  syncLocalProfileFromNakama,
} from '@/features/nakama/nakama-profile-sync';
import {
  bindLocalProfileAuthor,
  canonicalizeHandle,
  isAutoProfileId,
  isPlaceholderProfileName,
  normalizeProfileUsername,
  peekAutoProfileUsername,
  PROFILE_HANDLE_MAX_BYTES,
  reserveAutoProfileUsername,
  setLocalProfileAvatar,
  setLocalProfileNameAndUsername,
} from '@/features/player/profile/profile-store';
import { readAvatarFileDataUrl } from '@/features/player/profile/avatar-file';
import { getDictionary } from '@i18n/index';
import type { Dictionary, Locale } from '@i18n/types';
import { LOCALE_CHANGE_EVENT, type LocaleChangeDetail } from '@i18n/locale-events';
import { DictionarySetupStep } from '@/components/onboarding/DictionarySetupStep';
import {
  dictionaryAutodownloadClient,
  type DictionaryAutodownloadClient,
  type DictionaryProbeResult,
} from '@/features/onboarding/dictionary-autodownload';
import '@styles/onboarding.css';

type Step = 'welcome' | 'account' | 'restore' | 'dictionary' | 'backup-failed';

/** Delay before the Discord pill is swapped for the processing indicator while
 * the fresh-device backup probe runs. A probe that settles faster than this
 * never shows the indicator (no flash). */
const BACKUP_PROBE_INDICATOR_DELAY_MS = 1000;

const MIN_PASSWORD_LENGTH = 8;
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
  const localeRef = useRef(locale);
  localeRef.current = locale;
  const [step, setStep] = useState<Step>('welcome');
  const [mode, setMode] = useState<'new' | 'restore'>(getInitialMode);
  const [nickname, setNickname] = useState('');
  /** Profile ID input (auto ID for general users, editable for the owner). */
  const [username, setUsername] = useState('');
  /** True when the profile ID input is locked to the automatic ID. */
  const [usernameLocked, setUsernameLocked] = useState(true);
  /** True when the signed-in Discord user is the Discord OAuth app owner. */
  const [accountOwner, setAccountOwner] = useState(false);
  /** Display-only handle on the restore step. */
  const [restoreHandle, setRestoreHandle] = useState('');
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
  /**
   * Encrypted identity backup found on the network for the signed-in Discord
   * account (fresh device). Its presence routes the password step through
   * `freenet_identity_import_backup` instead of a local unlock.
   */
  const [pendingBackupBlob, setPendingBackupBlob] = useState<string | null>(null);
  /** True while the native OAuth flow is open — the pill is disabled, not hidden. */
  const [discordPending, setDiscordPending] = useState(false);
  /**
   * Only after one second of post-sign-in backup probe does the Discord pill
   * get swapped for the processing indicator (fast paths never flash it).
   */
  const [accountProcessing, setAccountProcessing] = useState(false);
  /** True while a retry of the failed backup probe is in flight. */
  const [backupRetrying, setBackupRetrying] = useState(false);
  /** Discord profile kept for the retry / continue-without-backup actions. */
  const pendingProfileRef = useRef<DiscordIdentity | null>(null);
  /** Bumped per fresh-device backup probe so a stale answer never owns the step. */
  const backupProbeRef = useRef(0);
  /**
   * Set when the reader explicitly continues without a backup: this session
   * must not publish a new backup over a possibly existing (unverified) slot.
   */
  const skipBackupPublishRef = useRef(false);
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
  /** Set once onboarding has left for Home (a late probe must not touch the step). */
  const finishedRef = useRef(false);
  /**
   * In-flight Yomitan dictionary probe started on the very first screen. It is
   * handed to DictionarySetupStep so the confirm screen appears without a new
   * round trip once the password step advances.
   */
  const dictionaryProbeRef = useRef<Promise<DictionaryProbeResult> | null>(null);
  /** Last settled dictionary probe result (`null` while none / in flight). */
  const dictionaryProbeResultRef = useRef<DictionaryProbeResult | null>(null);
  /** Bumped per probe start so a stale probe never overwrites a newer result. */
  const dictionaryProbeGenRef = useRef(0);

  const startDictionaryProbe = (): Promise<DictionaryProbeResult> | null => {
    if (!dictionaryClient.supported()) return null;
    const gen = ++dictionaryProbeGenRef.current;
    dictionaryProbeResultRef.current = null;
    const promise = dictionaryClient
      .probe()
      .catch((): DictionaryProbeResult => ({ available: false, hasDictionary: false }))
      .then((result) => {
        if (gen === dictionaryProbeGenRef.current) {
          dictionaryProbeResultRef.current = result;
        }
        return result;
      });
    dictionaryProbeRef.current = promise;
    return promise;
  };

  /**
   * Warm the dictionary probe: start it when it never ran, or restart it once
   * after a settled transient failure (`{ available: false, hasDictionary: false }`).
   * A probe still in flight is never restarted.
   */
  const refreshDictionaryProbeIfNeeded = (): void => {
    if (!dictionaryClient.supported()) return;
    const inFlight =
      dictionaryProbeRef.current !== null && dictionaryProbeResultRef.current === null;
    if (inFlight) return;
    const last = dictionaryProbeResultRef.current;
    const transientFailure = last !== null && !last.available && !last.hasDictionary;
    if (dictionaryProbeRef.current === null || transientFailure) startDictionaryProbe();
  };

  useEffect(() => {
    // The step change replaces the button that was pressed, so focus would fall
    // back to <body>. Hand it to the step's first field instead.
    firstFieldRef.current?.focus();
  }, [step]);

  useEffect(() => {
    // Android: the Discord redirect reopens Entei (App Link / `entei://`) and
    // Kotlin forwards the full callback URL as a plugin event. A cold-start
    // resume can arrive BEFORE the reader taps the Discord pill, so the listener
    // is mounted with this screen (not only while the sign-in flow is open) and
    // forwards the URL to Rust whenever it arrives.
    if (!isTauri() || !isAndroid()) return;
    let active = true;
    let unregister: (() => Promise<void>) | null = null;
    const showInterrupted = () => {
      toast.error(getDictionary(localeRef.current).onboarding.signInInterrupted, {
        id: 'onboarding-oauth-interrupted',
        icon: <CircleAlert aria-hidden="true" />,
      });
    };
    const forwardCallback = (url: string) => {
      void invoke('discord_oauth_callback', { url }).catch((error: unknown) => {
        const message =
          error instanceof Error
            ? error.message
            : typeof error === 'string'
              ? error
              : String(error);
        if (message.includes('OAUTH_SESSION_INTERRUPTED')) showInterrupted();
      });
    };
    void (async () => {
      try {
        const listener = await addPluginListener<{ url?: unknown }>(
          'modules',
          'discord-oauth-callback',
          (payload) => {
            const url = payload?.url;
            if (typeof url === 'string' && url.length > 0) forwardCallback(url);
          },
        );
        if (!active) {
          await listener.unregister().catch(() => {});
          return;
        }
        unregister = () => listener.unregister();
      } catch {
        // No plugin listener bridge in this runtime: the native flow still has
        // its own bounded timeout and reports its own failure.
      }
    })();
    return () => {
      active = false;
      if (unregister !== null) void unregister().catch(() => {});
    };
  }, []);

  useEffect(() => {
    const handler = (e: Event) => {
      const detail = (e as CustomEvent<LocaleChangeDetail>).detail;
      if (detail?.locale) setLocale(detail.locale);
    };
    window.addEventListener(LOCALE_CHANGE_EVENT, handler);
    return () => window.removeEventListener(LOCALE_CHANGE_EVENT, handler);
  }, []);

  // Yomitan dictionary probe: start it as soon as the first screen (the
  // Discord sign-in pill) is on screen, so the result is already waiting when
  // the password step advances to the dictionary step — no wait after
  // "Lanjutkan". Guarded by the ref so a re-run never starts a second probe.
  useEffect(() => {
    if (dictionaryProbeRef.current !== null) return;
    startDictionaryProbe();
    // Probe once on mount; the client is a prop that stays stable for the
    // lifetime of this screen.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Boot cover: wait for the identity judgement (desktop status probe, fail-soft
  // and side-effect free) before releasing the cover. Outside the identity
  // runtime this resolves without any IPC.
  useEffect(() => {
    let active = true;
    const probe = identityRuntimeAvailable()
      ? fetchFreenetIdentityStatus()
      : Promise.resolve(null);
    void probe.then((status) => {
      if (active && status?.authorId) bindLocalProfileAuthor(status.authorId);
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
   * Look up the Discord-keyed identity backup: one sync pass first so a fresh
   * device pulls the latest backup from kasou/peers, then the local lookup.
   * A failed / zero-peer sync with no local backup is a three-way `error` — it
   * is NEVER misread as `none` (which would mint a second account).
   */
  const probeDiscordBackup = async (discordId: string): Promise<NakamaBackupFetchResult> => {
    const syncReports = await nakamaSyncNow();
    const backup = await nakamaBackupFetch({ discordId });
    if (backup.status !== 'none') return backup;
    if (syncReports.length === 0) {
      return { status: 'error', reason: 'no-peers-reached' };
    }
    return backup;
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
  ) => {
    clearErrors();
    setPassword('');
    if (profile !== null) {
      setRestoreHandle(profile.username);
      setNickname(profile.globalName ?? profile.username);
      setAvatarSrc(localAvatarSrc(profile.avatarPath));
      setDiscordAvatarPath(profile.avatarPath);
    } else {
      setRestoreHandle('');
    }
    // Owner check: the Discord OAuth application owner (Yosia) keeps an
    // editable/claimable profile ID; everyone else gets the locked automatic ID.
    const owner = isOwnerDiscordUserId(profile?.id ?? readDiscordUserId());
    setAccountOwner(owner);
    if (next === 'new') {
      if (owner) {
        setUsername(profile?.username ?? '');
        setUsernameLocked(false);
      } else {
        // Preview only: visiting and leaving the account step must not consume
        // an automatic-ID reservation; the counter advances on submit.
        setUsername(peekAutoProfileUsername());
        setUsernameLocked(true);
      }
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
   */
  const enterByIdentityStatus = async (
    profile: DiscordIdentity | null,
  ): Promise<'ok' | 'mismatch'> => {
    const status = await fetchFreenetIdentityStatus();
    let resolvedDiscordId: string | null = null;
    if (profile !== null) {
      const resolution = resolveDiscordBindingForSignIn(
        profile.id,
        status ? { exists: status.exists, authorId: status.authorId } : null,
      );
      if (resolution.status === 'mismatch') {
        trace('identity', 'discord_binding_mismatch', {});
        return 'mismatch';
      }
      resolvedDiscordId = resolution.discordId;
      if (resolution.authorId !== null) bindLocalProfileAuthor(resolution.authorId);
    }
    if (status?.exists) {
      if (status.authorId !== null) bindLocalProfileAuthor(status.authorId);
      pendingProfileRef.current = null;
      setPendingBackupBlob(null);
      enterAccountStep(profile, 'restore');
      return 'ok';
    }
    // Fresh device: sync once and look up the Discord-keyed encrypted identity
    // backup so the same account can be restored with the password on another
    // device. A failed probe must never silently fall into new-account creation.
    if (
      profile !== null &&
      isTauri() &&
      identityRuntimeAvailable() &&
      resolvedDiscordId !== null &&
      discordIdIsCanonical(resolvedDiscordId)
    ) {
      setAccountProcessing(false);
      const token = ++backupProbeRef.current;
      let indicatorTimer: ReturnType<typeof setTimeout> | null = null;
      indicatorTimer = setTimeout(() => {
        if (token !== backupProbeRef.current) return;
        setAccountProcessing(true);
      }, BACKUP_PROBE_INDICATOR_DELAY_MS);
      try {
        const probe = await probeDiscordBackup(resolvedDiscordId);
        if (token !== backupProbeRef.current) return 'ok';
        if (indicatorTimer !== null) clearTimeout(indicatorTimer);
        setAccountProcessing(false);
        if (finishedRef.current || identityPendingRef.current) return 'ok';
        if (probe.status === 'found') {
          if (probe.backup.encryptedBlobB64.length === 0) {
            pendingProfileRef.current = profile;
            clearErrors();
            setPendingBackupBlob(null);
            setMode('new');
            setStep('backup-failed');
            trace('identity', 'nakama_backup_probe_failed', { reason: 'empty-backup' });
            return 'ok';
          }
          trace('identity', 'nakama_backup_found', { version: probe.backup.version });
          pendingProfileRef.current = null;
          setPendingBackupBlob(probe.backup.encryptedBlobB64);
          enterAccountStep(profile, 'restore');
          return 'ok';
        }
        if (probe.status === 'error') {
          pendingProfileRef.current = profile;
          clearErrors();
          setPendingBackupBlob(null);
          setMode('new');
          setStep('backup-failed');
          trace('identity', 'nakama_backup_probe_failed', { reason: probe.reason });
          return 'ok';
        }
        pendingProfileRef.current = null;
        setPendingBackupBlob(null);
        enterAccountStep(profile, 'new');
        return 'ok';
      } finally {
        if (indicatorTimer !== null) clearTimeout(indicatorTimer);
      }
    }
    pendingProfileRef.current = null;
    setPendingBackupBlob(null);
    enterAccountStep(profile, 'new');
    return 'ok';
  };

  /** Re-run the backup probe after a transient failure (same Discord profile). */
  const retryBackupProbe = () => {
    if (discordSignInRef.current) return;
    discordSignInRef.current = true;
    setBackupRetrying(true);
    void enterByIdentityStatus(pendingProfileRef.current)
      .catch(() => {})
      .finally(() => {
        discordSignInRef.current = false;
        setBackupRetrying(false);
        setAccountProcessing(false);
      });
  };

  /** Explicitly choose the new-account form without a backup lookup. */
  const continueWithoutBackup = () => {
    if (discordSignInRef.current) return;
    const profile = pendingProfileRef.current;
    pendingProfileRef.current = null;
    setPendingBackupBlob(null);
    skipBackupPublishRef.current = true;
    enterAccountStep(profile, 'new');
  };

  /**
   * Identity submit: on Tauri — desktop AND Android — the password seals
   * (account) or unlocks (restore) the local identity; a failure shows a
   * toast and stays on the step. Only a plain browser keeps the original mock
   * advance (no identity runtime there).
   *
   * General users get the locked automatic profile ID (`YYYYMMDD.000001`). The
   * Discord OAuth app owner (constant discord id) may edit the ID.
   * Existing users keep their username (restore only saves the Discord avatar
   * before unlocking).
   */
  const submitIdentity = (
    kind: 'create' | 'unlock',
    options: {
      prepareProfile?: () =>
        | SavedProfileIdentity
        | null
        | void
        | Promise<SavedProfileIdentity | null | void>;
      handle?: string;
      /** New-account general path: resolve the automatic ID from the authorId. */
      autoHandle?: boolean;
    } = {},
  ) => {
    if (!identityRuntimeAvailable()) return false;
    // A second press while the first is still in flight is a duplicate submit,
    // NOT the browser mock path: returning false here would fall through to
    // `finishMockSubmit()` and navigate Home without unlocking (Home then
    // bounces straight back to onboarding).
    if (identityPendingRef.current) return true;
    identityPendingRef.current = true;
    let resolvedAuthorId: string | null = null;
    void (async () => {
      try {
        if (kind === 'create') {
          const handle = options.handle ?? '';
          // 1. Never create a new account over an existing identity.
          const existing = await fetchFreenetIdentityStatus();
          if (existing?.exists) {
            trace('identity', 'create_refused_identity_exists', {});
            setPassword('');
            clearErrors();
            setMode('restore');
            setStep('restore');
            toast.error(t.identityExistsError, {
              id: 'onboarding-identity-exists-error',
              icon: <CircleAlert aria-hidden="true" />,
            });
            return;
          }
          // 2. Key material: a fresh identity for this device.
          const created = await createFreenetIdentity(password);
          resolvedAuthorId = created.authorId;
          if (resolvedAuthorId !== null) {
            bindLocalProfileAuthor(resolvedAuthorId);
            bindDiscordUserIdToAuthor(resolvedAuthorId);
          }
          // 3. Save the profile (name + ID + avatar). The automatic profile ID
          //    is derived from the authorId so two devices on the same day do
          //    not collide on YYYYMMDD.000001.
          const isAutoHandle =
            options.autoHandle === true || isAutoProfileId(handle);
          const finalHandle =
            isAutoHandle && resolvedAuthorId !== null
              ? reserveAutoProfileUsername(Date.now(), resolvedAuthorId)
              : handle;
          const saved = persistChosenName(finalHandle);
          if (saved === null) {
            setFieldError('nickname');
            setErrorKind('empty');
            return;
          }
          await persistDiscordAvatar();
          // Non-blocking: publish profile + encrypted identity backup keyed by
          // Discord id; failures stay queued for the Home retry pass.
          if (isTauri()) {
            const discordId =
              (resolvedAuthorId !== null
                ? readDiscordUserId(resolvedAuthorId)
                : null) ?? readDiscordUserId();
            // Explicit "continue without backup" must never overwrite a
            // possibly existing backup slot for that Discord account.
            beginOnboardingNakamaPublish(
              skipBackupPublishRef.current ? null : discordId,
            );
          }
        } else {
          await options.prepareProfile?.();
          const unlocked =
            pendingBackupBlob !== null
              ? await importFreenetIdentityBackup(pendingBackupBlob, password)
              : await unlockFreenetIdentity(password);
          resolvedAuthorId = unlocked.authorId;
          if (resolvedAuthorId !== null) {
            bindLocalProfileAuthor(resolvedAuthorId);
            bindDiscordUserIdToAuthor(resolvedAuthorId);
          }
          // Restore flow: fetch the latest name / @uid / avatar right away.
          try {
            await syncLocalProfileFromNakama({
              ...(resolvedAuthorId !== null ? { authorId: resolvedAuthorId } : {}),
              ignoreDirty: pendingBackupBlob !== null,
            });
          } catch {
            // Fail-soft: the identity itself is already restored.
          }
          if (pendingBackupBlob !== null) setPendingBackupBlob(null);
        }
        clearErrors();
        finishOnboarding();
      } catch {
        // No IPC detail in the toast (the password is never part of one).
        // An unlock is a password problem: turn the label red (the toast alone
        // was too easy to miss and the reader pressed again).
        if (kind === 'unlock') {
          setFieldError('password');
          setErrorKind('wrong');
        }
        toast.error(
          kind === 'create' ? t.identityCreateFailed : t.identityUnlockFailed,
          { id: 'onboarding-identity-error', icon: <CircleAlert aria-hidden="true" /> },
        );
      } finally {
        identityPendingRef.current = false;
      }
    })();
    return true;
  };

  /**
   * Persist the chosen display name AND the profile ID into the local profile.
   * The ID is saved at the same moment the identity's signed handle is pinned,
   * so both always carry the same `@ID`. Bio is left as it is — the dashboard
   * owns it.
   */
  const persistChosenName = (profileUsername: string): SavedProfileIdentity | null => {
    // The display name is required for a new account (empty and legacy
    // `Kitsune-XXXX` placeholders are refused, never silently replaced by the
    // username).
    const name = nickname.trim();
    if (isPlaceholderProfileName(name)) return null;
    const saved = setLocalProfileNameAndUsername(name, profileUsername);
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
      if (dictionaryProbeRef.current === null) startDictionaryProbe();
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
   * The handle a new account will hold: the locked automatic ID for general
   * users; the (canonicalised) typed username for the Discord OAuth app owner,
   * falling back to the automatic ID when left empty.
   */
  const effectiveAccountHandle = (): string => {
    const name = nickname.trim();
    if (isPlaceholderProfileName(name)) return '';
    if (!accountOwner) {
      return normalizeProfileUsername(username) || peekAutoProfileUsername();
    }
    const typed = normalizeProfileUsername(username);
    const raw = typed.length > 0 ? typed : peekAutoProfileUsername();
    const handle = canonicalizeHandle(raw);
    if (handle !== raw) {
      trace('handle', 'onboarding_handle_canonicalized', {
        source: typed.length > 0 ? 'username' : 'auto-id',
        raw,
        handle,
        truncated: raw.length > PROFILE_HANDLE_MAX_BYTES,
      });
    }
    return handle;
  };

  const submitAccount = () => {
    // The display name is required for a new account: an empty name (or a
    // legacy `Kitsune-XXXX` placeholder) must not create an identity or pin an
    // identity handle (it would leak as an author name).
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
    const handle = effectiveAccountHandle();
    if (submitIdentity('create', { handle, autoHandle: !accountOwner })) return;
    // No identity runtime (plain browser): save the mock profile with the
    // resolved profile ID and advance as before. The reservation happens only
    // here (submit), never just by visiting the account step.
    const savedHandle = accountOwner ? handle : reserveAutoProfileUsername();
    const saved = persistChosenName(savedHandle);
    if (saved === null) {
      setFieldError('nickname');
      setErrorKind('empty');
      return;
    }
    finishMockSubmit();
  };

  const submitRestore = () => {
    if (password.length === 0) {
      setFieldError('password');
      setErrorKind('empty');
      return;
    }
    // Restore saves ONLY the Discord avatar: `profile.name` and
    // `profile.username` belong to the existing profile and are never rewritten
    // by a returning sign-in.
    if (submitIdentity('unlock', { prepareProfile: persistDiscordAvatar })) return;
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
   * authorize URL (Intent on Android, `open::that` on desktop). The one
   * platform difference lives here: on Android the redirect reopens Entei and
   * the callback URL arrives as a plugin event, which this screen forwards to
   * `discord_oauth_callback` while `discord_oauth_start` is still awaiting.
   */
  const startDiscordSignIn = () => {
    // Warm the dictionary probe while the reader goes through Discord OAuth and
    // the password form. A probe already in flight or settled OK is kept as is;
    // a transient failure is retried once from this point.
    refreshDictionaryProbeIfNeeded();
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
        setAccountProcessing(false);
        const result = await enterByIdentityStatus(profile);
        if (result === 'mismatch') {
          toast.error(t.discordAccountMismatch, {
            id: 'onboarding-discord-binding-error',
            icon: <CircleAlert aria-hidden="true" />,
          });
          return;
        }
      } catch {
        // No IPC detail in the toast: the native error already reached the
        // trace journal (`onboarding/discord_oauth_failed`).
        toast.error(t.discordAuthFailed, {
          id: 'onboarding-discord-auth-error',
          icon: <CircleAlert aria-hidden="true" />,
        });
      } finally {
        setAccountProcessing(false);
        discordSignInRef.current = false;
        setDiscordPending(false);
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
                  readOnly={usernameLocked}
                  aria-readonly={usernameLocked}
                  data-locked={usernameLocked ? 'true' : undefined}
                  maxLength={PROFILE_HANDLE_MAX_BYTES}
                  autoComplete="username"
                  aria-invalid={usernameInvalid}
                  onChange={(e) => {
                    if (usernameLocked) return;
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
                {backupRetrying ? t.backupRetrying : t.backupRetry}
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
              <p
                className="entei-onboarding-terms"
                data-testid="onboarding-backup-continue-warning"
              >
                {t.backupContinueWarning}
              </p>
            </div>
          </section>
        )}

        {step === 'dictionary' && (
          <DictionarySetupStep
            copy={t}
            client={dictionaryClient}
            prefetchedProbe={dictionaryProbeRef.current}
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
                {restoreHandle.trim().length > 0 ? `@${restoreHandle}` : MOCK_HANDLE}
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
