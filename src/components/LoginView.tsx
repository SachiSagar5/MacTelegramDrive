import React, { useState } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  ArrowRight,
  FolderOpen,
  HardDrive,
  KeyRound,
  Moon,
  Phone,
  ShieldCheck,
  Sun,
} from 'lucide-react';
import type { AuthConfigResponse, DriveItem, TelegramAccountInfo, WebDavMountInfo } from '../types/drive';
import { sendTelegramCode, verifyTelegramCode } from '../services/driveApi';
import { isLocalFolderMountSupported } from '../services/localMacMount';
import { TeleMountMark } from './FileIcons';

interface LoginViewProps {
  authConfig: AuthConfigResponse | null;
  darkMode: boolean;
  onToggleTheme: () => void;
  onAuthenticated: (payload: {
    token: string;
    account: TelegramAccountInfo;
    items: DriveItem[];
    lastSyncedAt: string;
    mountInfo: WebDavMountInfo | null;
  }) => void;
  onOpenLocalMacFolder: () => Promise<void>;
}

type AuthStep = 'phone' | 'code' | 'password';

export function LoginView({
  authConfig,
  darkMode,
  onToggleTheme,
  onAuthenticated,
  onOpenLocalMacFolder,
}: LoginViewProps) {
  const [step, setStep] = useState<AuthStep>('phone');
  const [phone, setPhone] = useState('');
  const [authFlowId, setAuthFlowId] = useState('');
  const [normalizedPhone, setNormalizedPhone] = useState('');
  const [code, setCode] = useState('');
  const [password, setPassword] = useState('');
  const [loading, setLoading] = useState(false);
  const [localLoading, setLocalLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const telegramConfigured = authConfig?.telegramConfigured ?? true;
  const localMountSupported = isLocalFolderMountSupported();

  async function handleSendCode(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      const res = await sendTelegramCode(phone);
      setAuthFlowId(res.authFlowId);
      setNormalizedPhone(res.phoneNumber);
      setStep('code');
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Unable to send Telegram login code.');
    } finally {
      setLoading(false);
    }
  }

  async function handleVerifyCode(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      const res = await verifyTelegramCode(authFlowId, code, step === 'password' ? password : undefined);
      if (res.requiresPassword) {
        setStep('password');
        return;
      }
      onAuthenticated({
        token: res.token,
        account: res.account,
        items: res.items,
        lastSyncedAt: res.lastSyncedAt,
        mountInfo: res.mountInfo,
      });
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Verification failed. Please check the code and try again.');
    } finally {
      setLoading(false);
    }
  }

  async function handleMountLocal() {
    setError(null);
    setLocalLoading(true);
    try {
      await onOpenLocalMacFolder();
    } catch (err: unknown) {
      if (err instanceof Error && err.name !== 'AbortError') {
        setError(err.message);
      }
    } finally {
      setLocalLoading(false);
    }
  }

  return (
    <div className="min-h-screen flex flex-col bg-[#F5F6F8] dark:bg-[#141518] text-[#111827] dark:text-[#F3F4F6]">
      <header className="w-full max-w-[1200px] mx-auto px-6 py-5 flex items-center justify-between gap-8">
        <div className="flex items-center gap-2.5 whitespace-nowrap shrink-0">
          <TeleMountMark className="w-7 h-7" />
          <span className="text-[17px] font-semibold tracking-tight font-[family-name:var(--font-display)]">
            TeleMount
          </span>
        </div>

        <nav className="hidden md:flex items-center gap-6 text-sm text-[#4B5563] dark:text-[#9CA3AF]">
          <span className="whitespace-nowrap shrink-0">Telegram MTProto Sync</span>
          <span className="whitespace-nowrap shrink-0">macOS Finder WebDAV</span>
          <span className="whitespace-nowrap shrink-0">Local Folder Mount</span>
        </nav>

        <button
          type="button"
          onClick={onToggleTheme}
          className="inline-flex items-center gap-2 px-3 py-1.5 text-xs font-medium rounded-lg border border-[#E5E7EB] dark:border-[#2A2C32] bg-white dark:bg-[#1C1D21] text-[#374151] dark:text-[#D1D5DB] hover:bg-[#F9FAFB] dark:hover:bg-[#23252B] transition-colors whitespace-nowrap shrink-0"
          aria-label="Toggle color theme"
        >
          {darkMode ? <Sun className="w-3.5 h-3.5" /> : <Moon className="w-3.5 h-3.5" />}
          <span>{darkMode ? 'Light' : 'Dark'}</span>
        </button>
      </header>

      <main className="flex-1 flex items-center justify-center px-6 py-10">
        <div className="w-full max-w-[1080px] grid grid-cols-1 lg:grid-cols-12 gap-12 items-stretch">
          {/* Left architectural overview column */}
          <div className="lg:col-span-6 flex flex-col justify-center space-y-8 py-2">
            <div className="space-y-4">
              <p className="text-sm font-medium text-[#007AFF] dark:text-[#3898FF]">
                macOS Drive for Telegram
              </p>
              <h1 className="text-3xl sm:text-4xl font-semibold tracking-tight leading-[1.15] text-[#111827] dark:text-[#F9FAFB] [text-wrap:balance]">
                Access your Telegram cloud like a mounted Mac drive.
              </h1>
              <p className="text-[15px] leading-relaxed text-[#4B5563] dark:text-[#9CA3AF] max-w-lg">
                Sign in with your Telegram phone number to browse nested folders, edit documents inline, upload files from your Mac, and mount directly into macOS Finder via WebDAV.
              </p>
            </div>

            <div className="border-t border-[#E5E7EB] dark:border-[#2A2C32] pt-6 space-y-5">
              <div className="flex items-start gap-3.5">
                <div className="w-8 h-8 rounded-lg bg-white dark:bg-[#1C1D21] border border-[#E5E7EB] dark:border-[#2A2C32] flex items-center justify-center shrink-0 mt-0.5">
                  <HardDrive className="w-4 h-4 text-[#007AFF]" />
                </div>
                <div>
                  <h2 className="text-sm font-semibold text-[#111827] dark:text-[#F3F4F6]">
                    Native macOS Finder Volume
                  </h2>
                  <p className="text-xs leading-relaxed text-[#6B7280] dark:text-[#9CA3AF] mt-0.5">
                    Mount your drive at <span className="font-mono">~/TeleMount</span> using Finder Connect to Server (Cmd+K) or link a local Mac directory for two-way sync.
                  </p>
                </div>
              </div>

              <div className="flex items-start gap-3.5">
                <div className="w-8 h-8 rounded-lg bg-white dark:bg-[#1C1D21] border border-[#E5E7EB] dark:border-[#2A2C32] flex items-center justify-center shrink-0 mt-0.5">
                  <ShieldCheck className="w-4 h-4 text-[#007AFF]" />
                </div>
                <div>
                  <h2 className="text-sm font-semibold text-[#111827] dark:text-[#F3F4F6]">
                    Private Channel Storage Index
                  </h2>
                  <p className="text-xs leading-relaxed text-[#6B7280] dark:text-[#9CA3AF] mt-0.5">
                    Files and folder hierarchy are stored directly inside your own private Telegram channel and stay synced across every Mac and phone.
                  </p>
                </div>
              </div>
            </div>
          </div>

          {/* Right sign-in panel */}
          <div className="lg:col-span-6 flex items-center">
            <div className="w-full bg-white dark:bg-[#1C1D21] border border-[#E5E7EB] dark:border-[#2A2C32] rounded-xl p-8 space-y-6">
              <div>
                <h2 className="text-lg font-semibold text-[#111827] dark:text-[#F9FAFB]">
                  {step === 'phone' && 'Sign in with Telegram'}
                  {step === 'code' && 'Enter verification code'}
                  {step === 'password' && 'Two-step verification'}
                </h2>
                <p className="text-sm text-[#6B7280] dark:text-[#9CA3AF] mt-1">
                  {step === 'phone' && 'Use the phone number registered to your Telegram account.'}
                  {step === 'code' && `We sent a login code to your Telegram app for ${normalizedPhone}.`}
                  {step === 'password' && 'Your Telegram account has a cloud password enabled.'}
                </p>
              </div>

              {!telegramConfigured && (
                <div className="rounded-lg border border-[#F59E0B]/40 bg-[#FFFBEB] dark:bg-[#292114] p-4 text-xs text-[#92400E] dark:text-[#FCD34D] space-y-1.5">
                  <div className="flex items-center gap-2 font-semibold">
                    <AlertCircle className="w-4 h-4 shrink-0" />
                    <span>Telegram API secrets required for cloud sign-in</span>
                  </div>
                  <p className="leading-relaxed">
                    Add <span className="font-mono">TELEGRAM_API_ID</span> and{' '}
                    <span className="font-mono">TELEGRAM_API_HASH</span> from{' '}
                    <span className="font-mono">my.telegram.org/apps</span> in Settings → Secrets, then reload. You can still mount a local Mac folder below right now.
                  </p>
                </div>
              )}

              {error && (
                <div
                  role="alert"
                  className="rounded-lg border border-[#DC2626]/30 bg-[#FEF2F2] dark:bg-[#2A1718] px-3.5 py-2.5 text-xs text-[#B91C1C] dark:text-[#FCA5A5] flex items-start gap-2"
                >
                  <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                  <span>{error}</span>
                </div>
              )}

              {step === 'phone' && (
                <form onSubmit={handleSendCode} className="space-y-4">
                  <div className="space-y-1.5">
                    <label
                      htmlFor="tg-phone"
                      className="block text-xs font-medium text-[#374151] dark:text-[#D1D5DB]"
                    >
                      Telegram Phone Number
                    </label>
                    <div className="relative">
                      <Phone className="w-4 h-4 text-[#9CA3AF] absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                      <input
                        id="tg-phone"
                        type="tel"
                        required
                        autoComplete="tel"
                        placeholder="+1 415 555 0199"
                        value={phone}
                        onChange={(e) => setPhone(e.target.value)}
                        className="w-full pl-10 pr-3.5 py-2.5 text-sm font-mono tabular-nums rounded-lg border border-[#D1D5DB] dark:border-[#343740] bg-[#F9FAFB] dark:bg-[#141518] text-[#111827] dark:text-[#F9FAFB] placeholder:text-[#9CA3AF] focus:outline-none focus:ring-2 focus:ring-[#007AFF]/40 focus:border-[#007AFF]"
                      />
                    </div>
                    <p className="text-xs text-[#6B7280] dark:text-[#9CA3AF]">
                      Include your country code (for example, +1, +44, +91).
                    </p>
                  </div>

                  <button
                    type="submit"
                    disabled={loading || !phone.trim()}
                    className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 text-sm font-medium text-white bg-[#007AFF] hover:bg-[#0066D6] disabled:opacity-50 disabled:cursor-not-allowed rounded-lg transition-colors whitespace-nowrap"
                  >
                    <span>{loading ? 'Sending code...' : 'Send Login Code'}</span>
                    <ArrowRight className="w-4 h-4" />
                  </button>
                </form>
              )}

              {(step === 'code' || step === 'password') && (
                <form onSubmit={handleVerifyCode} className="space-y-4">
                  {step === 'code' ? (
                    <div className="space-y-1.5">
                      <label
                        htmlFor="tg-code"
                        className="block text-xs font-medium text-[#374151] dark:text-[#D1D5DB]"
                      >
                        Login Code
                      </label>
                      <input
                        id="tg-code"
                        type="text"
                        inputMode="numeric"
                        required
                        autoFocus
                        placeholder="12345"
                        value={code}
                        onChange={(e) => setCode(e.target.value)}
                        className="w-full px-3.5 py-2.5 text-base tracking-[0.2em] font-mono tabular-nums rounded-lg border border-[#D1D5DB] dark:border-[#343740] bg-[#F9FAFB] dark:bg-[#141518] text-[#111827] dark:text-[#F9FAFB] placeholder:tracking-normal placeholder:text-[#9CA3AF] focus:outline-none focus:ring-2 focus:ring-[#007AFF]/40 focus:border-[#007AFF]"
                      />
                    </div>
                  ) : (
                    <div className="space-y-1.5">
                      <label
                        htmlFor="tg-password"
                        className="block text-xs font-medium text-[#374151] dark:text-[#D1D5DB]"
                      >
                        Telegram Cloud Password
                      </label>
                      <div className="relative">
                        <KeyRound className="w-4 h-4 text-[#9CA3AF] absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                        <input
                          id="tg-password"
                          type="password"
                          required
                          autoFocus
                          placeholder="Enter your 2FA password"
                          value={password}
                          onChange={(e) => setPassword(e.target.value)}
                          className="w-full pl-10 pr-3.5 py-2.5 text-sm rounded-lg border border-[#D1D5DB] dark:border-[#343740] bg-[#F9FAFB] dark:bg-[#141518] text-[#111827] dark:text-[#F9FAFB] placeholder:text-[#9CA3AF] focus:outline-none focus:ring-2 focus:ring-[#007AFF]/40 focus:border-[#007AFF]"
                        />
                      </div>
                    </div>
                  )}

                  <div className="flex items-center gap-3">
                    <button
                      type="button"
                      onClick={() => {
                        setStep('phone');
                        setCode('');
                        setPassword('');
                        setError(null);
                      }}
                      className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2.5 text-sm font-medium rounded-lg border border-[#E5E7EB] dark:border-[#2A2C32] text-[#374151] dark:text-[#D1D5DB] hover:bg-[#F9FAFB] dark:hover:bg-[#23252B] transition-colors whitespace-nowrap"
                    >
                      <ArrowLeft className="w-4 h-4" />
                      <span>Back</span>
                    </button>

                    <button
                      type="submit"
                      disabled={loading || (step === 'code' ? !code.trim() : !password.trim())}
                      className="flex-1 inline-flex items-center justify-center gap-2 px-4 py-2.5 text-sm font-medium text-white bg-[#007AFF] hover:bg-[#0066D6] disabled:opacity-50 disabled:cursor-not-allowed rounded-lg transition-colors whitespace-nowrap"
                    >
                      <span>{loading ? 'Verifying...' : 'Mount Telegram Drive'}</span>
                      <ArrowRight className="w-4 h-4" />
                    </button>
                  </div>
                </form>
              )}

              <div className="border-t border-[#E5E7EB] dark:border-[#2A2C32] pt-5 space-y-3">
                <div className="flex items-center justify-between text-xs text-[#6B7280] dark:text-[#9CA3AF]">
                  <span>Or browse and edit a real local Mac folder directly</span>
                </div>
                <button
                  type="button"
                  onClick={handleMountLocal}
                  disabled={localLoading || !localMountSupported}
                  className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 text-sm font-medium rounded-lg border border-[#D1D5DB] dark:border-[#343740] bg-[#F9FAFB] dark:bg-[#141518] text-[#111827] dark:text-[#F3F4F6] hover:bg-[#F3F4F6] dark:hover:bg-[#23252B] disabled:opacity-50 transition-colors whitespace-nowrap"
                >
                  <FolderOpen className="w-4 h-4 text-[#007AFF]" />
                  <span>
                    {localLoading
                      ? 'Opening Mac folder picker...'
                      : localMountSupported
                        ? 'Open Local Mac Folder'
                        : 'Local Folder Picker Requires Chrome / Edge / Arc'}
                  </span>
                </button>
              </div>
            </div>
          </div>
        </div>
      </main>
    </div>
  );
}
