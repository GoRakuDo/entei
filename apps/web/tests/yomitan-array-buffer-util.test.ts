import { describe, expect, it } from 'bun:test';
import { arrayBufferUtf8Decode } from '../src/modules/yomitan/vendor/js/data/array-buffer-util.js';

/**
 * The vendored decoder tries `TextDecoder` first and only percent-encodes bytes
 * when that is unavailable. That fallback used the deprecated `escape()`, so this
 * pins that the replacement still yields the same UTF-8 text — and still rejects
 * bytes that are not valid UTF-8, exactly as `decodeURIComponent` did before.
 */
function withoutTextDecoder<T>(run: () => T): T {
  const globals = globalThis as unknown as Record<string, unknown>;
  const real = globals.TextDecoder;
  globals.TextDecoder = class {
    constructor() {
      throw new Error('TextDecoder unavailable');
    }
  };
  try {
    return run();
  } finally {
    globals.TextDecoder = real;
  }
}

describe('arrayBufferUtf8Decode without TextDecoder', () => {
  it('decodes UTF-8 bytes exactly as the deprecated escape() path did', () => {
    const text = '日本語 — ok ✅';
    const { buffer } = new TextEncoder().encode(text);
    expect(withoutTextDecoder(() => arrayBufferUtf8Decode(buffer))).toBe(text);
  });

  it('still rejects bytes that are not valid UTF-8', () => {
    const bytes = new Uint8Array([0x41, 0xff, 0x42]);
    expect(() => withoutTextDecoder(() => arrayBufferUtf8Decode(bytes.buffer))).toThrow(URIError);
  });
});