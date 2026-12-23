/**
 * Freenet share size — the percentage of free storage Entei offers Freenet.
 * ---------------------------------------------------------------------------
 * Settings > Umum exposes this as a percentage. The value is stored as a plain
 * number string under a registered settings key, so the desktop hybrid store
 * mirrors it to the embedded SQLite `kv_store` (`settings:entei.freenet.share-pct.v1`),
 * where the Rust Freenet node reads it at startup (`src-tauri/src/freenet_node.rs`).
 *
 * Bounds (pinned on BOTH sides, TS and Rust):
 * - default 0.25 %
 * - minimum 0.1 % — values below it clamp back up, so the user cannot lock
 *   Freenet out of storage entirely
 * - maximum 100 % — sharing more than the free space is meaningless
 * ---------------------------------------------------------------------------
 */

/** localStorage key; the DB mirror prefixes `settings:`. */
export const FREENET_SHARE_PCT_STORAGE_KEY = 'entei.freenet.share-pct.v1';

/** Default share of free storage, in percent. */
export const FREENET_SHARE_PCT_DEFAULT = 0.25;

/** Lowest share the user may pick (below this the value clamps back up). */
export const FREENET_SHARE_PCT_MIN = 0.1;

/** Highest share the user may pick, in percent. */
export const FREENET_SHARE_PCT_MAX = 100;

/**
 * Clamp a raw percentage into the allowed range.
 *
 * Non-finite input falls back to the default rather than propagating `NaN`
 * into the store and the node's config.
 */
export function clampFreenetSharePct(value: number): number {
  if (!Number.isFinite(value)) return FREENET_SHARE_PCT_DEFAULT;
  return Math.min(FREENET_SHARE_PCT_MAX, Math.max(FREENET_SHARE_PCT_MIN, value));
}

/** Read the saved percentage; defaults when absent, invalid or unreadable. */
export function readFreenetSharePct(): number {
  try {
    const raw = window.localStorage.getItem(FREENET_SHARE_PCT_STORAGE_KEY);
    if (raw === null || raw.trim() === '') return FREENET_SHARE_PCT_DEFAULT;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) return FREENET_SHARE_PCT_DEFAULT;
    return clampFreenetSharePct(parsed);
  } catch {
    return FREENET_SHARE_PCT_DEFAULT;
  }
}

/**
 * Save the percentage (clamped) and return the value actually stored.
 *
 * `localStorage.setItem` is intercepted by the settings-store mirror on
 * desktop, so this one write also reaches SQLite.
 */
export function writeFreenetSharePct(value: number): number {
  const clamped = clampFreenetSharePct(value);
  try {
    window.localStorage.setItem(FREENET_SHARE_PCT_STORAGE_KEY, String(clamped));
  } catch {
    // Storage unavailable (private mode / quota): the in-memory state still
    // shows the clamped value, and the next read falls back to the default.
  }
  return clamped;
}
