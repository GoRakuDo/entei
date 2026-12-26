/**
 * Onboarding mock — behavioral tests (`/onboarding/`).
 * ---------------------------------------------------------------------------
 * Covers:
 * - Welcome → account → home navigation (no completion screen)
 * - `?mode=restore` opens the "Welcome back" variant with a single password
 * - No manual mode toggle: the step is auto-detected after Discord sign-in
 * - Red field-label validation: password < 8 chars, empty password
 * - Enter submits the form (the submit button lives inside `<form>`)
 * - Focus lands on the step's first field; errors reach screen readers via `role="alert"`
 * - Locale follow-through (`entei:locale-change` / `documentElement.lang`)
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { OnboardingApp } from '@/components/onboarding/OnboardingApp';
import {
  PROFILE_STORAGE_KEY,
  readLocalProfile,
} from '@/features/player/profile/profile-store';
import { FREENET_HANDLE_MAX_BYTES } from '@/features/timeline/freenet-handle';

const onboardingCss = readFileSync(
  resolve(process.cwd(), 'src/styles/onboarding.css'),
  'utf8',
);

/** Declaration body of the rule whose selector list starts with `selector`. */
function cssBlock(css: string, selector: string): string {
  const start = css.indexOf(selector);
  expect(start, `rule starting at ${selector}`).toBeGreaterThanOrEqual(0);
  const open = css.indexOf('{', start);
  const close = css.indexOf('}', open);
  expect(close, `closing brace for ${selector}`).toBeGreaterThan(open);
  return css.slice(open + 1, close).trim().replace(/;$/, '');
}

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
  localStorage.removeItem(PROFILE_STORAGE_KEY);
  document.documentElement.lang = '';
});

function clickDiscord() {
  fireEvent.click(screen.getByTestId('onboarding-discord-button'));
}

/** The red field label (the same copy also lives in the SR-only alert region). */
function labelText(text: string) {
  return screen.getByText(text, { selector: 'label' });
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
    expect(screen.getByText('GoRakuDo 作')).toBeInTheDocument();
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

  it('caps the username field at the 24-byte handle cap', () => {
    render(<OnboardingApp />);

    clickDiscord();
    expect(FREENET_HANDLE_MAX_BYTES).toBe(24);
    expect(screen.getByLabelText('ユーザー名')).toHaveAttribute(
      'maxLength',
      String(FREENET_HANDLE_MAX_BYTES),
    );
  });

  it('exposes the wordmark as the page heading', () => {
    render(<OnboardingApp />);

    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('ENTEI');
  });

  it('moves focus to the first field when the step changes', () => {
    render(<OnboardingApp />);

    clickDiscord();
    expect(document.activeElement).toBe(screen.getByLabelText('ニックネーム'));
  });

  it('offers no skip control: onboarding must be completed to leave it', () => {
    const navigate = vi.fn();
    render(<OnboardingApp onNavigate={navigate} />);

    // There is no "skip / later" escape: the only way out is completing the
    // account or restore flow (which creates/unlocks the Freenet identity).
    expect(
      screen.queryByRole('button', { name: /スキップ|あとで|skip|later/i }),
    ).not.toBeInTheDocument();
    expect(screen.queryByText(/スキップ|あとで/)).not.toBeInTheDocument();
    expect(navigate).not.toHaveBeenCalled();

    // Advancing to the account step still offers no skip either; an invalid
    // submit stays on the step.
    clickDiscord();
    expect(
      screen.queryByRole('button', { name: /スキップ|あとで|skip|later/i }),
    ).not.toBeInTheDocument();
  });

  it('navigates home once the account form is valid', () => {
    const navigate = vi.fn();
    render(<OnboardingApp onNavigate={navigate} />);

    clickDiscord();
    fillAccount({ nickname: 'Yosia', username: 'yosiakefas', password: 'password123' });
    fireEvent.click(screen.getByTestId('onboarding-submit-account'));

    expect(navigate).toHaveBeenCalledWith('/');
    // The typed username is what gets saved (not the display-name slug).
    const profile = readLocalProfile();
    expect(profile.name).toBe('Yosia');
    expect(profile.username).toBe('yosiakefas');
  });
});

