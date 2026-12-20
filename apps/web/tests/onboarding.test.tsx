/**
 * Onboarding mock — behavioral tests (`/onboarding/`).
 * ---------------------------------------------------------------------------
 * Covers:
 * - Step flow: welcome → account → password → complete
 * - Password validation: < 8 chars and confirm mismatch both block advance
 * - Nickname edits carry through to the completion greeting
 * - `?mode=restore` selects the restore password variant (no confirm field)
 * - Mock new/restore toggle switches the password variant
 * - Skip link and final start button navigate to `/`
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { OnboardingApp } from '@/components/onboarding/OnboardingApp';

function setLocale(locale: 'ja' | 'en' | 'id') {
  document.documentElement.lang = locale;
}

beforeEach(() => {
  setLocale('ja');
  window.history.replaceState({}, '', '/onboarding/');
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  document.documentElement.lang = '';
});

function clickLogin() {
  fireEvent.click(screen.getByRole('button', { name: 'Discord でログイン' }));
}

function clickContinue() {
  const buttons = screen.getAllByRole('button', { name: '続ける' });
  fireEvent.click(buttons[0]!);
}

function fillPassword(password: string, confirm?: string) {
  fireEvent.change(screen.getByLabelText('パスワード'), { target: { value: password } });
  if (confirm !== undefined) {
    fireEvent.change(screen.getByLabelText('パスワード（確認）'), {
      target: { value: confirm },
    });
  }
}

describe('onboarding step flow', () => {
  it('advances welcome → account → password → complete', () => {
    const navigate = vi.fn();
    render(<OnboardingApp onNavigate={navigate} />);

    expect(screen.getByTestId('onboarding-step-welcome')).toBeInTheDocument();

    clickLogin();
    expect(screen.getByTestId('onboarding-step-account')).toBeInTheDocument();

    clickContinue();
    expect(screen.getByTestId('onboarding-step-password')).toBeInTheDocument();

    fillPassword('password123', 'password123');
    clickContinue();
    expect(screen.getByTestId('onboarding-step-complete')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Entei をはじめる' }));
    expect(navigate).toHaveBeenCalledWith('/');
  });

  it('back buttons return to the previous step', () => {
    const navigate = vi.fn();
    render(<OnboardingApp onNavigate={navigate} />);

    clickLogin();
    fireEvent.click(screen.getByRole('button', { name: '戻る' }));
    expect(screen.getByTestId('onboarding-step-welcome')).toBeInTheDocument();

    clickLogin();
    clickContinue();
    fireEvent.click(screen.getByRole('button', { name: '戻る' }));
    expect(screen.getByTestId('onboarding-step-account')).toBeInTheDocument();
  });

  it('skip link navigates to "/"', () => {
    const navigate = vi.fn();
    render(<OnboardingApp onNavigate={navigate} />);

    fireEvent.click(screen.getByRole('link', { name: 'スキップ（あとで）' }));
    expect(navigate).toHaveBeenCalledWith('/');
  });
});

describe('onboarding password validation', () => {
  function renderAtPassword(mode = 'new') {
    const navigate = vi.fn();
    render(<OnboardingApp onNavigate={navigate} />);
    clickLogin();
    clickContinue();
    if (mode === 'restore') {
      fireEvent.click(screen.getByRole('button', { name: '復元' }));
    }
    return navigate;
  }

  it('blocks a password shorter than 8 characters', () => {
    renderAtPassword();
    fillPassword('short', 'short');
    clickContinue();

    expect(screen.getByTestId('onboarding-step-password')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent(
      'パスワードは8文字以上で入力してください。',
    );
  });

  it('blocks mismatched confirmation in new mode', () => {
    renderAtPassword();
    fillPassword('password123', 'password124');
    clickContinue();

    expect(screen.getByTestId('onboarding-step-password')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('パスワードが一致しません。');
  });

  it('advances once the password is valid and matches', () => {
    renderAtPassword();
    fillPassword('password123', 'password123');
    clickContinue();

    expect(screen.getByTestId('onboarding-step-complete')).toBeInTheDocument();
  });

  it('restore mode shows a single password field without the confirm field', () => {
    renderAtPassword('restore');

    expect(screen.getByLabelText('パスワード')).toBeInTheDocument();
    expect(screen.queryByLabelText('パスワード（確認）')).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'このアカウントで使ってます？' })).toBeInTheDocument();
  });

  it('?mode=restore starts the password step in restore mode', () => {
    window.history.replaceState({}, '', '/onboarding/?mode=restore');
    const navigate = vi.fn();
    render(<OnboardingApp onNavigate={navigate} />);

    clickLogin();
    clickContinue();

    expect(screen.getByRole('heading', { name: 'このアカウントで使ってます？' })).toBeInTheDocument();
    expect(screen.queryByLabelText('パスワード（確認）')).not.toBeInTheDocument();
  });
});

describe('onboarding account step', () => {
  it('shows the mock Discord username as read-only and the nickname editable', () => {
    const navigate = vi.fn();
    render(<OnboardingApp onNavigate={navigate} />);
    clickLogin();

    const username = screen.getByLabelText('Discord ユーザー名') as HTMLInputElement;
    expect(username).toHaveValue('yosia');
    expect(username).toHaveAttribute('readonly');

    const nickname = screen.getByLabelText('ニックネーム') as HTMLInputElement;
    expect(nickname).not.toHaveAttribute('readonly');
    expect(nickname).toHaveValue('');
  });

  it('reflects the edited nickname on the completion step', () => {
    const navigate = vi.fn();
    render(<OnboardingApp onNavigate={navigate} />);

    clickLogin();
    const nickname = screen.getByLabelText('ニックネーム') as HTMLInputElement;
    fireEvent.change(nickname, { target: { value: 'Yosia-senpai' } });
    expect(nickname).toHaveValue('Yosia-senpai');

    clickContinue();
    fillPassword('password123', 'password123');
    clickContinue();

    expect(screen.getByTestId('onboarding-complete-name')).toHaveTextContent(
      'Yosia-senpai さん、ようこそ',
    );
  });
});

describe('onboarding mock mode toggle', () => {
  it('switches the password step between new and restore variants', () => {
    const navigate = vi.fn();
    render(<OnboardingApp onNavigate={navigate} />);

    clickLogin();
    clickContinue();
    expect(screen.getByLabelText('パスワード（確認）')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '復元' }));
    expect(screen.queryByLabelText('パスワード（確認）')).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'このアカウントで使ってます？' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '新規' }));
    expect(screen.getByLabelText('パスワード（確認）')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'パスワードを決める' })).toBeInTheDocument();
  });

  it('follows the active locale dictionary', () => {
    setLocale('en');
    const navigate = vi.fn();
    render(<OnboardingApp onNavigate={navigate} />);

    expect(screen.getByRole('heading', { name: 'Welcome to Entei' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Log in with Discord' })).toBeInTheDocument();
  });
});
