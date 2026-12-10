/**
 * titlebar-bridge — desktop (Tauri) window-control bindings for the Entei
 * title bar.
 * ---------------------------------------------------------------------------
 * The native minimize / maximize / close buttons are drawn by
 * `tauri-plugin-window-controls` (Win32 child windows above WebView2), so the
 * visible − □ × do not route through this module. These wrappers exist for the
 * Entei-drawn parts of the title bar (logo / back / forward) and any future
 * in-app window control, and fail soft outside Tauri (browser build) via the
 * `isTauri()` guard.
 *
 * Permissions required (see `src-tauri/capabilities/default.json`):
 * `core:window:allow-minimize`, `core:window:allow-toggle-maximize`,
 * `core:window:allow-close`, `core:window:allow-is-maximized`.
 * --------------------------------------------------------------------------- */

import { getCurrentWindow } from '@tauri-apps/api/window';
import { isTauri } from '@/features/player/tauri-bridge';

/** Minimize the current (main) window. No-op outside Tauri. */
export async function minimizeWindow(): Promise<void> {
  if (!isTauri()) return;
  await getCurrentWindow().minimize();
}

/** Toggle maximize / restore on the current (main) window. No-op outside Tauri. */
export async function toggleMaximizeWindow(): Promise<void> {
  if (!isTauri()) return;
  await getCurrentWindow().toggleMaximize();
}

/** Close the current (main) window. No-op outside Tauri. */
export async function closeWindow(): Promise<void> {
  if (!isTauri()) return;
  await getCurrentWindow().close();
}

/** True when the current (main) window is currently maximized. False outside Tauri. */
export async function isWindowMaximized(): Promise<boolean> {
  if (!isTauri()) return false;
  return getCurrentWindow().isMaximized();
}
