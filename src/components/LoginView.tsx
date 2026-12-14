import React, { useCallback, useEffect, useRef, useState } from 'react';
import QRCode from 'qrcode';
import {
  AlertCircle,
  ArrowLeft,
  ArrowRight,
  ArrowUpCircle,
  Check,
  Copy,
  Disc,
  Download,
  FolderOpen,
  HardDrive,
  KeyRound,
  Laptop,
  Moon,
  Phone,
  QrCode,
  RefreshCw,
  ShieldCheck,
  Sun,
} from 'lucide-react';
import type { AuthConfigResponse, DriveItem, TelegramAccountInfo, WebDavMountInfo } from '../types/drive';
import {
  DriveApiError,
  cancelTelegramQrLogin,
  downloadMacAppZip,
  downloadMacDmgBuilderScript,
  pollTelegramQrLogin,
  sendTelegramCode,
  startTelegramQrLogin,
  verifyTelegramCode,
  verifyTelegramQrPassword,
} from '../services/driveApi';
import { isLocalFolderMountSupported } from '../services/localMacMount';
import { TeleMountMark } from './FileIcons';

const DMG_RUN_CMD =
  'chmod +x ~/Downloads/Build-TeleMount-DMG.command && ~/Downloads/Build-TeleMount-DMG.command';

interface LoginViewProps {
  authConfig: AuthConfigResponse | null;
  darkMode: boolean;
  onToggleTheme: () => void;
  onAuthenticated: (payload: {
    account: TelegramAccountInfo;
    items: DriveItem[];
    lastSyncedAt: string;
    mountInfo: WebDavMountInfo | null;
  }) => void;
  onOpenLocalMacFolder: () => Promise<void>;
  topBanner?: React.ReactNode;
  updateAvailable?: boolean;
  checkingUpdate?: boolean;
  onCheckUpdate?: () => void;
}

type AuthMode = 'phone' | 'qr';
type AuthStep = 'phone' | 'code' | 'password';

