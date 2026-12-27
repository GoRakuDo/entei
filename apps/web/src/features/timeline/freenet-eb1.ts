/**
 * Shared `EB1` state-envelope helper for the non-timeline Freenet contracts.
 * ---------------------------------------------------------------------------
 * Every Entei Freenet contract stores its state as `b"EB1"` + brotli(JSON)
 * (legacy uncompressed JSON is still accepted when read). Browsers have no
 * brotli decoder, so the raw stored bytes are handed to a Rust IPC decode
 * command (`freenet_*_state_decode`) which validates the bounds and returns
 * the JSON text. Legacy raw JSON never starts with the `EB1` magic, so it keeps
 * parsing locally without an IPC round-trip.
 */

import { invoke } from '@tauri-apps/api/core';
import { isTauri } from '@/features/player/tauri-bridge';

const textDecoder = new TextDecoder();
const textEncoder = new TextEncoder();

/** True for the brotli-compressed stored state (`b"EB1"` + brotli JSON). */
export function isEb1State(
  bytes: number[] | Uint8Array | null | undefined,
): boolean {
  if (bytes === null || bytes === undefined || bytes.length < 3) return false;
  return bytes[0] === 0x45 && bytes[1] === 0x42 && bytes[2] === 0x31;
}

function normalizeDecodedStateReply(raw: unknown): string | null {
  if (typeof raw === 'string' && raw.length > 0) return raw;
  if (Array.isArray(raw)) return textDecoder.decode(Uint8Array.from(raw as number[]));
  if (raw instanceof Uint8Array) return textDecoder.decode(raw);
  if (raw !== null && typeof raw === 'object') return JSON.stringify(raw);
  return null;
}

/**
 * Decode `EB1` state bytes through one Rust decode command. Returns the decoded
 * JSON bytes, or `null` when the runtime/command is unavailable or decoding
 * fails (fail-closed: an undecodable EB1 state is never treated as empty).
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
