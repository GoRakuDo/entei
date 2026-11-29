'use client';
/**
AnkiDenChouInstallerCard — /settings/ Anki page, "Denchou NoteType Installer"
card.
---------------------------------------------------------------------------
Hand-drawn spec (chrome_jsMX2eUevQ):
- Heading: Lucide BookPlus + "Denchou NoteType Installer"
- One row: "Install and Setup DenChou" / description, and a single wide
  (15rem) "[+ Install DenChou]" action button on the trailing edge.
- Sits between the field-profiles card and the miscellaneous card.

What one press does — the whole note type, in one flow:
1. `modules_download_apkg` fetches the newest upstream release asset
   (`DenChou.apkg`) into the app cache, natively. The webview never holds the
   bytes: both consumers want a file, not a buffer.
2. The package reaches the user's Anki, by the only route each platform has:
   - desktop → AnkiConnect `importPackage` with that path. Anki writes the note
     type into its collection before this resolves, so the success toast can
     say the install is done.
   - Android → AnkiDroid's own import screen (its confirmation dialog decides
     the import, exactly like tapping the file). Entei only hands the file
     over, so the toast says so instead of claiming a finished install.
3. Entei's own Deck Profile Option gains the DenChou profile (`cardFormats`),
   with the complete 23-field map, when it is not there yet — on both
   platforms, so the note type is usable the moment the import completes.

Failures are reported through the toast system (never inline text in the card),
and the button is disabled while the install runs so one press is one install.
---------------------------------------------------------------------------
 */
import { useCallback, useState } from 'react';
import { BookPlus, SquarePlus } from 'lucide-react';
import { toast } from 'sonner';
import { SettingsButton } from '@/components/settings/SettingsButton';
import {
  readAnkiConnectionPreferences,
  updateAnkiConnectionPreferences,
  withDenChouCardFormat,
} from '@/features/player/anki-connection-preferences';
import { AnkiConnectClient } from '@/features/player/anki-connect';
import {
  downloadApkgDirect,
  isAndroid,
  openApkgDirect,
} from '@/features/player/tauri-bridge';
import type { Dictionary } from '@/i18n/types';

export interface AnkiDenChouInstallerCardProps {
  /** Localized strings for this card (dict.ankiDenChouInstaller). */
  dict: Dictionary['ankiDenChouInstaller'];
}

/** Which route delivered the package to Anki. */
export type ApkgInstallRoute = 'android' | 'desktop';

/**
 * The toast a successful install shows.
 *
 * The two routes do NOT mean the same thing, so they cannot share one message.
 * Desktop AnkiConnect imported the package: the note type is in the collection
 * now. Android only opened AnkiDroid's import screen, where the user still has
 * to confirm — claiming a finished install there would be a lie about a step
 * the user has not taken yet.
 */
export function apkgInstallToast(
  dict: Dictionary['ankiDenChouInstaller'],
  route: ApkgInstallRoute,
): string {
  return route === 'android' ? dict.handoffToast : dict.successToast;
}

export function AnkiDenChouInstallerCard({
  dict,
}: AnkiDenChouInstallerCardProps) {
  const [installing, setInstalling] = useState(false);

  /**
   * Deliver the downloaded package to the platform's Anki.
   *
   * The return value is which route ran, because the two mean different things
   * to the user: desktop completed an import, Android only opened AnkiDroid's
   * import screen (the user still has to confirm there).
   */
  const deliverToAnki = useCallback(
    async (apkgPath: string): Promise<ApkgInstallRoute> => {
      if (isAndroid()) {
        // Android: no AnkiConnect server exists on a phone, and AnkiDroid's
        // ContentProvider has no import route — the package reaches it as an
        // ACTION_VIEW intent (its own dialog then confirms the import).
        await openApkgDirect(apkgPath);
        return 'android';
      }
      // Desktop: AnkiConnect resolves the path on this machine, so the native
      // download location can be imported as-is.
      const saved = readAnkiConnectionPreferences();
      const client = new AnkiConnectClient(
        saved.server,
        saved.apiKey || undefined,
      );
      await client.importPackage(apkgPath);
      return 'desktop';
    },
    [],
  );

  /**
   * Add the DenChou deck profile to Entei's card formats when absent.
   *
   * Idempotent (see `withDenChouCardFormat`): the seeded profile carries the id
   * `denchou`, so a second install finds it and leaves the user's edited fields
   * untouched.
   */
  const ensureDenChouProfile = useCallback(() => {
    const saved = readAnkiConnectionPreferences();
    const next = withDenChouCardFormat(saved.cardFormats);
    if (next === saved.cardFormats) return; // already there — nothing to save
    updateAnkiConnectionPreferences({ cardFormats: next });
  }, []);

  const handleInstall = useCallback(async () => {
    if (installing) return;
    setInstalling(true);
    try {
      const apkgPath = await downloadApkgDirect();
      const route = await deliverToAnki(apkgPath);
      ensureDenChouProfile();
      toast.success(apkgInstallToast(dict, route));
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      setInstalling(false);
    }
  }, [dict, ensureDenChouProfile, deliverToAnki, installing]);

  return (
    <section className="entei-settings-section-card entei-anki-denchou-installer-card">
      <h3 className="entei-settings-label">
        <BookPlus size={16} aria-hidden="true" />
        <span>{dict.title}</span>
      </h3>

      <div className="entei-module-field">
        <div className="entei-module-field-text">
          <span className="entei-module-field-label">{dict.label}</span>
          <p className="entei-module-field-description">{dict.description}</p>
        </div>
        <div className="entei-module-field-control">
          <SettingsButton
            icon={SquarePlus}
            onClick={() => void handleInstall()}
            disabled={installing}
            aria-busy={installing || undefined}
          >
            {installing ? dict.installingLabel : dict.buttonLabel}
          </SettingsButton>
        </div>
      </div>
    </section>
  );
}
