'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowDownFromLine,
  ChevronDown,
  History,
  ImageUp,
  Save,
  SquarePen,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/player/ui/button';
import { ButtonGroup } from '@/components/player/ui/button-group';
import { Input } from '@/components/player/ui/input';
import {
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from '@/components/player/ui/tabs';
import TrackerDashboard from '@/components/player/TrackerDashboard';
import {
  getAllWatchHistory,
  type WatchHistoryRecord,
} from '@/features/player/watch-history';
import {
  getWatchSessionsForMedia,
  type WatchSessionRecord,
} from '@/features/player/watch-sessions';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/player/ui/dialog';
import {
  PROFILE_AVATAR_MAX_BYTES,
  PROFILE_BIO_MAX_LENGTH,
  getProfileAvatarDataUrlBytes,
  hasUnpublishedLocalProfileChanges,
  loadLocalProfile,
  localAvatarEditedAt,
  markLocalProfileDirty,
  normalizeProfileUsername,
  readLocalProfile,
  restoreLocalProfile,
  setLocalProfileAvatar,
  setLocalProfileBio,
  setLocalProfileNameAndUsername,
  truncateProfileBio,
  type LocalProfile,
} from '@/features/player/profile/profile-store';
import {
  hydrateLocalProfileFromFreenet,
  loadFeedProfiles,
  publishLocalProfileToFreenet,
  readOwnSharedAvatar,
} from '@/features/timeline/freenet-profile-runtime';
import {
  normalizeProfileDisplay,
  postDisplay,
  type ProfileDisplay,
} from '@/features/timeline/freenet-profile';
import { renameFreenetHandle } from '@/features/timeline/freenet-handle-runtime';
import { fetchFreenetIdentityStatus } from '@/features/timeline/freenet-identity';
import { FREENET_HANDLE_MAX_BYTES, handleIsCanonical } from '@/features/timeline/freenet-handle';
import { isOwnerDiscordUserId, readDiscordUserId } from '@/features/onboarding/discord-user-id';
import {
  shareLocalAvatar,
  sharedAvatarForPublish,
  type AvatarShareResult,
} from '@/features/timeline/freenet-avatar';
import {
  LOCALE_CHANGE_EVENT,
  type LocaleChangeDetail,
} from '@i18n/locale-events';
import { trace, traceError } from '@/features/trace/trace-logger';
import { getDictionary } from '@i18n/index';
import type { Dictionary, Locale } from '@i18n/types';

const PROFILE_AVATAR_SIZE = 256;

function getInitialLocale(): Locale {
  const lang = document.documentElement.lang;
  if (lang === 'ja' || lang === 'en') return lang;
  return 'id';
}

function processProfileAvatar(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    if (!file.type.startsWith('image/')) {
      reject(new Error('not-an-image'));
      return;
    }

    const objectUrl = URL.createObjectURL(file);
    const image = new Image();
    image.onload = () => {
      URL.revokeObjectURL(objectUrl);
      const sourceSize = Math.min(image.naturalWidth, image.naturalHeight);
      if (sourceSize === 0) {
        reject(new Error('invalid-image'));
        return;
      }

      const canvas = document.createElement('canvas');
      canvas.width = PROFILE_AVATAR_SIZE;
      canvas.height = PROFILE_AVATAR_SIZE;
      const context = canvas.getContext('2d');
      if (context === null) {
        reject(new Error('canvas-unavailable'));
        return;
      }

      const sourceX = (image.naturalWidth - sourceSize) / 2;
      const sourceY = (image.naturalHeight - sourceSize) / 2;
      context.drawImage(
        image,
        sourceX,
        sourceY,
        sourceSize,
        sourceSize,
        0,
        0,
        PROFILE_AVATAR_SIZE,
        PROFILE_AVATAR_SIZE,
      );
      resolve(canvas.toDataURL('image/webp', 0.85));
    };
    image.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      reject(new Error('invalid-image'));
    };
    image.src = objectUrl;
  });
}

