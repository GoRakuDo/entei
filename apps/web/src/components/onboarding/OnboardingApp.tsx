/**
 * OnboardingApp — first-run onboarding mock (`/onboarding/`).
 * ---------------------------------------------------------------------------
 * UI + step flow ONLY. Backend (Discord OAuth, key derivation, encrypted
 * password storage) is intentionally not wired here; a later pass connects
 * the steps. The mock surface is:
 *   - welcome → account confirmation → password (new | restore) → complete
 *   - Discord login button simply advances to the account step
 *   - mock profile values come from the dictionary (local avatar `/avatars/1.webp`)
 *   - `?mode=restore` starts the password step in restore mode, and a small
 *     labelled mock toggle in the corner switches new/restore at any time
 *   - password validation: 8+ chars, plus confirm-match in new mode
 *
 * Follows the app language via `document.documentElement.lang` and the
 * `entei:locale-change` CustomEvent (same contract as TrackerDashboard).
 */
import { useEffect, useMemo, useState } from 'react';
import { ArrowLeft, Check } from 'lucide-react';
import { SettingsButton } from '@/components/settings/SettingsButton';
import { getDictionary } from '@i18n/index';
import type { Dictionary, Locale } from '@i18n/types';
import { LOCALE_CHANGE_EVENT, type LocaleChangeDetail } from '@i18n/locale-events';
import '@styles/onboarding.css';

type Step = 'welcome' | 'account' | 'password' | 'complete';
type PasswordMode = 'new' | 'restore';

const STEPS: readonly Step[] = ['welcome', 'account', 'password', 'complete'];
const MIN_PASSWORD_LENGTH = 8;
const BRAND_NAME = 'Entei';
const MOCK_AVATAR_SRC = '/avatars/1.webp';
// Mock Discord identity (not localized copy — a later pass replaces this with OAuth).
const MOCK_USERNAME = 'yosia';
const MOCK_DISPLAY_NAME = 'Yosia';
const MOCK_NICKNAME = 'Yosia';

export interface OnboardingAppProps {
  /** Navigation hook (defaults to a real same-tab navigation). Tests inject a spy. */
  onNavigate?: (path: string) => void;
}

function getInitialLocale(): Locale {
  const lang = typeof document !== 'undefined' ? document.documentElement.lang : '';
  if (lang === 'ja' || lang === 'en') return lang;
  return 'id';
}

function getInitialPasswordMode(): PasswordMode {
  if (typeof window === 'undefined') return 'new';
  const params = new URLSearchParams(window.location.search);
  return params.get('mode') === 'restore' ? 'restore' : 'new';
}

function defaultNavigate(path: string): void {
  window.location.href = path;
}

