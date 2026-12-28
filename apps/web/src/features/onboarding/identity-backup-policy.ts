/**
 * Identity backup local-only policy.
 * ---------------------------------------------------------------------------
 * When the fresh-device backup probe cannot confirm the backup (offline /
 * timeout) and the reader explicitly chooses "continue without a backup", this
 * device must stay LOCAL-ONLY for that identity / Discord account: even if the
 * node comes online later, it must never GET/PUT/UPDATE another owner's backup
 * slot under the same Discord id. The block is keyed by the confirmed `authorId`
 * and by the Discord id (`discord:<id>`) so it also survives the window before
 * the identity is created.
 *
 * `foreign-owner` publish outcomes set the same block so a retry can never keep
 * attempting to overwrite a backup slot held by someone else.
 */

export const LOCAL_ONLY_BACKUP_STORAGE_KEY = 'entei.identity-backup.local-only.v1';

function readBlockedKeys(): string[] {
  try {
    const raw = localStorage.getItem(LOCAL_ONLY_BACKUP_STORAGE_KEY);
    if (raw === null) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((value): value is string => typeof value === 'string' && value.length > 0);
  } catch {
    return [];
  }
}

function writeBlockedKeys(keys: readonly string[]): void {
  try {
    const unique = [...new Set(keys)];
    if (unique.length === 0) {
      localStorage.removeItem(LOCAL_ONLY_BACKUP_STORAGE_KEY);
      return;
    }
    localStorage.setItem(LOCAL_ONLY_BACKUP_STORAGE_KEY, JSON.stringify(unique));
  } catch {
    // Storage unavailable: the in-memory flow continues; only the persistence is lost.
  }
}

function blockedKeysFor(input: { authorId?: string | null; discordId?: string | null }): string[] {
  const keys: string[] = [];
  if (typeof input.authorId === 'string' && input.authorId.trim().length > 0) {
    keys.push(input.authorId.trim());
  }
  if (typeof input.discordId === 'string' && input.discordId.trim().length > 0) {
    keys.push(`discord:${input.discordId.trim()}`);
  }
  return keys;
}

/** Mark this identity / Discord account as local-only (never publish a backup). */
export function markLocalOnlyBackupBlocked(input: {
  authorId?: string | null;
  discordId?: string | null;
}): void {
  const keys = blockedKeysFor(input);
  if (keys.length === 0) return;
  writeBlockedKeys([...readBlockedKeys(), ...keys]);
}

/** True when backup publishing must be skipped for this identity / Discord account. */
export function isLocalOnlyBackupBlocked(input: {
  authorId?: string | null;
  discordId?: string | null;
}): boolean {
  const keys = blockedKeysFor(input);
  if (keys.length === 0) return false;
  const blocked = readBlockedKeys();
  return keys.some((key) => blocked.includes(key));
}