function ProfileAvatar({
  profile,
  t,
  isEditing,
  onAvatarChange,
}: {
  profile: LocalProfile;
  t: Dictionary['profile'];
  isEditing: boolean;
  onAvatarChange: (file: File) => Promise<void>;
}) {
  const fileInputRef = useRef<HTMLInputElement>(null);

  const openFilePicker = () => fileInputRef.current?.click();
  const handleFileChange = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (file !== undefined) await onAvatarChange(file);
  };

  return (
    <div className="entei-profile-avatar-frame">
      <img
        className="entei-profile-avatar"
        src={profile.avatar}
        alt={t.avatarAlt}
      />
      {isEditing && (
        <>
          <button
            type="button"
            className="entei-profile-avatar-overlay"
            onClick={openFilePicker}
            aria-label={t.changeAvatar}
          >
            <ImageUp aria-hidden="true" />
          </button>
          <input
            ref={fileInputRef}
            className="entei-profile-file-input"
            type="file"
            accept="image/*"
            onChange={handleFileChange}
            aria-label={t.changeAvatar}
          />
        </>
      )}
    </div>
  );
}

function ProfileHeader({
  profile,
  display,
  ownAuthorId,
  t,
  onProfileChange,
  onProfilePublished,
}: {
  profile: LocalProfile;
  /** Resolved author display (the same `resolveAuthor`/`postDisplay` rule the feed uses). */
  display: ProfileDisplay;
  /** This device's unlocked identity id (sign guard for a handle rename). */
  ownAuthorId: string | null;
  t: Dictionary['profile'];
  onProfileChange: (profile: LocalProfile) => void;
  /** Called only after the profile contract publish actually landed. */
  onProfilePublished: () => void;
}) {
  const [isEditing, setIsEditing] = useState(false);
  const [owner] = useState<boolean>(() => isOwnerDiscordUserId(readDiscordUserId()));
  const [nameDraft, setNameDraft] = useState(profile.name);
  const [usernameDraft, setUsernameDraft] = useState(profile.username);
  const [usernameError, setUsernameError] = useState<
    'empty' | 'invalid' | 'taken' | 'renameFailed' | null
  >(null);
  const [saving, setSaving] = useState(false);
  const [bioDraft, setBioDraft] = useState(profile.bio);
  const [avatarDraft, setAvatarDraft] = useState(profile.avatar);
  // Snapshot taken when editing starts: cancelling restores it (and the dirty
  // marker to its pre-edit value), so a cancelled avatar pick leaves no stray
  // unpublished state behind.
  const editSnapshotRef = useRef<{
    profile: LocalProfile;
    dirty: boolean;
    avatarEditedAt: number;
  } | null>(null);
  // The data URL this session last shared successfully, so a later failed
  // re-encode can publish it back instead of deleting the picture (review Q1).
  const sharedAvatarRef = useRef<string | null>(null);

  useEffect(() => {
    if (!isEditing) {
      setNameDraft(profile.name);
      setUsernameDraft(profile.username);
      setUsernameError(null);
      setBioDraft(profile.bio);
      setAvatarDraft(profile.avatar);
    }
  }, [isEditing, profile]);

  const startEditing = () => {
    setNameDraft(profile.name);
    setUsernameDraft(profile.username);
    setUsernameError(null);
    setBioDraft(profile.bio);
    setAvatarDraft(profile.avatar);
    editSnapshotRef.current = {
      profile: readLocalProfile(),
      dirty: hasUnpublishedLocalProfileChanges(),
      avatarEditedAt: localAvatarEditedAt(),
    };
    setIsEditing(true);
  };

  const closeEditing = () => {
    const snapshot = editSnapshotRef.current;
    editSnapshotRef.current = null;
    let next = readLocalProfile();
    if (snapshot !== null) {
      // Cancel: roll back any avatar pick (written to the local store as soon as
      // it was chosen) and restore the pre-edit dirty marker.
      const restored = restoreLocalProfile(snapshot.profile, {
        dirty: snapshot.dirty,
        avatarEditedAt: snapshot.avatarEditedAt,
      });
      if (restored !== null) next = restored;
    }
    setIsEditing(false);
    onProfileChange(next);
  };

  /**
   * Save the profile (display name / bio / avatar, and the username only for
   * the Discord OAuth app owner).
   *
   * General users: the username input is locked to the profile contract's
   * handle (or the automatic profile ID) — no handle contract read or claim
   * runs. Owner: the old editable-handle flow — canonical validation,
   * ownership pre-check, claim (`taken` refuses the save). The profile
   * contract is the only handle source: the save publishes it.
   */
  const saveProfile = async () => {
    if (saving) return;
    setSaving(true);
    try {
      // The local `username` is the display cache of the profile contract's
      // handle (synced at hydration). The owner's draft is the rename.
      const baselineUsername = profile.username;
      let normalizedUsername = baselineUsername;
      let usernameChanged = false;
      if (owner) {
        normalizedUsername = normalizeProfileUsername(usernameDraft);
        if (normalizedUsername.length === 0) {
          setUsernameError('empty');
          return;
        }
        if (!handleIsCanonical(normalizedUsername)) {
          setUsernameError('invalid');
          return;
        }
        setUsernameError(null);
        usernameChanged = normalizedUsername !== baselineUsername;
      }
      if (owner && usernameChanged) {
        // Claim the NEW handle first and release the OLD one only after the
        // claim lands (`renameFreenetHandle`). A taken/failed claim keeps the
        // old handle and never reaches the profile publish below.
        const authorId =
          ownAuthorId ?? (await fetchFreenetIdentityStatus())?.authorId ?? null;
        try {
          const outcome = await renameFreenetHandle(
            baselineUsername,
            normalizedUsername,
            authorId,
          );
          if (outcome.status === 'taken') {
            setUsernameError('taken');
            return;
          }
          if (outcome.status !== 'renamed') {
            trace('profile', 'username_rename_failed', {
              reason: outcome.reason,
              ...(outcome.claimedHandle !== undefined
                ? { claimedHandle: outcome.claimedHandle }
                : {}),
            });
            setUsernameError('renameFailed');
            return;
          }
          trace('profile', 'username_renamed', {});
        } catch (error) {
          trace('profile', 'username_rename_failed', {
            error: error instanceof Error ? error.message : String(error),
          });
          setUsernameError('renameFailed');
          return;
        }
      }
      const namedProfile = setLocalProfileNameAndUsername(
        nameDraft,
        normalizedUsername,
      );
      const savedProfile = setLocalProfileBio(truncateProfileBio(bioDraft));
      const next = {
        ...savedProfile,
        name: namedProfile.name,
        username: namedProfile.username,
        avatar: avatarDraft || namedProfile.avatar,
      };
      onProfileChange(next);
      setIsEditing(false);
      void shareProfile(next);
    } finally {
      setSaving(false);
    }
  };

  /**
   * Share the saved profile on Freenet (docs §10.5 + §10.7 ③).
   *
   * The picture is re-encoded into the contract's 64 KiB budget first
   * (`shareLocalAvatar`), because the local profile allows 200 KiB. Three
   * outcomes, and none of them can lose the user's local picture:
   *
   * - **shared** → publish the re-encoded data URL.
   * - **failed** → publish the picture that was shared BEFORE, and tell the user
   *   in a toast. A failed re-encode is not a request to delete the avatar, and
   *   the contract is last-write-wins: publishing an empty avatar would destroy
   *   the old one everywhere with no way back (review Q1).
   * - **bundled** → publish without a picture (a bundled `/avatars/N.webp` path
   *   holds no bytes) and stay silent: nothing failed (review Q2).
   *
   * Every failure is contained here: `shareLocalAvatar` runs the browser's own
   * canvas encoder, and a rejected `toBlob` / detached bitmap / `drawImage`
   * failure must cost the PICTURE, never the profile save (review MED 1).
   *
   * Rust signs and the web layer sends; every other outcome (no identity, locked
   * identity, unreachable node) is a silent trace entry, exactly like a timeline
   * post that stays local.
   */
  const shareProfile = async (next: LocalProfile) => {
    let shared: AvatarShareResult;
    try {
      shared = await shareLocalAvatar(next.avatar);
    } catch (error) {
      trace('profile', 'freenet_avatar_share_threw', {
        error: error instanceof Error ? error.message : String(error),
      });
      shared = { kind: 'failed', reason: 'decode' };
    }
    // The previously shared picture, so `failed` keeps it instead of wiping it.
    // In-session the ref already knows it; otherwise it is read back from the
    // cache row this identity published (one IPC, on the failure path only).
    const previous =
      shared.kind === 'failed'
        ? (sharedAvatarRef.current ?? (await readOwnSharedAvatar()))
        : null;
    const plan = sharedAvatarForPublish(shared, previous);
    if (shared.kind === 'shared') sharedAvatarRef.current = shared.dataUrl;
    trace('profile', 'freenet_avatar_share', {
      kind: shared.kind,
      ...(shared.kind === 'shared' ? { edge: shared.edge, bytes: shared.bytes } : {}),
      ...(shared.kind === 'failed' ? { kept: plan.publish.length > 0 } : {}),
    });
    // Toast only (rule #2445: a dialog carries no inline error text).
    if (plan.report) toast.error(t.avatarShareFailed);
    try {
      const outcome = await publishLocalProfileToFreenet(next, plan.publish);
      // Only a landed publish may re-resolve the contract display: while the
      // publish is skipped/failed the local save stays the displayed value.
      if (outcome === 'published') onProfilePublished();
    } catch {
      // Publishing is best effort; `publishLocalProfileToFreenet` traces.
    }
  };

  const updateBio = (value: string) => {
    setBioDraft(truncateProfileBio(value));
  };

  const updateAvatar = async (file: File) => {
    try {
      const dataUrl = await processProfileAvatar(file);
      if (getProfileAvatarDataUrlBytes(dataUrl) > PROFILE_AVATAR_MAX_BYTES) {
        throw new Error('avatar-too-large');
      }
      const next = setLocalProfileAvatar(dataUrl);
      markLocalProfileDirty();
      setAvatarDraft(next.avatar);
      onProfileChange(next);
    } catch (error) {
      const message =
        error instanceof Error && error.message === 'avatar-too-large'
          ? t.avatarUploadTooLarge
          : t.avatarUploadError;
      // Toast only: a page-level inline error would duplicate it (rule #2445).
      toast.error(message);
    }
  };

  return (
    <section className="entei-profile-header" aria-labelledby="profile-title">
      <div className="entei-profile-identity">
        <ProfileAvatar
          profile={{ ...profile, avatar: avatarDraft }}
          t={t}
          isEditing={isEditing}
          onAvatarChange={updateAvatar}
        />

        <div className="entei-profile-fields">
          {isEditing ? (
            <>
              <div className="entei-profile-field">
                <div className="entei-profile-name-controls">
                  <Input
                    id="profile-name"
                    value={nameDraft}
                    onChange={(event) => setNameDraft(event.target.value)}
                    aria-label={t.nameLabel}
                  />
                  <ButtonGroup className="entei-profile-edit-actions">
                    <Button
                      type="button"
                      variant="secondary"
                      className="entei-profile-solid-btn"
                      onClick={saveProfile}
                      disabled={saving}
                      aria-busy={saving}
                    >
                      <Save aria-hidden="true" />
                      {t.saveProfile}
                    </Button>
                    <Button
                      type="button"
                      variant="destructive"
                      size="icon"
                      onClick={closeEditing}
                      disabled={saving}
                      aria-label={t.closeEdit}
                      title={t.closeEdit}
                    >
                      <X aria-hidden="true" />
                    </Button>
                  </ButtonGroup>
                </div>
              </div>
              <div className="entei-profile-field">
                <label className="entei-profile-label" htmlFor="profile-username">
                  {t.usernameLabel}
                </label>
                <div className="entei-profile-username-row">
                  <span className="entei-profile-username-prefix" aria-hidden="true">
                    @
                  </span>
                  <Input
                    id="profile-username"
                    value={owner ? usernameDraft : display.handle.replace(/^@/, '') || profile.username}
                    readOnly={!owner}
                    aria-readonly={!owner}
                    data-locked={!owner ? 'true' : undefined}
                    maxLength={FREENET_HANDLE_MAX_BYTES}
                    autoComplete="username"
                    aria-invalid={owner && usernameError !== null}
                    aria-describedby={
                      owner && usernameError !== null
                        ? 'profile-username-help profile-username-error'
                        : 'profile-username-help'
                    }
                    onChange={(event) => {
                      if (!owner) return;
                      setUsernameDraft(event.target.value);
                      if (usernameError !== null) setUsernameError(null);
                    }}
                  />
                </div>
                <span id="profile-username-help" className="entei-profile-help">
                  {owner ? t.usernameHelp : t.usernameReadonlyHelp}
                </span>
                {owner && usernameError !== null && (
                  <p
                    id="profile-username-error"
                    className="entei-profile-field-error"
                    role="alert"
                  >
                    {usernameError === 'empty'
                      ? t.usernameErrorEmpty
                      : usernameError === 'invalid'
                        ? t.usernameErrorInvalid
                        : usernameError === 'taken'
                          ? t.usernameErrorTaken
                          : t.usernameErrorRenameFailed}
                  </p>
                )}
              </div>
            </>
          ) : (
            <div className="entei-profile-view">
              <div className="entei-profile-view-header">
                <h1 id="profile-title" className="entei-profile-title">
                  {display.name}
                </h1>
                <Button
                  type="button"
                  variant="secondary"
                  className="entei-profile-solid-btn"
                  onClick={startEditing}
                >
                  <SquarePen aria-hidden="true" />
                  {t.editProfileShort}
                </Button>
              </div>
              <p className="entei-profile-handle">{display.handle}</p>
            </div>
          )}
        </div>
        {isEditing && (
          <div className="entei-profile-field entei-profile-bio-field">
            <textarea
              id="profile-bio"
              className="entei-profile-textarea"
              value={bioDraft}
              maxLength={PROFILE_BIO_MAX_LENGTH}
              onChange={(event) => updateBio(event.target.value)}
              aria-label={t.bioLabel}
              aria-describedby="profile-bio-count"
              rows={4}
            />
            <span id="profile-bio-count" className="entei-profile-counter" aria-live="polite">
              {t.bioCount(bioDraft.length)}
            </span>
          </div>
        )}
        {!isEditing && profile.bio !== '' && (
          <p className="entei-profile-bio">{profile.bio}</p>
        )}
      </div>
    </section>
  );
}

