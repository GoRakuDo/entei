/**
 * Android orientation lock contract.
 * ---------------------------------------------------------------------------
 * Smartphone portrait-locked everywhere except `/player/` once media is
 * actually loaded (local file, YouTube, or torrent). The web side talks to the
 * `modules` plugin command `plugin:modules|modules_android_set_allow_landscape`
 * with `{ allow }`, mirroring `setAndroidStatusBarVisibleDirect`: a no-op
 * outside Android Tauri that never rejects.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setAndroidAllowLandscapeDirect } from '@/features/player/tauri-bridge';

const COMMAND = 'plugin:modules|modules_android_set_allow_landscape';

interface InvokeCall {
  command: string;
  args: Record<string, unknown>;
}

function installTauri(
  handler: (args: Record<string, unknown>) => unknown = () => undefined,
) {
  const calls: InvokeCall[] = [];
  const invoke = vi.fn(async (command: string, args?: Record<string, unknown>) => {
    const payload = args ?? {};
    calls.push({ command, args: payload });
    return handler(payload);
  });
  (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = { invoke };
  return { calls, invoke };
}

function removeTauri() {
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
}

function setUserAgent(value: string | undefined) {
  if (value === undefined) {
    delete (window.navigator as unknown as Record<string, unknown>).userAgent;
    return;
  }
  Object.defineProperty(window.navigator, 'userAgent', {
    configurable: true,
    value,
  });
}

const ANDROID_UA = 'Mozilla/5.0 (Linux; Android 11; Entei) AppleWebKit/537.36';
const DESKTOP_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Edg/151.0';

const originalUserAgent = navigator.userAgent;
const hadOwnUserAgent = Object.prototype.hasOwnProperty.call(
  navigator,
  'userAgent',
);

afterEach(() => {
  removeTauri();
  if (hadOwnUserAgent) {
    Object.defineProperty(navigator, 'userAgent', {
      configurable: true,
      value: originalUserAgent,
    });
  } else {
    // Only remove the own property our test added — never shadow or clobber
    // the prototype getter.
    Reflect.deleteProperty(navigator, 'userAgent');
  }
  vi.clearAllMocks();
});

beforeEach(() => {
  removeTauri();
});

describe('setAndroidAllowLandscapeDirect', () => {
  it('invokes the modules command with { allow } on Android Tauri', async () => {
    const { calls } = installTauri();
    setUserAgent(ANDROID_UA);

    expect(await setAndroidAllowLandscapeDirect(true)).toBe(true);
    expect(await setAndroidAllowLandscapeDirect(false)).toBe(true);

    expect(calls).toEqual([
      { command: COMMAND, args: { allow: true } },
      { command: COMMAND, args: { allow: false } },
    ]);
  });

  it('does nothing on desktop Tauri', async () => {
    const { calls } = installTauri();
    setUserAgent(DESKTOP_UA);

    expect(await setAndroidAllowLandscapeDirect(true)).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it('does nothing in a non-Tauri browser', async () => {
    setUserAgent(ANDROID_UA);
    expect(await setAndroidAllowLandscapeDirect(true)).toBe(false);
  });

  it('fails soft (returns false, never throws) when the IPC rejects', async () => {
    installTauri(() => {
      throw new Error('command not found');
    });
    setUserAgent(ANDROID_UA);

    expect(await setAndroidAllowLandscapeDirect(true)).toBe(false);
  });
});

describe('orientation lock wiring contract', () => {
  const webRoot = fileURLToPath(new URL('..', import.meta.url));
  const read = (rel: string) => readFileSync(join(webRoot, rel), 'utf8');

  it('PlayerApp ties landscape allow to video-only hasLoadedMedia and resets on unmount', () => {
    const source = read('src/components/player/PlayerApp.tsx');
    const start = source.indexOf('const allowLandscape =');
    expect(start).toBeGreaterThan(-1);
    // Slice from the declaration to the closing of its useEffect.
    const effectEnd = source.indexOf('}, [allowLandscape]);', start);
    expect(effectEnd).toBeGreaterThan(start);
    const block = source.slice(start, effectEnd + '}, [allowLandscape]);'.length);
    expect(block).toContain(
      "const allowLandscape = hasLoadedMedia && displayMediaType === 'video';",
    );
    expect(block).toContain(
      'void setAndroidAllowLandscapeDirect(allowLandscape);',
    );
    expect(block).toContain('void setAndroidAllowLandscapeDirect(false);');
    expect(block).not.toContain('setAndroidAllowLandscapeDirect(hasLoadedMedia)');
  });

  it('non-Player layouts force portrait lock as a safety net', () => {
    for (const layout of [
      'src/layouts/BaseLayout.astro',
      'src/layouts/OnboardingLayout.astro',
    ]) {
      expect(read(layout)).toContain('setAndroidAllowLandscapeDirect(false)');
    }
  });

  it('PlayerLayout locks portrait inside the non-/player/ branch', () => {
    const source = read('src/layouts/PlayerLayout.astro');
    const guardStart = source.indexOf(
      "if (pathname !== '/player/' && pathname !== '/player') {",
    );
    expect(guardStart).toBeGreaterThan(-1);
    const guardEnd = source.indexOf('}', guardStart);
    const guardBlock = source.slice(guardStart, guardEnd + 1);
    expect(guardBlock).toContain('setAndroidAllowLandscapeDirect(false)');
    expect(guardBlock).toContain('setAndroidStatusBarVisibleDirect(true)');
  });
});