export function OnboardingApp({ onNavigate = defaultNavigate }: OnboardingAppProps) {
  const [locale, setLocale] = useState<Locale>(getInitialLocale);
  const [step, setStep] = useState<Step>('welcome');
  const [passwordMode, setPasswordMode] = useState<PasswordMode>(getInitialPasswordMode);
  const [nickname, setNickname] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const handler = (e: Event) => {
      const detail = (e as CustomEvent<LocaleChangeDetail>).detail;
      if (detail?.locale) setLocale(detail.locale);
    };
    window.addEventListener(LOCALE_CHANGE_EVENT, handler);
    return () => window.removeEventListener(LOCALE_CHANGE_EVENT, handler);
  }, []);

  const dict = useMemo<Dictionary>(() => getDictionary(locale), [locale]);
  const t = dict.onboarding;

  const displayNickname = nickname.trim() || MOCK_NICKNAME;
  const stepIndex = STEPS.indexOf(step);
  const stepText = t.stepOf
    .replace('{current}', String(stepIndex + 1))
    .replace('{total}', String(STEPS.length));

  const goToWelcome = () => {
    setError(null);
    setStep('welcome');
  };

  const goToAccount = () => {
    setError(null);
    setStep('account');
  };

  const goToPassword = () => {
    setError(null);
    setPassword('');
    setConfirm('');
    setStep('password');
  };

  const submitPassword = () => {
    if (password.length < MIN_PASSWORD_LENGTH) {
      setError(t.passwordTooShort);
      return;
    }
    if (passwordMode === 'new' && confirm !== password) {
      setError(t.passwordMismatch);
      return;
    }
    setError(null);
    setStep('complete');
  };

  const selectMode = (mode: PasswordMode) => {
    setPasswordMode(mode);
    setError(null);
    setPassword('');
    setConfirm('');
  };

  return (
    <div className="entei-onboarding-root">
      <div className="entei-onboarding-card">
        <header className="entei-onboarding-progress" aria-label={t.stepAriaLabel}>
          <ol className="entei-onboarding-dots">
            {STEPS.map((s, index) => (
              <li
                key={s}
                className="entei-onboarding-dot"
                data-state={
                  index < stepIndex ? 'done' : index === stepIndex ? 'current' : 'todo'
                }
                aria-current={index === stepIndex ? 'step' : undefined}
              />
            ))}
          </ol>
          <span className="entei-onboarding-step-label">{stepText}</span>
        </header>

        <div key={step} className="entei-onboarding-step">
          {step === 'welcome' && (
            <section className="entei-onboarding-section" data-testid="onboarding-step-welcome">
              <div className="entei-onboarding-brand">
                <img
                  className="entei-onboarding-emblem"
                  src="/brand/emblem.svg"
                  width={48}
                  height={48}
                  alt=""
                  aria-hidden="true"
                />
                <span className="entei-onboarding-wordmark">{BRAND_NAME}</span>
              </div>
              <h1 className="entei-onboarding-title">{t.welcomeTitle}</h1>
              <p className="entei-onboarding-description">{t.welcomeDescription}</p>
              <div className="entei-onboarding-actions">
                <SettingsButton fullWidth onClick={goToAccount}>
                  {t.discordLogin}
                </SettingsButton>
                <a
                  className="entei-onboarding-skip"
                  href="/"
                  onClick={(e) => {
                    e.preventDefault();
                    onNavigate('/');
                  }}
                >
                  {t.skipForNow}
                </a>
              </div>
            </section>
          )}

          {step === 'account' && (
            <section className="entei-onboarding-section" data-testid="onboarding-step-account">
              <h1 className="entei-onboarding-title">{t.accountTitle}</h1>
              <div className="entei-onboarding-profile">
                <img
                  className="entei-onboarding-avatar"
                  src={MOCK_AVATAR_SRC}
                  width={64}
                  height={64}
                  alt={t.avatarAlt}
                />
                <div className="entei-onboarding-profile-text">
                  <span className="entei-onboarding-display-name" data-testid="onboarding-display-name">
                    {MOCK_DISPLAY_NAME}
                  </span>
                  <span className="entei-onboarding-confirm">{t.accountConfirm}</span>
                </div>
              </div>

              <div className="entei-onboarding-field">
                <label className="entei-onboarding-label" htmlFor="onboarding-username">
                  {t.usernameLabel}
                </label>
                <input
                  id="onboarding-username"
                  className="entei-onboarding-input"
                  type="text"
                  value={MOCK_USERNAME}
                  readOnly
                  aria-describedby="onboarding-username-hint"
                />
                <p id="onboarding-username-hint" className="entei-onboarding-hint">
                  {t.usernameReadOnlyHint}
                </p>
              </div>

              <div className="entei-onboarding-field">
                <label className="entei-onboarding-label" htmlFor="onboarding-nickname">
                  {t.nicknameLabel}
                </label>
                <input
                  id="onboarding-nickname"
                  className="entei-onboarding-input"
                  type="text"
                  value={nickname}
                  placeholder={t.nicknamePlaceholder}
                  autoComplete="nickname"
                  onChange={(e) => setNickname(e.target.value)}
                  aria-describedby="onboarding-nickname-hint"
                />
                <p id="onboarding-nickname-hint" className="entei-onboarding-hint">
                  {t.nicknameHint}
                </p>
              </div>

              <div className="entei-onboarding-actions">
                <SettingsButton fullWidth onClick={goToPassword}>
                  {t.continue}
                </SettingsButton>
                <button type="button" className="entei-onboarding-back" onClick={goToWelcome}>
                  <ArrowLeft size={14} aria-hidden="true" />
                  <span>{t.back}</span>
                </button>
              </div>
            </section>
          )}

          {step === 'password' && (
            <section className="entei-onboarding-section" data-testid="onboarding-step-password">
              <h1 className="entei-onboarding-title">
                {passwordMode === 'new' ? t.passwordTitleNew : t.passwordTitleRestore}
              </h1>
              <p className="entei-onboarding-description">
                {passwordMode === 'new'
                  ? t.passwordDescriptionNew
                  : t.passwordDescriptionRestore}
              </p>

              <form
                className="entei-onboarding-form"
                onSubmit={(e) => {
                  e.preventDefault();
                  submitPassword();
                }}
              >
                <div className="entei-onboarding-field">
                  <label className="entei-onboarding-label" htmlFor="onboarding-password">
                    {t.passwordLabel}
                  </label>
                  <input
                    id="onboarding-password"
                    className="entei-onboarding-input"
                    type="password"
                    value={password}
                    placeholder={t.passwordPlaceholder}
                    autoComplete={passwordMode === 'new' ? 'new-password' : 'current-password'}
                    aria-invalid={error === t.passwordTooShort}
                    aria-describedby={error ? 'onboarding-password-error' : undefined}
                    onChange={(e) => {
                      setPassword(e.target.value);
                      if (error) setError(null);
                    }}
                  />
                </div>

                {passwordMode === 'new' && (
                  <div className="entei-onboarding-field">
                    <label className="entei-onboarding-label" htmlFor="onboarding-password-confirm">
                      {t.passwordConfirmLabel}
                    </label>
                    <input
                      id="onboarding-password-confirm"
                      className="entei-onboarding-input"
                      type="password"
                      value={confirm}
                      placeholder={t.passwordConfirmPlaceholder}
                      autoComplete="new-password"
                      aria-invalid={error === t.passwordMismatch}
                      aria-describedby={error ? 'onboarding-password-error' : undefined}
                      onChange={(e) => {
                        setConfirm(e.target.value);
                        if (error) setError(null);
                      }}
                    />
                  </div>
                )}

                {passwordMode === 'new' && (
                  <p className="entei-onboarding-notice">{t.passwordNotice}</p>
                )}

                {error && (
                  <p
                    id="onboarding-password-error"
                    className="entei-onboarding-error"
                    role="alert"
                  >
                    {error}
                  </p>
                )}

                <div className="entei-onboarding-actions">
                  <SettingsButton type="submit" fullWidth>
                    {t.continue}
                  </SettingsButton>
                  <button type="button" className="entei-onboarding-back" onClick={goToAccount}>
                    <ArrowLeft size={14} aria-hidden="true" />
                    <span>{t.back}</span>
                  </button>
                </div>
              </form>
            </section>
          )}

          {step === 'complete' && (
            <section className="entei-onboarding-section" data-testid="onboarding-step-complete">
              <div className="entei-onboarding-check" aria-hidden="true">
                <Check size={32} strokeWidth={2.5} />
              </div>
              <h1 className="entei-onboarding-title">{t.completeTitle}</h1>
              <p className="entei-onboarding-description">{t.completeDescription}</p>
              <p className="entei-onboarding-greeting" data-testid="onboarding-complete-name">
                {t.completeGreeting.replace('{name}', displayNickname)}
              </p>
              <div className="entei-onboarding-actions">
                <SettingsButton fullWidth onClick={() => onNavigate('/')}>
                  {t.start}
                </SettingsButton>
              </div>
            </section>
          )}
        </div>
      </div>

      <div
        className="entei-onboarding-mock"
        role="group"
        aria-label={t.mockToggleLabel}
        data-testid="onboarding-mock-toggle"
      >
        <span className="entei-onboarding-mock-label">MOCK</span>
        <button
          type="button"
          className="entei-onboarding-mock-btn"
          aria-pressed={passwordMode === 'new'}
          onClick={() => selectMode('new')}
        >
          {t.mockModeNew}
        </button>
        <button
          type="button"
          className="entei-onboarding-mock-btn"
          aria-pressed={passwordMode === 'restore'}
          onClick={() => selectMode('restore')}
        >
          {t.mockModeRestore}
        </button>
      </div>
    </div>
  );
}

export default OnboardingApp;