function formatWatchedAt(timestamp: number, locale: Locale): string {
  return new Intl.DateTimeFormat(locale, {
    dateStyle: 'medium',
  }).format(new Date(timestamp));
}

function formatWatchDuration(milliseconds: number, t: Dictionary['profile']): string {
  const totalSeconds = Math.max(0, Math.round(milliseconds / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  return t.watchDuration(hours, minutes, seconds);
}

function WatchSessionDrawer({
  record,
  locale,
  t,
  open,
  onOpenChange,
}: {
  record: WatchHistoryRecord | null;
  locale: Locale;
  t: Dictionary['profile'];
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const [sessions, setSessions] = useState<WatchSessionRecord[] | null>(null);
  const [expandedSessionId, setExpandedSessionId] = useState<string | null>(null);

  useEffect(() => {
    if (!open || !record) return;
    let active = true;
    setSessions(null);
    setExpandedSessionId(null);
    void getWatchSessionsForMedia(record.mediaId).then((next) => {
      if (active) setSessions(next);
    });
    return () => {
      active = false;
    };
  }, [open, record]);

  const displayTitle =
    record && locale === 'ja' && record.titleNative
      ? record.titleNative
      : record?.title ?? '';
  const totalWatchMs = sessions?.reduce((total, session) => total + session.watchMs, 0) ?? 0;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="entei-profile-watch-sessions-drawer"
        closeLabel={t.watchSessionClose}
      >
        <DialogHeader>
          <DialogTitle>{t.watchSessionsTitle}</DialogTitle>
          <DialogDescription>
            {displayTitle}
            {sessions !== null && (
              <span className="entei-profile-watch-sessions-summary">
                {t.watchSessionsSummary(
                  sessions.length,
                  formatWatchDuration(totalWatchMs, t),
                )}
              </span>
            )}
          </DialogDescription>
        </DialogHeader>
        {sessions === null ? (
          <p className="entei-profile-watch-sessions-status" role="status" aria-busy="true">
            {t.watchSessionsLoading}
          </p>
        ) : sessions.length === 0 ? (
          <p className="entei-profile-watch-sessions-status">{t.watchSessionsEmpty}</p>
        ) : (
          <ol className="entei-profile-watch-session-list">
            {sessions.map((session) => {
              const expanded = expandedSessionId === session.sessionId;
              return (
                <li key={session.sessionId} className="entei-profile-watch-session">
                  <button
                    type="button"
                    className="entei-profile-watch-session-trigger"
                    aria-expanded={expanded}
                    onClick={() =>
                      setExpandedSessionId(expanded ? null : session.sessionId)
                    }
                  >
                    <span>
                      <span className="entei-profile-watch-session-date">
                        {t.watchSessionDate(formatWatchedAt(session.startedAt, locale))}
                      </span>
                      <span className="entei-profile-watch-session-meta">
                        {t.watchSessionDuration(formatWatchDuration(session.watchMs, t))}
                        {' · '}
                        {t.watchSessionEpisode(session.episode)}
                      </span>
                    </span>
                    <ChevronDown
                      size={18}
                      aria-hidden="true"
                      className={expanded ? 'entei-profile-watch-session-chevron--open' : ''}
                    />
                  </button>
                  {expanded && (
                    <div className="entei-profile-watch-session-details">
                      <h3>{t.watchSessionSentences}</h3>
                      {session.minedSentences.length === 0 ? (
                        <p>{t.watchSessionSentencesEmpty}</p>
                      ) : (
                        <ul>
                          {session.minedSentences.map((sentence, index) => (
                            <li key={`${session.sessionId}-${index}`}>{sentence}</li>
                          ))}
                        </ul>
                      )}
                    </div>
                  )}
                </li>
              );
            })}
          </ol>
        )}
      </DialogContent>
    </Dialog>
  );
}

function HistoryCard({
  record,
  locale,
  t,
  onClick,
}: {
  record: WatchHistoryRecord;
  locale: Locale;
  t: Dictionary['profile'];
  onClick: () => void;
}) {
  const [posterFailed, setPosterFailed] = useState(false);
  const posterSrc =
    record.posterStatus === 'ready' ? (record.posterUrl ?? undefined) : undefined;
  const showPoster = posterSrc !== undefined && !posterFailed;
  const displayTitle =
    locale === 'ja' && record.titleNative ? record.titleNative : record.title;
  const letter = displayTitle.trim().slice(0, 1).toUpperCase() || '？';
  const posterClassName =
    record.source === 'youtube'
      ? 'entei-profile-history-poster entei-profile-history-poster--youtube'
      : record.source === 'audio'
        ? 'entei-profile-history-poster entei-profile-history-poster--audio'
        : 'entei-profile-history-poster';

  return (
    <button
      type="button"
      className="entei-profile-history-card"
      onClick={onClick}
    >
      <div className={posterClassName} aria-hidden={showPoster}>
        {showPoster && posterSrc !== undefined ? (
          <img
            src={posterSrc}
            alt=""
            loading="lazy"
            decoding="async"
            onError={() => setPosterFailed(true)}
          />
        ) : (
          <span className="entei-profile-history-letter">{letter}</span>
        )}
      </div>
      <div className="entei-profile-history-card-body">
        <h3 title={displayTitle}>{displayTitle}</h3>
        <p>{t.contentHistoryEpisode(record.episode)}</p>
        <p>{t.contentHistoryWatchedAt(formatWatchedAt(record.watchedAt, locale))}</p>
      </div>
    </button>
  );
}

function isMobileHistoryLayout(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(max-width: 767px)').matches
  );
}

function HistorySection({
  records,
  locale,
  t,
  source,
  heading,
  onHistoryCardClick,
  desktopInitialCount,
  mobileInitialCount,
}: {
  records: WatchHistoryRecord[];
  locale: Locale;
  t: Dictionary['profile'];
  source: WatchHistoryRecord['source'];
  heading: string;
  onHistoryCardClick: (record: WatchHistoryRecord) => void;
  desktopInitialCount: number;
  mobileInitialCount: number;
}) {
  const [isMobile, setIsMobile] = useState(isMobileHistoryLayout);
  const [page, setPage] = useState(1);

  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return;
    const mediaQuery = window.matchMedia('(max-width: 767px)');
    const handleChange = (event: MediaQueryListEvent) =>
      setIsMobile(event.matches);
    mediaQuery.addEventListener('change', handleChange);
    return () => mediaQuery.removeEventListener('change', handleChange);
  }, []);

  const initialCount = isMobile ? mobileInitialCount : desktopInitialCount;
  const visibleCount = initialCount + (page - 1) * initialCount;
  const visibleRecords = records.slice(0, visibleCount);
  const hasMore = visibleRecords.length < records.length;
  const headingId = `profile-history-${source}-heading`;

  return (
    <section className="entei-profile-history-section" aria-labelledby={headingId}>
      <div className="entei-profile-history-section-header">
        <h2 id={headingId}>{heading}</h2>
        <span>{records.length}</span>
      </div>
      {records.length === 0 ? (
        <p className="entei-profile-history-section-empty">
          {t.contentHistorySectionEmpty}
        </p>
      ) : (
        <>
          <div
            className={`entei-profile-history-grid${source === 'youtube' ? ' entei-profile-history-grid--youtube' : source === 'audio' ? ' entei-profile-history-grid--audio' : ''}`}
          >
            {visibleRecords.map((record) => (
              <HistoryCard
                key={record.mediaId}
                record={record}
                locale={locale}
                t={t}
                onClick={() => onHistoryCardClick(record)}
              />
            ))}
          </div>
          {hasMore && (
            <Button
              type="button"
              variant="secondary"
              className="entei-profile-history-load-more entei-profile-solid-btn"
              onClick={() => {
                setPage((current) => current + 1);
                trace('profile', 'history_load_more', {
                  source,
                  shown: visibleRecords.length,
                  total: records.length,
                });
              }}
            >
              <ArrowDownFromLine aria-hidden="true" />
              {t.contentHistoryLoadMore}
            </Button>
          )}
        </>
      )}
    </section>
  );
}

