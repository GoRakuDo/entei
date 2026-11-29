/**
AnkiDenChouInstallerCard — success toast per install route.
---------------------------------------------------------------------------
The two platforms reach Anki by different routes and stop at different points:

- desktop: AnkiConnect `importPackage` wrote the note type into the collection,
  so the install IS complete when the call resolves;
- Android: the file was handed to AnkiDroid's own import screen, and the user
  still has to confirm the import there.

Showing the desktop "installed!" message on Android would tell the user a step
happened that has not happened, which is the regression this test guards.
---------------------------------------------------------------------------
 */
import { describe, expect, test } from 'bun:test';
import { apkgInstallToast } from '@/components/settings/AnkiDenChouInstallerCard';
import type { Dictionary } from '@/i18n/types';

const dict = {
  title: 'Denchou NoteType Installer',
  label: 'Install and Setup DenChou',
  description: 'Automatically install the DenChou note type.',
  buttonLabel: 'Install DenChou',
  installingLabel: 'Installing...',
  successToast: 'installed',
  handoffToast: 'handed off',
} satisfies Dictionary['ankiDenChouInstaller'];

describe('DenChou installer success toast', () => {
  test('Android reports a handoff, never a finished install', () => {
    expect(apkgInstallToast(dict, 'android')).toBe(dict.handoffToast);
    expect(apkgInstallToast(dict, 'android')).not.toBe(dict.successToast);
  });

  test('desktop reports the completed import', () => {
    expect(apkgInstallToast(dict, 'desktop')).toBe(dict.successToast);
  });
});
