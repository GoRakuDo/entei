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
  DictionarySetupProgress,
} from '@/features/onboarding/dictionary-autodownload';
import { PROFILE_STORAGE_KEY } from '@/features/player/profile/profile-store';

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
});

describe('onboarding flow with the dictionary step', () => {
  it('enters the dictionary step after the account form when supported', async () => {
    const client = makeClient();
    const navigate = vi.fn();
    render(<OnboardingApp onNavigate={navigate} dictionaryClient={client} />);

    fireEvent.click(screen.getByTestId('onboarding-discord-button'));
    fireEvent.change(screen.getByLabelText('Nama Panggilan'), { target: { value: 'Agen' } });
    fireEvent.change(screen.getByLabelText('Nama Pengguna'), { target: { value: 'agent' } });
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
    fireEvent.change(screen.getByLabelText('Nama Pengguna'), { target: { value: 'agent' } });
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
    fireEvent.change(screen.getByLabelText('Nama Pengguna'), { target: { value: 'agent' } });
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'correct horse battery' } });
    fireEvent.click(screen.getByTestId('onboarding-submit-account'));

    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/'));
    expect(screen.queryByText('Mau Import Kamus Yomitan untuk Pemula?')).not.toBeInTheDocument();
  });
});