function ContentHistoryGrid({
  locale,
  t,
  onHistoryCardClick,
}: {
  locale: Locale;
  t: Dictionary['profile'];
  onHistoryCardClick: (record: WatchHistoryRecord) => void;
}) {
  const [records, setRecords] = useState<WatchHistoryRecord[] | null>(null);

  useEffect(() => {
    let active = true;
    trace('profile', 'history_load_start', {});
    void getAllWatchHistory().then(
      (next) => {
        if (!active) return;
        setRecords(next);
        trace('profile', 'history_load_complete', {
          total: next.length,
          local: next.filter((record) => record.source === 'local').length,
          youtube: next.filter((record) => record.source === 'youtube').length,
          audio: next.filter((record) => record.source === 'audio').length,
        });
      },
      (error: unknown) => {
        if (!active) return;
        traceError('profile', 'history_load_failed', error);
      },
    );
    return () => {
      active = false;
    };
  }, []);

  if (records === null) {
    return (
      <div className="entei-profile-empty-state" role="status" aria-busy="true">
        <History size={40} aria-hidden="true" />
        <p>{t.contentHistoryLoading}</p>
      </div>
    );
  }

  if (records.length === 0) {
    return (
      <div className="entei-profile-empty-state" data-testid="profile-content-history-empty">
        <History size={40} aria-hidden="true" />
        <h2>{t.contentHistoryEmptyTitle}</h2>
        <p>{t.contentHistoryEmptyDesc}</p>
      </div>
    );
  }

  const localRecords = records.filter((record) => record.source === 'local');
  const youtubeRecords = records.filter((record) => record.source === 'youtube');
  const audioRecords = records.filter((record) => record.source === 'audio');
  return (
    <div data-testid="profile-content-history-grid">
      <HistorySection
        records={localRecords}
        locale={locale}
        t={t}
        source="local"
        heading={t.contentHistoryLocalSection}
        onHistoryCardClick={onHistoryCardClick}
        desktopInitialCount={15}
        mobileInitialCount={6}
      />
      <HistorySection
        records={youtubeRecords}
        locale={locale}
        t={t}
        source="youtube"
        heading={t.contentHistoryYouTubeSection}
        onHistoryCardClick={onHistoryCardClick}
        desktopInitialCount={6}
        mobileInitialCount={6}
      />
      <HistorySection
        records={audioRecords}
        locale={locale}
        t={t}
        source="audio"
        heading={t.contentHistoryListeningSection}
        onHistoryCardClick={onHistoryCardClick}
        desktopInitialCount={15}
        mobileInitialCount={6}
      />
    </div>
  );
}

