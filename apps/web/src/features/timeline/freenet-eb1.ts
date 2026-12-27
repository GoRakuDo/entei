/**
 * Shared compressed-state-envelope helpers for the Entei Freenet contracts.
 * ---------------------------------------------------------------------------
 * Two stored-state encodings exist, both brotli-compressed (browsers have no
 * brotli decoder, so the raw stored bytes are handed to a Rust IPC decode
 * command `freenet_*_state_decode` which validates the bounds and returns JSON
 * text):
 * - `EB1`: `b"EB1"` + one brotli(JSON) stream — the non-timeline contracts
 *   (profile / person / handle / identity-backup / directory / board);
 * - `EB2`: `b"EB2"` + a block list of brotli(JSON) blocks — the daily timeline
 *   chunk contract (the contract never compresses; blocks are appended verbatim).
 * Legacy uncompressed JSON never starts with either magic, so it keeps parsing
 * locally without an IPC round-trip. `isEb1State` is EB1-only (non-timeline
 * contracts); `isEbCompressedState` matches BOTH magics (timeline chunks).
 */

import { invoke } from '@tauri-apps/api/core';
import { isTauri } from '@/features/player/tauri-bridge';

const textDecoder = new TextDecoder();
const textEncoder = new TextEncoder();

function hasMagic(
  bytes: number[] | Uint8Array | null | undefined,
  third: number,
): boolean {
  if (bytes === null || bytes === undefined || bytes.length < 3) return false;
  return (
    bytes[0] === 0x45 &&
    bytes[1] === 0x42 &&
    bytes[2] === third
  );
}

/** True for `EB1` (`b"EB1"` + brotli JSON; non-timeline contracts). */
export function isEb1State(
  bytes: number[] | Uint8Array | null | undefined,
): boolean {
  return hasMagic(bytes, 0x31);
}

/** True for `EB2` (`b"EB2"` + brotli blocks; the daily timeline chunk contract). */
export function isEb2State(
  bytes: number[] | Uint8Array | null | undefined,
): boolean {
  return hasMagic(bytes, 0x32);
}

/** True for ANY brotli-compressed stored state (`EB1` or `EB2`). */
export function isEbCompressedState(
  bytes: number[] | Uint8Array | null | undefined,
): boolean {
  return isEb1State(bytes) || isEb2State(bytes);
}

function normalizeDecodedStateReply(raw: unknown): string | null {
  if (typeof raw === 'string' && raw.length > 0) return raw;
  if (Array.isArray(raw)) return textDecoder.decode(Uint8Array.from(raw as number[]));
  if (raw instanceof Uint8Array) return textDecoder.decode(raw);
  if (raw !== null && typeof raw === 'object') return JSON.stringify(raw);
  return null;
}

/**
 * Decode `EB1`/`EB2` state bytes through one Rust decode command. Returns the
 * decoded JSON bytes, or `null` when the runtime/command is unavailable or
 * decoding fails (fail-closed: an undecodable compressed state is never treated
 * as empty).
 */
export async function decodeEb1StateBytes(
  command: string,
  bytes: number[] | Uint8Array,
): Promise<number[] | null> {
  if (!isTauri()) return null;
  try {
    const raw = await invoke<unknown>(command, { state: Array.from(bytes) });
    const text = normalizeDecodedStateReply(raw);
    if (text === null) return null;
    return Array.from(textEncoder.encode(text));
  } catch {
    return null;
  }
}