export function LoginView({
  authConfig,
  darkMode,
  onToggleTheme,
  onAuthenticated,
  onOpenLocalMacFolder,
  topBanner,
  updateAvailable,
  checkingUpdate,
  onCheckUpdate,
}: LoginViewProps) {
  const [authMode, setAuthMode] = useState<AuthMode>('phone');
  const [step, setStep] = useState<AuthStep>('phone');
  const [phone, setPhone] = useState('');
  const [authFlowId, setAuthFlowId] = useState('');
  const [normalizedPhone, setNormalizedPhone] = useState('');
  const [code, setCode] = useState('');
  const [password, setPassword] = useState('');
  const [loading, setLoading] = useState(false);
  const [localLoading, setLocalLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [suggestQr, setSuggestQr] = useState(false);

  // QR Code login state
  const [qrFlowId, setQrFlowId] = useState('');
  const [qrDataUrl, setQrDataUrl] = useState('');
  const [qrLoading, setQrLoading] = useState(false);
  const [qrNeedsPassword, setQrNeedsPassword] = useState(false);
  const [qrPassword, setQrPassword] = useState('');
  const activeQrFlowRef = useRef('');

  // Public Mac App download state (works without login)
  const [macDownloadBusy, setMacDownloadBusy] = useState<'dmg' | 'zip' | null>(null);
  const [macDownloadDone, setMacDownloadDone] = useState<'dmg' | 'zip' | null>(null);
  const [macDownloadError, setMacDownloadError] = useState<string | null>(null);
  const [copiedCmd, setCopiedCmd] = useState(false);

  const telegramConfigured = authConfig?.telegramConfigured ?? true;
  const isDesktopMode = Boolean(authConfig?.desktopMode);
  const localMountSupported = isLocalFolderMountSupported();

  async function handleDownloadMacPackage(kind: 'dmg' | 'zip') {
    setMacDownloadBusy(kind);
    setMacDownloadError(null);
    try {
      if (kind === 'dmg') {
        await downloadMacDmgBuilderScript();
      } else {
        await downloadMacAppZip();
      }
      setMacDownloadDone(kind);
    } catch (err: unknown) {
      setMacDownloadError(err instanceof Error ? err.message : 'Unable to download macOS app package.');
    } finally {
      setMacDownloadBusy(null);
    }
  }

  const renderQrImage = useCallback(async (qrUrl: string) => {
    const dataUrl = await QRCode.toDataURL(qrUrl, {
      width: 220,
      margin: 2,
      color: { dark: '#111827', light: '#FFFFFF' },
      errorCorrectionLevel: 'M',
    });
    setQrDataUrl(dataUrl);
  }, []);

  const beginQrFlow = useCallback(async () => {
    setError(null);
    setSuggestQr(false);
    setQrNeedsPassword(false);
    setQrPassword('');
    setQrLoading(true);
    if (activeQrFlowRef.current) {
      const prev = activeQrFlowRef.current;
      activeQrFlowRef.current = '';
      cancelTelegramQrLogin(prev).catch(() => undefined);
    }
    try {
      const res = await startTelegramQrLogin();
      activeQrFlowRef.current = res.qrFlowId;
      setQrFlowId(res.qrFlowId);
      await renderQrImage(res.qrUrl);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Unable to generate Telegram QR login code.');
    } finally {
      setQrLoading(false);
    }
  }, [renderQrImage]);

  useEffect(() => {
    if (authMode === 'qr' && telegramConfigured) {
      beginQrFlow();
    } else if (authMode !== 'qr' && activeQrFlowRef.current) {
      const prev = activeQrFlowRef.current;
      activeQrFlowRef.current = '';
      setQrFlowId('');
      setQrDataUrl('');
      setQrNeedsPassword(false);
      cancelTelegramQrLogin(prev).catch(() => undefined);
    }
  }, [authMode, telegramConfigured, beginQrFlow]);

  useEffect(() => {
    return () => {
      if (activeQrFlowRef.current) {
        cancelTelegramQrLogin(activeQrFlowRef.current).catch(() => undefined);
      }
    };
  }, []);

  useEffect(() => {
    if (authMode !== 'qr' || !qrFlowId || qrNeedsPassword) return;
    let cancelled = false;
    let lastUrl = '';

    const interval = window.setInterval(async () => {
      if (cancelled) return;
      try {
        const status = await pollTelegramQrLogin(qrFlowId);
        if (cancelled) return;

        if (status.status === 'authorized') {
          activeQrFlowRef.current = '';
          window.clearInterval(interval);
          onAuthenticated({
            account: status.account,
            items: status.items,
            lastSyncedAt: status.lastSyncedAt,
            mountInfo: status.mountInfo,
          });
          return;
        }

        if (status.status === 'needs_password') {
          window.clearInterval(interval);
          setQrNeedsPassword(true);
          setError(null);
          return;
        }

        if (status.status === 'expired') {
          window.clearInterval(interval);
          activeQrFlowRef.current = '';
          setQrFlowId('');
          setError(status.error || 'QR code expired. Click Refresh QR Code to try again.');
          return;
        }

        if (status.status === 'pending' && status.qrUrl && status.qrUrl !== lastUrl) {
          lastUrl = status.qrUrl;
          await renderQrImage(status.qrUrl);
        }
      } catch {
        // Ignore transient poll errors; next tick retries automatically
      }
    }, 2000);

    return () => {
      cancelled = true;
      window.clearInterval(interval);
    };
  }, [authMode, qrFlowId, qrNeedsPassword, onAuthenticated, renderQrImage]);

  async function handleSendCode(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setSuggestQr(false);
    setLoading(true);
    try {
      const res = await sendTelegramCode(phone);
      setAuthFlowId(res.authFlowId);
      setNormalizedPhone(res.phoneNumber);
      setStep('code');
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Unable to send Telegram login code.');
      if (err instanceof DriveApiError && err.suggestQr) {
        setSuggestQr(true);
      }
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

  async function handleVerifyQrPassword(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      const res = await verifyTelegramQrPassword(qrFlowId, qrPassword);
      activeQrFlowRef.current = '';
      onAuthenticated({
        account: res.account,
        items: res.items,
        lastSyncedAt: res.lastSyncedAt,
        mountInfo: res.mountInfo,
      });
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Two-step verification failed.');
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
      {topBanner}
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

        <div className="flex items-center gap-2.5 shrink-0">
          {isDesktopMode && onCheckUpdate && (
            <button
              type="button"
              onClick={onCheckUpdate}
              disabled={checkingUpdate}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border transition-colors whitespace-nowrap shrink-0 ${
                updateAvailable
                  ? 'border-[#007AFF] bg-[#007AFF] text-white hover:bg-[#0066D6]'
                  : 'border-[#E5E7EB] dark:border-[#2A2C32] bg-white dark:bg-[#1C1D21] text-[#374151] dark:text-[#D1D5DB] hover:bg-[#F9FAFB] dark:hover:bg-[#23252B]'
              }`}
            >
              <ArrowUpCircle className={`w-3.5 h-3.5 ${checkingUpdate ? 'animate-spin' : ''}`} />
              <span>
                {checkingUpdate
                  ? 'Checking...'
                  : updateAvailable
                    ? 'Update Available'
                    : 'Check Updates'}
              </span>
            </button>
          )}
          {!isDesktopMode && (
            <button
              type="button"
              onClick={() => handleDownloadMacPackage('dmg')}
              disabled={macDownloadBusy !== null}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg bg-[#007AFF] hover:bg-[#0066D6] disabled:opacity-50 text-white transition-colors whitespace-nowrap shrink-0"
            >
              <Download className="w-3.5 h-3.5" />
              <span>{macDownloadBusy === 'dmg' ? 'Preparing Mac App...' : 'Download Mac App'}</span>
            </button>
          )}
          <button
            type="button"
            onClick={onToggleTheme}
            className="inline-flex items-center gap-2 px-3 py-1.5 text-xs font-medium rounded-lg border border-[#E5E7EB] dark:border-[#2A2C32] bg-white dark:bg-[#1C1D21] text-[#374151] dark:text-[#D1D5DB] hover:bg-[#F9FAFB] dark:hover:bg-[#23252B] transition-colors whitespace-nowrap shrink-0"
            aria-label="Toggle color theme"
          >
            {darkMode ? <Sun className="w-3.5 h-3.5" /> : <Moon className="w-3.5 h-3.5" />}
            <span>{darkMode ? 'Light' : 'Dark'}</span>
          </button>
        </div>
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
                Sign in with your Telegram phone number or scan a QR code from the Telegram app to browse Saved Messages and private channels, edit documents inline, and mount directly on your Mac.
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
                    Mount your drive at <span className="font-mono">~/TeleMount</span> via WebDAV or link a live local Mac folder with automatic two-way sync.
                  </p>
                </div>
              </div>

              <div className="flex items-start gap-3.5">
                <div className="w-8 h-8 rounded-lg bg-white dark:bg-[#1C1D21] border border-[#E5E7EB] dark:border-[#2A2C32] flex items-center justify-center shrink-0 mt-0.5">
                  <ShieldCheck className="w-4 h-4 text-[#007AFF]" />
                </div>
                <div>
                  <h2 className="text-sm font-semibold text-[#111827] dark:text-[#F3F4F6]">
                    Private Channels &amp; Saved Messages
                  </h2>
                  <p className="text-xs leading-relaxed text-[#6B7280] dark:text-[#9CA3AF] mt-0.5">
                    Your existing Saved Messages, private channels, and dedicated TeleMount Drive folders stay organized and resumable across large transfers.
                  </p>
                </div>
              </div>
            </div>

            {/* Direct macOS Desktop App download card — works without signing in first */}
            {!isDesktopMode && (
              <div className="rounded-xl border border-[#E5E7EB] dark:border-[#2A2C32] bg-white dark:bg-[#1C1D21] p-5 space-y-4">
                <div className="flex items-start gap-3">
                  <div className="w-9 h-9 rounded-lg bg-[#007AFF]/10 border border-[#007AFF]/20 flex items-center justify-center shrink-0 mt-0.5">
                    <Laptop className="w-4.5 h-4.5 text-[#007AFF]" />
                  </div>
                  <div className="min-w-0 space-y-1">
                    <h2 className="text-sm font-semibold text-[#111827] dark:text-[#F9FAFB]">
                      Download TeleMount for macOS
                    </h2>
                    <p className="text-xs leading-relaxed text-[#6B7280] dark:text-[#9CA3AF]">
                      Install the standalone Mac desktop app without signing in here. Includes this full interface, direct media streaming, and automatic Finder mounting at <span className="font-mono">~/TeleMount</span>.
                    </p>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2.5">
                  <button
                    type="button"
                    onClick={() => handleDownloadMacPackage('dmg')}
                    disabled={macDownloadBusy !== null}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-white bg-[#007AFF] hover:bg-[#0066D6] disabled:opacity-50 rounded-lg transition-colors whitespace-nowrap"
                  >
                    <Disc className="w-3.5 h-3.5" />
                    <span>{macDownloadBusy === 'dmg' ? 'Preparing .dmg...' : 'Download .dmg Builder'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => handleDownloadMacPackage('zip')}
                    disabled={macDownloadBusy !== null}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-lg border border-[#D1D5DB] dark:border-[#343740] bg-[#F9FAFB] dark:bg-[#141518] text-[#111827] dark:text-[#F3F4F6] hover:bg-[#F3F4F6] dark:hover:bg-[#23252B] disabled:opacity-50 transition-colors whitespace-nowrap"
                  >
                    <Download className="w-3.5 h-3.5 text-[#007AFF]" />
                    <span>{macDownloadBusy === 'zip' ? 'Packing .zip...' : 'Download TeleMount.app (.zip)'}</span>
                  </button>
                </div>

                {macDownloadError && (
                  <p className="text-xs text-[#DC2626] dark:text-[#FCA5A5] flex items-center gap-1.5">
                    <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                    <span>{macDownloadError}</span>
                  </p>
                )}

                {macDownloadDone === 'dmg' && (
                  <div className="pt-3 border-t border-[#E5E7EB] dark:border-[#2A2C32] space-y-1.5">
                    <p className="text-[11px] font-medium text-[#111827] dark:text-[#F3F4F6]">
                      Downloaded <span className="font-mono">Build-TeleMount-DMG.command</span> — run once in Terminal to create and launch <span className="font-mono">TeleMount-macOS.dmg</span>:
                    </p>
                    <div className="flex items-center gap-2 rounded-md border border-[#E5E7EB] dark:border-[#2A2C32] bg-[#F9FAFB] dark:bg-[#141518] px-2.5 py-1.5">
                      <code className="text-[11px] font-mono text-[#111827] dark:text-[#F3F4F6] truncate flex-1">
                        {DMG_RUN_CMD}
                      </code>
                      <button
                        type="button"
                        onClick={() => {
                          navigator.clipboard.writeText(DMG_RUN_CMD).then(() => {
                            setCopiedCmd(true);
                            setTimeout(() => setCopiedCmd(false), 1800);
                          });
                        }}
                        className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-medium rounded border border-[#E5E7EB] dark:border-[#2A2C32] text-[#374151] dark:text-[#D1D5DB] hover:bg-white dark:hover:bg-[#23252B] shrink-0"
                      >
                        {copiedCmd ? (
                          <>
                            <Check className="w-3 h-3 text-[#16A34A]" />
                            <span>Copied</span>
                          </>
                        ) : (
                          <>
                            <Copy className="w-3 h-3" />
                            <span>Copy</span>
                          </>
                        )}
                      </button>
                    </div>
                  </div>
                )}

                {macDownloadDone === 'zip' && (
                  <p className="pt-3 border-t border-[#E5E7EB] dark:border-[#2A2C32] text-[11px] text-[#4B5563] dark:text-[#9CA3AF]">
                    Downloaded <span className="font-mono text-[#111827] dark:text-[#F3F4F6]">TeleMount-macOS.zip</span>. Double-click to unzip, then open <span className="font-mono text-[#111827] dark:text-[#F3F4F6]">Open-TeleMount.command</span> or <span className="font-mono text-[#111827] dark:text-[#F3F4F6]">TeleMount.app</span>.
                  </p>
                )}
              </div>
            )}
          </div>

          {/* Right sign-in panel */}
          <div className="lg:col-span-6 flex items-center">
            <div className="w-full bg-white dark:bg-[#1C1D21] border border-[#E5E7EB] dark:border-[#2A2C32] rounded-xl p-8 space-y-6">
              <div className="flex items-center justify-between gap-4">
                <div>
                  <h2 className="text-lg font-semibold text-[#111827] dark:text-[#F9FAFB]">
                    {authMode === 'qr'
                      ? qrNeedsPassword
                        ? 'Two-step verification'
                        : 'Scan QR with Telegram'
                      : step === 'phone'
                        ? 'Sign in with Telegram'
                        : step === 'code'
                          ? 'Enter verification code'
                          : 'Two-step verification'}
                  </h2>
                  <p className="text-sm text-[#6B7280] dark:text-[#9CA3AF] mt-1">
                    {authMode === 'qr'
                      ? qrNeedsPassword
                        ? 'Your Telegram account has a cloud password enabled.'
                        : 'Link instantly from your phone with zero SMS limits.'
                      : step === 'phone'
                        ? 'Use the phone number registered to your Telegram account.'
                        : step === 'code'
                          ? `We sent a login code to your Telegram app for ${normalizedPhone}.`
                          : 'Your Telegram account has a cloud password enabled.'}
                  </p>
                </div>
              </div>

              {/* Segmented Phone / QR switcher */}
              <div
                className="grid grid-cols-2 p-1 rounded-lg bg-[#F3F4F6] dark:bg-[#141518] border border-[#E5E7EB] dark:border-[#2A2C32]"
                role="tablist"
                aria-label="Telegram sign-in method"
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={authMode === 'phone'}
                  onClick={() => {
                    setAuthMode('phone');
                    setError(null);
                    setSuggestQr(false);
                  }}
                  className={`inline-flex items-center justify-center gap-2 py-2 px-3 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                    authMode === 'phone'
                      ? 'bg-white dark:bg-[#23252B] text-[#111827] dark:text-[#F9FAFB] shadow-xs'
                      : 'text-[#6B7280] dark:text-[#9CA3AF] hover:text-[#111827] dark:hover:text-[#F3F4F6]'
                  }`}
                >
                  <Phone className="w-3.5 h-3.5" />
                  <span>Phone Number</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={authMode === 'qr'}
                  onClick={() => {
                    setAuthMode('qr');
                    setError(null);
                    setSuggestQr(false);
                  }}
                  className={`inline-flex items-center justify-center gap-2 py-2 px-3 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                    authMode === 'qr'
                      ? 'bg-white dark:bg-[#23252B] text-[#111827] dark:text-[#F9FAFB] shadow-xs'
                      : 'text-[#6B7280] dark:text-[#9CA3AF] hover:text-[#111827] dark:hover:text-[#F3F4F6]'
                  }`}
                >
                  <QrCode className="w-3.5 h-3.5" />
                  <span>QR Code</span>
                </button>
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
                  className="rounded-lg border border-[#DC2626]/30 bg-[#FEF2F2] dark:bg-[#2A1718] px-3.5 py-3 text-xs text-[#B91C1C] dark:text-[#FCA5A5] space-y-2.5"
                >
                  <div className="flex items-start gap-2">
                    <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                    <span className="leading-relaxed">{error}</span>
                  </div>
                  {suggestQr && authMode === 'phone' && (
                    <button
                      type="button"
                      onClick={() => setAuthMode('qr')}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-[#007AFF] hover:bg-[#0066D6] rounded-md transition-colors whitespace-nowrap"
                    >
                      <QrCode className="w-3.5 h-3.5" />
                      <span>Sign in with QR Code instead</span>
                    </button>
                  )}
                </div>
              )}

              {authMode === 'qr' ? (
                qrNeedsPassword ? (
                  <form onSubmit={handleVerifyQrPassword} className="space-y-4">
                    <div className="space-y-1.5">
                      <label
                        htmlFor="tg-qr-password"
                        className="block text-xs font-medium text-[#374151] dark:text-[#D1D5DB]"
                      >
                        Telegram Cloud Password
                      </label>
                      <div className="relative">
                        <KeyRound className="w-4 h-4 text-[#9CA3AF] absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                        <input
                          id="tg-qr-password"
                          type="password"
                          required
                          autoFocus
                          placeholder="Enter your 2FA password"
                          value={qrPassword}
                          onChange={(e) => setQrPassword(e.target.value)}
                          className="w-full pl-10 pr-3.5 py-2.5 text-sm rounded-lg border border-[#D1D5DB] dark:border-[#343740] bg-[#F9FAFB] dark:bg-[#141518] text-[#111827] dark:text-[#F9FAFB] placeholder:text-[#9CA3AF] focus:outline-none focus:ring-2 focus:ring-[#007AFF]/40 focus:border-[#007AFF]"
                        />
                      </div>
                    </div>

                    <div className="flex items-center gap-3">
                      <button
                        type="button"
                        onClick={() => beginQrFlow()}
                        className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2.5 text-sm font-medium rounded-lg border border-[#E5E7EB] dark:border-[#2A2C32] text-[#374151] dark:text-[#D1D5DB] hover:bg-[#F9FAFB] dark:hover:bg-[#23252B] transition-colors whitespace-nowrap"
                      >
                        <ArrowLeft className="w-4 h-4" />
                        <span>New QR</span>
                      </button>
                      <button
                        type="submit"
                        disabled={loading || !qrPassword.trim()}
                        className="flex-1 inline-flex items-center justify-center gap-2 px-4 py-2.5 text-sm font-medium text-white bg-[#007AFF] hover:bg-[#0066D6] disabled:opacity-50 disabled:cursor-not-allowed rounded-lg transition-colors whitespace-nowrap"
                      >
                        <span>{loading ? 'Verifying...' : 'Mount Telegram Drive'}</span>
                        <ArrowRight className="w-4 h-4" />
                      </button>
                    </div>
                  </form>
                ) : (
                  <div className="space-y-4">
                    <div className="flex flex-col sm:flex-row items-center gap-5 p-4 rounded-xl border border-[#E5E7EB] dark:border-[#2A2C32] bg-[#F9FAFB] dark:bg-[#141518]">
                      <div className="w-[176px] h-[176px] rounded-lg bg-white border border-[#E5E7EB] flex items-center justify-center shrink-0 overflow-hidden">
                        {qrLoading ? (
                          <div className="flex flex-col items-center gap-2 text-xs text-[#6B7280]">
                            <RefreshCw className="w-5 h-5 animate-spin text-[#007AFF]" />
                            <span>Generating QR...</span>
                          </div>
                        ) : qrDataUrl ? (
                          <img
                            src={qrDataUrl}
                            alt="Telegram login QR code"
                            className="w-[168px] h-[168px] object-contain"
                          />
                        ) : (
                          <button
                            type="button"
                            onClick={() => beginQrFlow()}
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-[#007AFF] hover:underline"
                          >
                            <RefreshCw className="w-3.5 h-3.5" />
                            <span>Load QR Code</span>
                          </button>
                        )}
                      </div>

                      <ol className="text-xs text-[#4B5563] dark:text-[#9CA3AF] space-y-2.5 list-decimal list-inside leading-relaxed">
                        <li>
                          Open <span className="font-medium text-[#111827] dark:text-[#F3F4F6]">Telegram</span> on your phone
                        </li>
                        <li>
                          Go to{' '}
                          <span className="font-medium text-[#111827] dark:text-[#F3F4F6]">
                            Settings → Devices → Link Desktop Device
                          </span>
                        </li>
                        <li>Point your phone camera at this QR code to mount your drive</li>
                      </ol>
                    </div>

                    <div className="flex items-center justify-between gap-3">
                      <span className="text-xs text-[#6B7280] dark:text-[#9CA3AF]">
                        {qrFlowId ? 'Waiting for scan… refreshes automatically' : 'QR code not active'}
                      </span>
                      <button
                        type="button"
                        onClick={() => beginQrFlow()}
                        disabled={qrLoading}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-[#E5E7EB] dark:border-[#2A2C32] text-[#374151] dark:text-[#D1D5DB] hover:bg-[#F9FAFB] dark:hover:bg-[#23252B] disabled:opacity-50 transition-colors whitespace-nowrap"
                      >
                        <RefreshCw className={`w-3.5 h-3.5 ${qrLoading ? 'animate-spin' : ''}`} />
                        <span>Refresh QR</span>
                      </button>
                    </div>
                  </div>
                )
              ) : step === 'phone' ? (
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
              ) : (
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