describe('onboarding account validation', () => {
  it('marks the password label red when shorter than 8 characters', () => {
    const navigate = vi.fn();
    render(<OnboardingApp onNavigate={navigate} />);

    clickDiscord();
    fillAccount({ nickname: 'Yosia', username: 'yosiakefas', password: 'short' });
    fireEvent.click(screen.getByTestId('onboarding-submit-account'));

    expect(navigate).not.toHaveBeenCalled();
    const label = labelText('パスワードが短すぎます');
    expect(label).toHaveAttribute('data-invalid', 'true');
    expect(screen.getByLabelText('パスワードが短すぎます')).toHaveAttribute(
      'aria-invalid',
      'true',
    );
  });

  it('submits with Enter because the button lives inside the form', () => {
    const navigate = vi.fn();
    render(<OnboardingApp onNavigate={navigate} />);

    clickDiscord();
    fillAccount({ nickname: 'Yosia', username: 'yosiakefas', password: 'password123' });

    const button = screen.getByTestId('onboarding-submit-account');
    const form = button.closest('form');
    expect(button).toHaveAttribute('type', 'submit');
    expect(form).not.toBeNull();

    // Implicit submission from a text input is a form submit event.
    fireEvent.submit(form!);
    expect(navigate).toHaveBeenCalledWith('/');
  });

  it('announces the error through a live region, not just the red label', () => {
    render(<OnboardingApp onNavigate={vi.fn()} />);

    clickDiscord();
    expect(screen.getByRole('alert').textContent).toBe('');

    fillAccount({ nickname: 'Yosia', username: 'yosiakefas', password: 'short' });
    fireEvent.click(screen.getByTestId('onboarding-submit-account'));

    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('パスワードが短すぎます');
    expect(alert).toHaveClass('entei-sr-only');
  });

  it('does not treat any username as taken without a Freenet identity runtime', () => {
    // The old mock constant (`yosia`) is gone: the taken check reads the real
    // handle contract, and a plain browser has no node to read it from. The
    // submit therefore proceeds for ANY username (fail-soft — the contract is
    // the authority and it is only reachable on desktop Tauri).
    const navigate = vi.fn();
    render(<OnboardingApp onNavigate={navigate} />);

    clickDiscord();
    fillAccount({ nickname: 'Yosia', username: 'yosia', password: 'password123' });
    fireEvent.click(screen.getByTestId('onboarding-submit-account'));

    expect(navigate).toHaveBeenCalledWith('/');
    expect(readLocalProfile().username).toBe('yosia');
  });

  it('clears the red state as soon as the field changes', () => {
    render(<OnboardingApp />);

    clickDiscord();
    fillAccount({ nickname: 'Yosia', username: 'yosiakefas', password: 'short' });
    fireEvent.click(screen.getByTestId('onboarding-submit-account'));
    expect(labelText('パスワードが短すぎます')).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('パスワードが短すぎます'), {
      target: { value: 'password123' },
    });
    expect(screen.getByLabelText('パスワード')).toBeInTheDocument();
  });

  it('checks the password length before anything remote is consulted', () => {
    const navigate = vi.fn();
    render(<OnboardingApp onNavigate={navigate} />);

    clickDiscord();
    fillAccount({ nickname: 'Yosia', username: 'yosiakefas', password: 'x' });
    fireEvent.click(screen.getByTestId('onboarding-submit-account'));

    expect(labelText('パスワードが短すぎます')).toBeInTheDocument();
    expect(navigate).not.toHaveBeenCalled();
  });

  it('marks the nickname label red and blocks the submit when the display name is empty', () => {
    const navigate = vi.fn();
    render(<OnboardingApp onNavigate={navigate} />);

    clickDiscord();
    fillAccount({ username: 'yosiakefas', password: 'password123' });
    fireEvent.click(screen.getByTestId('onboarding-submit-account'));

    expect(navigate).not.toHaveBeenCalled();
    const label = labelText('ニックネームを入力してください');
    expect(label).toHaveAttribute('data-invalid', 'true');
    expect(screen.getByLabelText('ニックネームを入力してください')).toHaveAttribute(
      'aria-invalid',
      'true',
    );
    expect(screen.getByRole('alert')).toHaveTextContent('ニックネームを入力してください');
    // No placeholder profile was saved on the way out.
    expect(readLocalProfile().name).toBe('');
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
    expect(labelText('パスワードを入力してください')).toHaveAttribute('data-invalid', 'true');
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

  it('focuses the password field on the restore step', () => {
    window.history.replaceState({}, '', '/onboarding/?mode=restore');
    render(<OnboardingApp />);

    clickDiscord();
    expect(document.activeElement).toBe(screen.getByLabelText('パスワード'));
  });

  it('toggles the password between hidden and visible', () => {
    render(<OnboardingApp />);

    clickDiscord();
    const field = screen.getByLabelText('パスワード') as HTMLInputElement;
    expect(field.type).toBe('password');

    const toggle = screen.getByTestId('onboarding-password-toggle');
    expect(toggle).toHaveAttribute('aria-label', 'パスワードを表示');

    fireEvent.click(toggle);
    expect(field.type).toBe('text');
    expect(toggle).toHaveAttribute('aria-pressed', 'true');
    expect(toggle).toHaveAttribute('aria-label', 'パスワードを隠す');

    fireEvent.click(toggle);
    expect(field.type).toBe('password');
  });

  it('renders no manual mode toggle on any step', () => {
    render(<OnboardingApp />);

    expect(screen.queryByTestId('onboarding-mock-toggle')).toBeNull();

    clickDiscord();
    expect(screen.getByTestId('onboarding-step-account')).toBeInTheDocument();
    expect(screen.queryByTestId('onboarding-mock-toggle')).toBeNull();
    // The step is not user-switchable: only the step's own controls exist.
    expect(screen.queryByRole('button', { name: '復元' })).toBeNull();
    expect(screen.queryByRole('button', { name: '新規' })).toBeNull();
  });

  it('focuses the first field without a toggle stealing tab order', () => {
    render(<OnboardingApp />);

    clickDiscord();
    const fields = screen.getAllByRole('textbox');
    expect(document.activeElement).toBe(fields[0]);
  });

  it('opens the restore step from ?mode=restore without any toggle', () => {
    window.history.replaceState({}, '', '/onboarding/?mode=restore');
    render(<OnboardingApp />);

    expect(screen.queryByTestId('onboarding-mock-toggle')).toBeNull();
    clickDiscord();
    expect(screen.getByTestId('onboarding-step-restore')).toBeInTheDocument();
    expect(screen.queryByTestId('onboarding-mock-toggle')).toBeNull();
  });
});

describe('onboarding password reveal (no double eye)', () => {
  it('hides the WebView2 native reveal and clear controls on onboarding inputs', () => {
    const declarations = cssBlock(onboardingCss, '.entei-onboarding-input::-ms-reveal');
    expect(declarations).toBe('display: none');
  });

  it('scopes the native-control hide to the onboarding inputs only', () => {
    // Every `::-ms-reveal` / `::-ms-clear` selector in the stylesheet must be
    // the onboarding input: a bare `input::-ms-reveal` would strip the native
    // eye from the whole app. Comments are stripped first — the rule's own
    // comment names both pseudo-elements.
    const withoutComments = onboardingCss.replace(/\/\*[\s\S]*?\*\//g, '');
    const selectorsWithNativeControls = withoutComments
      .split('\n')
      .filter((line) => /::-ms-(reveal|clear)/.test(line))
      .map((line) => line.trim().replace(/[{},]\s*$/, '').trim());
    expect(selectorsWithNativeControls).toEqual([
      '.entei-onboarding-input::-ms-reveal',
      '.entei-onboarding-input::-ms-clear',
    ]);
  });

  it('keeps our own reveal button alongside the password field', () => {
    render(<OnboardingApp />);
    clickDiscord();
    const toggle = screen.getByTestId('onboarding-password-toggle');
    expect(toggle).toHaveClass('entei-onboarding-reveal');
    expect(toggle).toHaveAttribute('type', 'button');
  });
});

describe('onboarding locale', () => {
  it('renders the English copy when the active locale is en', () => {
    setLocale('en');
    render(<OnboardingApp />);

    expect(screen.getByText('by GoRakuDo')).toBeInTheDocument();
    expect(
      screen.getByText(
        '*By pressing "Sign in" you agree to our terms and conditions, written or otherwise.',
      ),
    ).toBeInTheDocument();
  });

  it('renders the Indonesian copy when the active locale is id', () => {
    setLocale('id');
    render(<OnboardingApp />);

    expect(screen.getByText('oleh GoRakuDo')).toBeInTheDocument();
    clickDiscord();
    expect(screen.getByLabelText('Nama Panggilan')).toBeInTheDocument();
    expect(screen.getByLabelText('Nama Pengguna')).toBeInTheDocument();
    expect(screen.getByLabelText('Password')).toBeInTheDocument();
    expect(screen.getByTestId('onboarding-submit-account')).toHaveTextContent('Lanjutkan');
  });
});