export default function ProfileDashboard() {
  const [locale, setLocale] = useState<Locale>(getInitialLocale);
  const [profile, setProfile] = useState<LocalProfile>(() => readLocalProfile());
  // Own author id + the profile contract's resolved display (the same
  // `postDisplay`/`resolveAuthor` rule the feed cards use).
  const [ownAuthorId, setOwnAuthorId] = useState<string | null>(null);
  const [ownContractDisplay, setOwnContractDisplay] = useState<ProfileDisplay | null>(null);
  const [selectedHistoryRecord, setSelectedHistoryRecord] =
    useState<WatchHistoryRecord | null>(null);

  // Sequence token for the own contract-display resolution: a late answer from
  // an earlier request (or from before a local save) is dropped instead of
  // overwriting the current display.
  const displayRequestSeqRef = useRef(0);

  const resolveContractDisplay = useCallback(async (authorId: string) => {
    const seq = displayRequestSeqRef.current + 1;
    displayRequestSeqRef.current = seq;
    try {
      const resolved = await loadFeedProfiles([authorId]);
      if (displayRequestSeqRef.current !== seq) return;
      setOwnContractDisplay(resolved.get(authorId) ?? null);
    } catch {
      // Keep the current display on a failed read.
    }
  }, []);

  // Desktop: prefer the SQLite-backed profile row on mount. The synchronous
  // initializer above reads the localStorage cache so the first paint is
  // instant; this hydration then reconciles to the profile contract value
  // (the single source of truth for display name / @handle). The local
  // username is only a cache and is synced from the contract handle here.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const hydrated = await loadLocalProfile();
      if (!cancelled) setProfile(hydrated);
      try {
        const status = await fetchFreenetIdentityStatus();
        const authorId = status?.authorId ?? null;
        if (cancelled) return;
        setOwnAuthorId(authorId);
        if (authorId === null) return;
        await hydrateLocalProfileFromFreenet(authorId);
        if (cancelled) return;
        setProfile(readLocalProfile());
        await resolveContractDisplay(authorId);
      } catch {
        // Identity/profile unavailable: keep the local cache as it is.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [resolveContractDisplay]);

  // A local save is reflected optimistically (the freshly saved values are the
  // displayed ones) and invalidates any in-flight contract resolution; the
  // contract display is re-resolved only once a publish actually landed
  // (`onProfilePublished`), because before that the contract cache still holds
  // the previous row.
  const handleProfileChange = useCallback((next: LocalProfile) => {
    displayRequestSeqRef.current += 1;
    setProfile(next);
    setOwnContractDisplay(
      normalizeProfileDisplay(
        next.name,
        next.username.length > 0 ? `@${next.username}` : '',
      ),
    );
  }, []);

  const handleProfilePublished = useCallback(() => {
    if (ownAuthorId === null) return;
    void resolveContractDisplay(ownAuthorId);
  }, [ownAuthorId, resolveContractDisplay]);

  useEffect(() => {
    const handler = (event: Event) => {
      const detail = (event as CustomEvent<LocaleChangeDetail>).detail;
      if (detail?.locale) setLocale(detail.locale);
    };
    window.addEventListener(LOCALE_CHANGE_EVENT, handler);
    return () => window.removeEventListener(LOCALE_CHANGE_EVENT, handler);
  }, []);

  const t = getDictionary(locale).profile;
  // The SAME resolver the feed cards use: the profile contract's display wins,
  // otherwise the local cache (which is synced from the contract) normalised
  // through the same rule.
  const profiles = new Map<string, ProfileDisplay>();
  if (ownAuthorId !== null && ownContractDisplay !== null) {
    profiles.set(ownAuthorId, ownContractDisplay);
  }
  const display = postDisplay(
    {
      authorId: ownAuthorId,
      authorName: profile.name,
      authorHandle: profile.username.length > 0 ? `@${profile.username}` : '',
    },
    profiles,
  );

  return (
    <div className="entei-profile-root" data-testid="profile-dashboard">
      <ProfileHeader
        profile={profile}
        display={display}
        ownAuthorId={ownAuthorId}
        t={t}
        onProfileChange={handleProfileChange}
        onProfilePublished={handleProfilePublished}
      />

      <Tabs
        defaultValue="stats"
        className="entei-profile-tabs"
        onValueChange={(value) => trace('profile', 'tab_change', { tab: value })}
      >
        <TabsList className="entei-profile-tabs-list" aria-label={t.tabsLabel}>
          <TabsTrigger value="stats">{t.immersionStats}</TabsTrigger>
          <TabsTrigger value="history">{t.contentHistory}</TabsTrigger>
        </TabsList>
        <TabsContent value="stats" className="entei-profile-tab-content">
          <TrackerDashboard />
        </TabsContent>
        <TabsContent value="history" className="entei-profile-tab-content">
          <ContentHistoryGrid
            locale={locale}
            t={t}
            onHistoryCardClick={(record) => {
              trace('profile', 'history_card_open', {
                mediaId: record.mediaId,
                source: record.source,
                title: record.title,
              });
              setSelectedHistoryRecord(record);
            }}
          />
        </TabsContent>
      </Tabs>
      <WatchSessionDrawer
        record={selectedHistoryRecord}
        locale={locale}
        t={t}
        open={selectedHistoryRecord !== null}
        onOpenChange={(open) => {
          if (!open) setSelectedHistoryRecord(null);
        }}
      />
    </div>
  );
}
