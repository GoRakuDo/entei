/**
 * Onboarding — Yomitan dictionary autodownload step.
 * ---------------------------------------------------------------------------
 * Covers the mock-up's five states and their exits:
 * - confirm (Ya / Skip) → Ya starts the install, Skip exits home
 * - running progress labels + percentages (Downloading → Extracting → Importing)
 * - done (100% / Selesai + Lanjutkan) exits home
 * - start failure swaps the heading and Lanjutkan still exits home
 * - an invalid link (probe false) renders nothing and finishes silently
 * - OnboardingApp enters the step after the account submit only when supported
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { DictionarySetupStep } from '@/components/onboarding/DictionarySetupStep';
import { OnboardingApp } from '@/components/onboarding/OnboardingApp';
import { getDictionary } from '@i18n/index';
import type {
  DictionaryAutodownloadClient,
  DictionaryProbeResult,
  DictionarySetupProgress,
} from '@/features/onboarding/dictionary-autodownload';
import { PROFILE_STORAGE_KEY } from '@/features/player/profile/profile-store';

vi.mock('sonner', () => ({
  toast: { error: vi.fn(), info: vi.fn(), success: vi.fn(), warning: vi.fn() },
}));

function makeClient(
  options: { available?: boolean; hasDictionary?: boolean; failStart?: boolean } = {},
) {
  let listener: ((progress: DictionarySetupProgress) => void) | null = null;
  const client: DictionaryAutodownloadClient & {
    emit: (progress: DictionarySetupProgress) => void;
    start: ReturnType<typeof vi.fn>;
    probe: ReturnType<typeof vi.fn>;
  } = {
    supported: () => true,
    probe: vi.fn(async () => ({
      available: options.available ?? true,
      hasDictionary: options.hasDictionary ?? false,
    })),
    start: vi.fn(async () => {
      if (options.failStart) throw new Error('download failed');
    }),
    subscribe: (next) => {
      listener = next;
      return () => {
        listener = null;
      };
    },
    emit: (progress) => listener?.(progress),
  };
  return client;
}

const idCopy = getDictionary('id').onboarding;

beforeEach(() => {
  document.documentElement.lang = 'id';
  window.history.replaceState({}, '', '/onboarding/');
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  localStorage.removeItem(PROFILE_STORAGE_KEY);
  document.documentElement.lang = '';
});

describe('dictionary setup step', () => {
  it('shows the confirm screen and starts on Ya', async () => {
    const client = makeClient();
    const onFinish = vi.fn();
    render(<DictionarySetupStep copy={idCopy} client={client} onFinish={onFinish} />);

    expect(await screen.findByText('Mau Import Kamus Yomitan untuk Pemula?')).toBeInTheDocument();
    expect(screen.getByText('Ya')).toBeInTheDocument();
    expect(screen.getByText('Skip')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('onboarding-dictionary-yes'));
    expect(client.start).toHaveBeenCalledTimes(1);
    expect(screen.getByText('Setup Kamus Yomitan Sedang di-proses...')).toBeInTheDocument();
    expect(onFinish).not.toHaveBeenCalled();
  });

  it('walks downloading → extracting → importing → done with labels and percentages', async () => {
    const client = makeClient();
    const onFinish = vi.fn();
    render(<DictionarySetupStep copy={idCopy} client={client} onFinish={onFinish} />);
    fireEvent.click(await screen.findByTestId('onboarding-dictionary-yes'));

    act(() => client.emit({  phase: 'downloading', percent: 37  }));
    expect(await screen.findByText('Downloading...')).toBeInTheDocument();
    expect(screen.getByText('37%')).toBeInTheDocument();

    act(() => client.emit({  phase: 'extracting', percent: 48  }));
    expect(await screen.findByText('Extracting...')).toBeInTheDocument();
    expect(screen.getByText('48%')).toBeInTheDocument();

    act(() => client.emit({  phase: 'importing', percent: 97  }));
    expect(await screen.findByText('Importing...')).toBeInTheDocument();
    expect(screen.getByText('97%')).toBeInTheDocument();

    act(() => client.emit({  phase: 'done', percent: 100  }));
    expect(await screen.findByText('Setup Kamus Yomitan Sukses...!')).toBeInTheDocument();
    expect(screen.getByText('Selesai')).toBeInTheDocument();
    expect(screen.getByText('100%')).toBeInTheDocument();
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '100');

    fireEvent.click(screen.getByTestId('onboarding-dictionary-continue'));
    expect(onFinish).toHaveBeenCalledTimes(1);
  });

  it('stays running on phase-local 100% and completes only on the done phase', async () => {
    const client = makeClient();
    const onFinish = vi.fn();
    render(<DictionarySetupStep copy={idCopy} client={client} onFinish={onFinish} />);
    fireEvent.click(await screen.findByTestId('onboarding-dictionary-yes'));

    // Native emits 100% when each phase finishes; only `done` means finished.
    act(() => client.emit({ phase: 'downloading', percent: 100 }));
    expect(screen.getByText('Setup Kamus Yomitan Sedang di-proses...')).toBeInTheDocument();
    expect(screen.queryByText('Setup Kamus Yomitan Sukses...!')).not.toBeInTheDocument();
    expect(screen.queryByTestId('onboarding-dictionary-continue')).not.toBeInTheDocument();

    act(() => client.emit({ phase: 'extracting', percent: 100 }));
    expect(screen.getByText('Setup Kamus Yomitan Sedang di-proses...')).toBeInTheDocument();
    expect(screen.queryByText('Setup Kamus Yomitan Sukses...!')).not.toBeInTheDocument();
    expect(screen.queryByTestId('onboarding-dictionary-continue')).not.toBeInTheDocument();

    act(() => client.emit({ phase: 'importing', percent: 100 }));
    expect(screen.getByText('Setup Kamus Yomitan Sedang di-proses...')).toBeInTheDocument();
    expect(screen.queryByText('Setup Kamus Yomitan Sukses...!')).not.toBeInTheDocument();
    expect(screen.queryByTestId('onboarding-dictionary-continue')).not.toBeInTheDocument();

    act(() => client.emit({ phase: 'done', percent: 100 }));
    expect(await screen.findByText('Setup Kamus Yomitan Sukses...!')).toBeInTheDocument();
    expect(screen.getByTestId('onboarding-dictionary-continue')).toBeInTheDocument();
    expect(onFinish).not.toHaveBeenCalled();
  });

  it('skips the confirm screen and finishes home when a dictionary already exists', async () => {
    const client = makeClient({ hasDictionary: true });
    const onFinish = vi.fn();
    const { container } = render(
      <DictionarySetupStep copy={idCopy} client={client} onFinish={onFinish} />,
    );

    await waitFor(() => expect(onFinish).toHaveBeenCalledTimes(1));
    expect(container).toBeEmptyDOMElement();
    expect(screen.queryByText('Mau Import Kamus Yomitan untuk Pemula?')).not.toBeInTheDocument();
    expect(client.start).not.toHaveBeenCalled();
  });

  it('skips the install and leaves when Skip is pressed', async () => {
    const client = makeClient();
    const onFinish = vi.fn();
    render(<DictionarySetupStep copy={idCopy} client={client} onFinish={onFinish} />);

    fireEvent.click(await screen.findByTestId('onboarding-dictionary-skip'));
    expect(onFinish).toHaveBeenCalledTimes(1);
    expect(client.start).not.toHaveBeenCalled();
  });

  it('swaps to the failure heading and lets Lanjutkan exit home', async () => {
    const client = makeClient({ failStart: true });
    const onFinish = vi.fn();
    render(<DictionarySetupStep copy={idCopy} client={client} onFinish={onFinish} />);
    fireEvent.click(await screen.findByTestId('onboarding-dictionary-yes'));

    expect(await screen.findByText('Gagal Menyiapkan Kamus Yomitan')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('onboarding-dictionary-continue'));
    expect(onFinish).toHaveBeenCalledTimes(1);
  });

  it('renders nothing and finishes home when the link probe is false', async () => {
    const client = makeClient({ available: false });
    const onFinish = vi.fn();
    const { container } = render(
      <DictionarySetupStep copy={idCopy} client={client} onFinish={onFinish} />,
    );

    await waitFor(() => expect(onFinish).toHaveBeenCalledTimes(1));
    expect(container).toBeEmptyDOMElement();
    expect(client.start).not.toHaveBeenCalled();
  });

  it('left-aligns the progress label so it sits at the bar edge even when the step centres text', async () => {
    const client = makeClient();
    render(<DictionarySetupStep copy={idCopy} client={client} onFinish={vi.fn()} />);
    fireEvent.click(await screen.findByTestId('onboarding-dictionary-yes'));

    const label = document.querySelector('[data-slot="progress-label"]');
    expect(label).not.toBeNull();
    expect(label).toHaveClass('text-left');
  });

  it('uses the filled primary button for Ya and Lanjutkan while Skip stays outlined', async () => {
    const client = makeClient();
    render(<DictionarySetupStep copy={idCopy} client={client} onFinish={vi.fn()} />);

    const yes = await screen.findByTestId('onboarding-dictionary-yes');
    const skip = screen.getByTestId('onboarding-dictionary-skip');
    expect(yes).toHaveClass('entei-onboarding-primary-button');
    expect(yes).not.toHaveClass('entei-onboarding-outline-button');
    expect(skip).toHaveClass('entei-onboarding-outline-button');
    expect(skip).not.toHaveClass('entei-onboarding-primary-button');

    fireEvent.click(yes);
    act(() => client.emit({ phase: 'done', percent: 100 }));
    const continueButton = await screen.findByTestId('onboarding-dictionary-continue');
    expect(continueButton).toHaveClass('entei-onboarding-primary-button');
    expect(continueButton).toHaveClass('entei-onboarding-dictionary-continue');
    expect(continueButton).not.toHaveClass('entei-onboarding-outline-button');
  });
});

describe('onboarding flow with the dictionary step', () => {
  it('enters the dictionary step after the account form when supported', async () => {
    const client = makeClient();
    const navigate = vi.fn();
    render(<OnboardingApp onNavigate={navigate} dictionaryClient={client} />);

    fireEvent.click(screen.getByTestId('onboarding-discord-button'));
    fireEvent.change(screen.getByLabelText('Nama Panggilan'), { target: { value: 'Agen' } });
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'correct horse battery' } });
    fireEvent.click(screen.getByTestId('onboarding-submit-account'));

    expect(
      await screen.findByText('Mau Import Kamus Yomitan untuk Pemula?'),
    ).toBeInTheDocument();
    expect(navigate).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('onboarding-dictionary-skip'));
    expect(navigate).toHaveBeenCalledWith('/');
  });

  it('goes straight home from the password step when a dictionary already exists', async () => {
    const client = makeClient({ hasDictionary: true });
    const navigate = vi.fn();
    render(<OnboardingApp onNavigate={navigate} dictionaryClient={client} />);

    fireEvent.click(screen.getByTestId('onboarding-discord-button'));
    fireEvent.change(screen.getByLabelText('Nama Panggilan'), { target: { value: 'Agen' } });
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'correct horse battery' } });
    fireEvent.click(screen.getByTestId('onboarding-submit-account'));

    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/'));
    expect(screen.queryByText('Mau Import Kamus Yomitan untuk Pemula?')).not.toBeInTheDocument();
    expect(client.start).not.toHaveBeenCalled();
  });

  it('goes straight home from the password step when the link probe is false', async () => {
    const client = makeClient({ available: false });
    const navigate = vi.fn();
    render(<OnboardingApp onNavigate={navigate} dictionaryClient={client} />);

    fireEvent.click(screen.getByTestId('onboarding-discord-button'));
    fireEvent.change(screen.getByLabelText('Nama Panggilan'), { target: { value: 'Agen' } });
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'correct horse battery' } });
    fireEvent.click(screen.getByTestId('onboarding-submit-account'));

    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/'));
    expect(screen.queryByText('Mau Import Kamus Yomitan untuk Pemula?')).not.toBeInTheDocument();
  });
});

describe('onboarding dictionary probe prefetch', () => {
  function advanceAccountStep() {
    fireEvent.click(screen.getByTestId('onboarding-discord-button'));
    fireEvent.change(screen.getByLabelText('Nama Panggilan'), { target: { value: 'Agen' } });
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'correct horse battery' } });
    fireEvent.click(screen.getByTestId('onboarding-submit-account'));
  }

  it('starts the dictionary probe as soon as the first screen (Discord pill) is shown', () => {
    const client = makeClient();
    render(<OnboardingApp onNavigate={vi.fn()} dictionaryClient={client} />);

    expect(screen.getByTestId('onboarding-step-welcome')).toBeInTheDocument();
    expect(screen.getByTestId('onboarding-discord-button')).toBeInTheDocument();
    expect(client.probe).toHaveBeenCalledTimes(1);
  });

  it('reuses the settled prefetched probe with no second call after Lanjutkan', async () => {
    const client = makeClient();
    const navigate = vi.fn();
    render(<OnboardingApp onNavigate={navigate} dictionaryClient={client} />);
    expect(client.probe).toHaveBeenCalledTimes(1);

    advanceAccountStep();

    expect(await screen.findByTestId('onboarding-dictionary-yes')).toBeInTheDocument();
    expect(screen.getByText('Mau Import Kamus Yomitan untuk Pemula?')).toBeInTheDocument();
    expect(client.probe).toHaveBeenCalledTimes(1);
    expect(navigate).not.toHaveBeenCalled();
  });

  it('resolves the confirm screen with zero wait when the probe finishes while typing', async () => {
    const client = makeClient();
    let resolveProbe: (result: DictionaryProbeResult) => void = () => {};
    client.probe.mockImplementation(
      () =>
        new Promise<DictionaryProbeResult>((resolve) => {
          resolveProbe = resolve;
        }),
    );
    render(<OnboardingApp onNavigate={vi.fn()} dictionaryClient={client} />);
    expect(client.probe).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId('onboarding-discord-button'));
    // Still in flight: pressing the pill never starts a second probe.
    expect(client.probe).toHaveBeenCalledTimes(1);
    fireEvent.change(screen.getByLabelText('Nama Panggilan'), { target: { value: 'Agen' } });
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'correct horse battery' } });

    // The prefetched probe settles before the password submit.
    await act(async () => {
      resolveProbe({ available: true, hasDictionary: false });
      await Promise.resolve();
    });
    fireEvent.click(screen.getByTestId('onboarding-submit-account'));

    expect(await screen.findByTestId('onboarding-dictionary-yes')).toBeInTheDocument();
    expect(client.probe).toHaveBeenCalledTimes(1);
  });

  it('skips straight home when the prefetched probe already found a dictionary', async () => {
    const client = makeClient({ hasDictionary: true });
    const navigate = vi.fn();
    render(<OnboardingApp onNavigate={navigate} dictionaryClient={client} />);
    expect(client.probe).toHaveBeenCalledTimes(1);

    advanceAccountStep();

    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/'));
    expect(screen.queryByTestId('onboarding-dictionary-yes')).not.toBeInTheDocument();
    expect(client.probe).toHaveBeenCalledTimes(1);
    expect(client.start).not.toHaveBeenCalled();
  });

  it('refreshes the prefetched probe once on the Discord pill after a transient failure', async () => {
    const client = makeClient({ available: false });
    render(<OnboardingApp onNavigate={vi.fn()} dictionaryClient={client} />);
    expect(client.probe).toHaveBeenCalledTimes(1);

    // Let the mount probe settle as a transient failure first.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    fireEvent.click(screen.getByTestId('onboarding-discord-button'));
    expect(client.probe).toHaveBeenCalledTimes(2);
  });

  it('does not start overlapping probes on repeated Discord presses and keeps the newer success', async () => {
    const client = makeClient();
    let probeCalls = 0;
    let resolveSecond: (result: DictionaryProbeResult) => void = () => {};
    client.probe.mockImplementation(() => {
      probeCalls += 1;
      if (probeCalls === 1) return Promise.resolve({ available: false, hasDictionary: false });
      return new Promise<DictionaryProbeResult>((resolve) => {
        resolveSecond = resolve;
      });
    });

    // Tauri runtime with a failing OAuth keeps the Discord pill on welcome so
    // the reader can press it again while the retried probe is still in flight.
    const internals = window as unknown as Record<string, unknown>;
    internals.__TAURI_INTERNALS__ = {
      invoke: vi.fn(async (command: string) => {
        if (command === 'freenet_identity_status') return null;
        if (command === 'discord_oauth_start') throw new Error('access_denied');
        return null;
      }),
    };
    try {
      render(<OnboardingApp onNavigate={vi.fn()} dictionaryClient={client} />);
      expect(client.probe).toHaveBeenCalledTimes(1);
      // Let the mount probe settle as a transient failure.
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });

      // First press: restarts the probe once, OAuth then fails and stays on welcome.
      fireEvent.click(screen.getByTestId('onboarding-discord-button'));
      await waitFor(() => expect(client.probe).toHaveBeenCalledTimes(2));
      await waitFor(() =>
        expect(screen.getByTestId('onboarding-discord-button')).not.toBeDisabled(),
      );

      // Second press while probe #2 is still in flight: never starts probe #3.
      fireEvent.click(screen.getByTestId('onboarding-discord-button'));
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(client.probe).toHaveBeenCalledTimes(2);
      await waitFor(() =>
        expect(screen.getByTestId('onboarding-discord-button')).not.toBeDisabled(),
      );

      // A late older result cannot overwrite the newer success: once probe #2
      // settles as available, another press keeps the settled success.
      await act(async () => {
        resolveSecond({ available: true, hasDictionary: false });
        await Promise.resolve();
      });
      fireEvent.click(screen.getByTestId('onboarding-discord-button'));
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(client.probe).toHaveBeenCalledTimes(2);
    } finally {
      delete internals.__TAURI_INTERNALS__;
    }
  });

  it('shows a loading state instead of a blank screen when the probe is slow', async () => {
    const client = makeClient();
    client.probe.mockImplementation(() => new Promise<DictionaryProbeResult>(() => {}));
    render(
      <DictionarySetupStep
        copy={idCopy}
        client={client}
        prefetchedProbe={Promise.resolve({ available: true, hasDictionary: false }).then(
          () => new Promise<DictionaryProbeResult>(() => {}),
        )}
        onFinish={vi.fn()}
      />,
    );

    // Fast path: no indicator on the first render.
    expect(screen.queryByTestId('onboarding-step-dictionary')).not.toBeInTheDocument();
    // After 300ms the slow probe shows the onboarding loading state.
    const probing = await screen.findByTestId('onboarding-step-dictionary', {}, { timeout: 1500 });
    expect(probing).toHaveAttribute('data-state', 'probing');
    expect(probing).toHaveTextContent('Setup Kamus Yomitan Sedang di-proses...');
    expect(probing).toHaveAttribute('aria-busy', 'true');
  });
});
