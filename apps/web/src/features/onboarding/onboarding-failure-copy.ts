/**
 * Onboarding failure-state copy (backup probe failure, profile sync failure).
 * Kept next to the onboarding feature because these strings are only used by
 * `OnboardingApp` and are not part of the shared `@i18n` dictionaries.
 */
import type { Locale } from '@i18n/types';

export interface OnboardingFailureCopy {
  /** The Discord-keyed backup could not be checked (offline / timeout). */
  backupCheckFailed: string;
  /** Retry the backup probe. */
  retry: string;
  /** In-flight retry label. */
  retrying: string;
  /** Continue to the new-account form without a backup lookup. */
  continueWithoutBackup: string;
  /** The account profile could not be mirrored after unlock/restore. */
  profileSyncFailed: string;
}

const COPY: Record<Locale, OnboardingFailureCopy> = {
  ja: {
    backupCheckFailed:
      'アカウントのバックアップを確認できませんでした。接続を確認してもう一度お試しください。',
    retry: 'もう一度試す',
    retrying: '確認中…',
    continueWithoutBackup: 'バックアップなしで新規作成に進む',
    profileSyncFailed:
      'アカウント情報を取得できませんでした。接続を確認してもう一度お試しください。',
  },
  en: {
    backupCheckFailed:
      'Could not check your account backup. Check your connection and try again.',
    retry: 'Try again',
    retrying: 'Checking…',
    continueWithoutBackup: 'Continue without a backup',
    profileSyncFailed:
      'Could not load your account profile. Check your connection and try again.',
  },
  id: {
    backupCheckFailed:
      'Tidak dapat memeriksa cadangan akun. Periksa koneksi lalu coba lagi.',
    retry: 'Coba lagi',
    retrying: 'Memeriksa…',
    continueWithoutBackup: 'Lanjut tanpa cadangan',
    profileSyncFailed:
      'Tidak dapat memuat profil akun. Periksa koneksi lalu coba lagi.',
  },
};

export function onboardingFailureCopy(locale: Locale): OnboardingFailureCopy {
  return COPY[locale] ?? COPY.id;
}
