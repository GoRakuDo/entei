/**
 * Onboarding mock — behavioral tests (`/onboarding/`).
 * ---------------------------------------------------------------------------
 * Covers:
 * - Welcome → account → home navigation (no completion screen)
 * - `?mode=restore` opens the "Welcome back" variant with a single password
 * - Mock toggle switches between the new-account and restore variants
 * - Red field-label validation: password < 8 chars, taken username, empty password
 * - Locale follow-through (`entei:locale-change` / `documentElement.lang`)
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

function clickDiscord() {
  fireEvent.click(screen.getByTestId('onboarding-discord-button'));
}

function fillAccount({
  nickname = '',
  username = '',
  password = '',
}: {
  nickname?: string;
  username?: string;
  password?: string;
}) {
  if (nickname) {
    fireEvent.change(screen.getByLabelText('ニックネーム'), { target: { value: nickname } });
  }
  if (username) {
    fireEvent.change(screen.getByLabelText('ユーザー名'), { target: { value: username } });
  }
  if (password) {
    fireEvent.change(screen.getByLabelText('パスワード'), { target: { value: password } });
  }
}

describe('onboarding welcome step', () => {
  it('shows the wordmark, credit line and Discord pill', () => {
    render(<OnboardingApp />);

    expect(screen.getByTestId('onboarding-step-welcome')).toBeInTheDocument();
    expect(screen.getByText('ENTEI')).toBeInTheDocument();
    expect(screen.getByText('GoRakudo 作')).toBeInTheDocument();
    expect(screen.getByTestId('onboarding-discord-button')).toBeInTheDocument();
    expect(
      screen.getByText(
        '※「サインイン」を押すと、当社の規定に同意したものとみなされます。',
      ),
    ).toBeInTheDocument();
  });

  it('advances to the account step', () => {
    render(<OnboardingApp />);

    clickDiscord();
    expect(screen.getByTestId('onboarding-step-account')).toBeInTheDocument();
    expect(screen.getByLabelText('ニックネーム')).toBeInTheDocument();
    expect(screen.getByLabelText('ユーザー名')).toBeInTheDocument();
    expect(screen.getByLabelText('パスワード')).toBeInTheDocument();
  });

  it('navigates home once the account form is valid', () => {
    const navigate = vi.fn();
    render(<OnboardingApp onNavigate={navigate} />);

    clickDiscord();
    fillAccount({ nickname: 'Yosia', username: 'yosiakefas', password: 'password123' });
    fireEvent.click(screen.getByTestId('onboarding-submit-account'));

    expect(navigate).toHaveBeenCalledWith('/');
  });
});

describe('onboarding account validation', () => {
  it('marks the password label red when shorter than 8 characters', () => {
    const navigate = vi.fn();
    render(<OnboardingApp onNavigate={navigate} />);

    clickDiscord();
    fillAccount({ username: 'yosiakefas', password: 'short' });
    fireEvent.click(screen.getByTestId('onboarding-submit-account'));

    expect(navigate).not.toHaveBeenCalled();
    const label = screen.getByText('パスワードが短すぎます');
    expect(label).toHaveAttribute('data-invalid', 'true');
    expect(screen.getByLabelText('パスワードが短すぎます')).toHaveAttribute(
      'aria-invalid',
      'true',
    );
  });

  it('marks the username label red when the name is taken', () => {
    const navigate = vi.fn();
    render(<OnboardingApp onNavigate={navigate} />);

    clickDiscord();
    fillAccount({ username: 'yosia', password: 'password123' });
    fireEvent.click(screen.getByTestId('onboarding-submit-account'));

    expect(navigate).not.toHaveBeenCalled();
    expect(screen.getByText('ユーザー名は既に使用されています')).toHaveAttribute(
      'data-invalid',
      'true',
    );
  });

  it('clears the red state as soon as the field changes', () => {
    render(<OnboardingApp />);

    clickDiscord();
    fillAccount({ username: 'yosia', password: 'password123' });
    fireEvent.click(screen.getByTestId('onboarding-submit-account'));
    expect(screen.getByText('ユーザー名は既に使用されています')).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('ユーザー名は既に使用されています'), {
      target: { value: 'yosiakefas' },
    });
    expect(screen.getByLabelText('ユーザー名')).toBeInTheDocument();
  });

  it('checks the taken username before the password length', () => {
    render(<OnboardingApp />);

    clickDiscord();
    fillAccount({ username: 'yosia', password: 'x' });
    fireEvent.click(screen.getByTestId('onboarding-submit-account'));

    expect(screen.getByText('ユーザー名は既に使用されています')).toBeInTheDocument();
    expect(screen.queryByText('パスワードが短すぎます')).not.toBeInTheDocument();
  });
});

describe('onboarding restore step', () => {
  it('opens the welcome-back variant from ?mode=restore', () => {
    window.history.replaceState({}, '', '/onboarding/?mode=restore');
    render(<OnboardingApp />);

    clickDiscord();
    expect(screen.getByTestId('onboarding-step-restore')).toBeInTheDocument();
    expect(screen.getByTestId('onboarding-display-name')).toHaveTextContent('Yosia Kefas');
    expect(screen.getByText('@yosia_id')).toBeInTheDocument();
    expect(screen.queryByLabelText('ニックネーム')).not.toBeInTheDocument();
  });

  it('marks the password label red when it is empty', () => {
    const navigate = vi.fn();
    window.history.replaceState({}, '', '/onboarding/?mode=restore');
    render(<OnboardingApp onNavigate={navigate} />);

    clickDiscord();
    fireEvent.click(screen.getByTestId('onboarding-submit-restore'));

    expect(navigate).not.toHaveBeenCalled();
    expect(screen.getByText('パスワードを入力してください')).toHaveAttribute(
      'data-invalid',
      'true',
    );
  });

  it('navigates home with any non-empty password', () => {
    const navigate = vi.fn();
    window.history.replaceState({}, '', '/onboarding/?mode=restore');
    render(<OnboardingApp onNavigate={navigate} />);

    clickDiscord();
    fireEvent.change(screen.getByLabelText('パスワード'), { target: { value: 'p' } });
    fireEvent.click(screen.getByTestId('onboarding-submit-restore'));

    expect(navigate).toHaveBeenCalledWith('/');
  });

  it('switches between new and restore with the mock toggle', () => {
    render(<OnboardingApp />);

    clickDiscord();
    expect(screen.getByTestId('onboarding-step-account')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '復元' }));
    clickDiscord();
    expect(screen.getByTestId('onboarding-step-restore')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '新規' }));
    clickDiscord();
    expect(screen.getByTestId('onboarding-step-account')).toBeInTheDocument();
  });
});

describe('onboarding locale', () => {
  it('renders the English copy when the active locale is en', () => {
    setLocale('en');
    render(<OnboardingApp />);

    expect(screen.getByText('by GoRakudo')).toBeInTheDocument();
    expect(
      screen.getByText(
        '*By pressing "Sign in" you agree to our terms and conditions, written or otherwise.',
      ),
    ).toBeInTheDocument();
  });

  it('renders the Indonesian copy when the active locale is id', () => {
    setLocale('id');
    render(<OnboardingApp />);

    expect(screen.getByText('oleh GoRakudo')).toBeInTheDocument();
    clickDiscord();
    expect(screen.getByLabelText('Nama Panggilan')).toBeInTheDocument();
    expect(screen.getByLabelText('Nama Pengguna')).toBeInTheDocument();
    expect(screen.getByLabelText('Password')).toBeInTheDocument();
    expect(screen.getByTestId('onboarding-submit-account')).toHaveTextContent('Lanjutkan');
  });
});
