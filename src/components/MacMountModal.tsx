import React, { useState } from 'react';
import {
  AlertCircle,
  Check,
  Copy,
  Disc,
  Download,
  FolderSync,
  HardDrive,
  Laptop,
  RefreshCw,
  Terminal,
  X,
} from 'lucide-react';
import type { WebDavMountInfo } from '../types/drive';
import { isLocalFolderMountSupported } from '../services/localMacMount';

interface MacMountModalProps {
  mountInfo: WebDavMountInfo | null;
  desktopMode?: boolean;
  desktopMountPoint?: string;
  desktopMounted?: boolean;
  localFolderName: string | null;
  autoSyncEnabled: boolean;
  syncingLocal: boolean;
  onToggleAutoSync: () => void;
  onDesktopMountFinder?: () => Promise<void>;
  onDesktopUnmountFinder?: () => Promise<void>;
  onDownloadMacDmgBuilder: () => Promise<void>;
  onDownloadMacAppZip: () => Promise<void>;
  onDownloadLocalMacDrive: () => Promise<void>;
  onDownloadMountScript: () => Promise<void>;
  onLinkLocalFolder: () => Promise<void>;
  onSyncLocalFolder: () => Promise<void>;
  onClose: () => void;
}

const DMG_LAUNCH_CMD =
  'chmod +x ~/Downloads/Build-TeleMount-DMG.command && ~/Downloads/Build-TeleMount-DMG.command';

export function MacMountModal({
  mountInfo,
  desktopMode = false,
  desktopMountPoint = '~/TeleMount',
  desktopMounted = false,
  localFolderName,
  autoSyncEnabled,
  syncingLocal,
  onToggleAutoSync,
  onDesktopMountFinder,
  onDesktopUnmountFinder,
  onDownloadMacDmgBuilder,
  onDownloadMacAppZip,
  onDownloadLocalMacDrive,
  onDownloadMountScript,
  onLinkLocalFolder,
  onSyncLocalFolder,
  onClose,
}: MacMountModalProps) {
  const [activeTab, setActiveTab] = useState<'native' | 'local' | 'finder'>('native');
  const [copiedField, setCopiedField] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const localSupported = isLocalFolderMountSupported();

  function copyValue(key: string, value: string) {
    navigator.clipboard.writeText(value).then(() => {
      setCopiedField(key);
      setTimeout(() => setCopiedField(null), 1800);
    });
  }

  async function runDownload(key: string, fn: () => Promise<void>) {
    setBusyAction(key);
    setActionError(null);
    try {
      await fn();
    } catch (err: unknown) {
      setActionError(err instanceof Error ? err.message : 'Action failed. Please try again.');
    } finally {
      setBusyAction(null);
    }
  }

  return (
    <div className="fixed inset-0 z-50 bg-black/45 backdrop-blur-[2px] flex items-center justify-center p-4">
      <div className="w-full max-w-2xl bg-white dark:bg-[#1C1D21] border border-[#E5E7EB] dark:border-[#2A2C32] rounded-xl shadow-2xl overflow-hidden">
        <div className="px-6 py-4 flex items-center justify-between border-b border-[#E5E7EB] dark:border-[#2A2C32]">
          <div className="flex items-center gap-2.5">
            <HardDrive className="w-5 h-5 text-[#007AFF]" />
            <h2 className="text-base font-semibold text-[#111827] dark:text-[#F9FAFB]">
              Mount Telegram Drive on macOS
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close mount dialog"
            className="p-1.5 rounded-md text-[#6B7280] dark:text-[#9CA3AF] hover:text-[#111827] dark:hover:text-[#F3F4F6]"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Segmented tab bar */}
        <div className="px-6 pt-4">
          <div className="inline-flex items-center p-1 rounded-lg bg-[#F3F4F6] dark:bg-[#141518] border border-[#E5E7EB] dark:border-[#2A2C32]">
            <button
              type="button"
              onClick={() => setActiveTab('native')}
              className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                activeTab === 'native'
                  ? 'bg-white dark:bg-[#23252B] text-[#111827] dark:text-[#F9FAFB] shadow-sm'
                  : 'text-[#6B7280] dark:text-[#9CA3AF] hover:text-[#111827] dark:hover:text-[#F3F4F6]'
              }`}
            >
              {desktopMode ? 'macOS Finder Drive' : 'macOS App & .dmg (Recommended)'}
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('local')}
              className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                activeTab === 'local'
                  ? 'bg-white dark:bg-[#23252B] text-[#111827] dark:text-[#F9FAFB] shadow-sm'
                  : 'text-[#6B7280] dark:text-[#9CA3AF] hover:text-[#111827] dark:hover:text-[#F3F4F6]'
              }`}
            >
              Browser Folder Sync
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('finder')}
              className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                activeTab === 'finder'
                  ? 'bg-white dark:bg-[#23252B] text-[#111827] dark:text-[#F9FAFB] shadow-sm'
                  : 'text-[#6B7280] dark:text-[#9CA3AF] hover:text-[#111827] dark:hover:text-[#F3F4F6]'
              }`}
            >
              Remote WebDAV (⌘K)
            </button>
          </div>
        </div>

        <div className="p-6 space-y-5">
          {activeTab === 'native' ? (
            desktopMode ? (
              <div className="space-y-4">
                <p className="text-sm text-[#4B5563] dark:text-[#9CA3AF] leading-relaxed">
                  You are running the native <span className="font-semibold text-[#111827] dark:text-[#F3F4F6]">TeleMount macOS Desktop App</span>. Your Telegram Drive mounts automatically in Finder at{' '}
                  <span className="font-mono text-[#111827] dark:text-[#F3F4F6]">{desktopMountPoint}</span> as soon as you sign in.
                </p>

                <div className="rounded-lg border border-[#E5E7EB] dark:border-[#2A2C32] bg-[#FAFAFB] dark:bg-[#141518] p-4 flex items-center justify-between gap-4">
                  <div className="flex items-center gap-3 min-w-0">
                    <HardDrive className="w-5 h-5 text-[#007AFF] shrink-0" />
                    <div className="min-w-0">
                      <p className="text-sm font-medium text-[#111827] dark:text-[#F9FAFB] truncate">
                        {desktopMounted ? `Mounted at ${desktopMountPoint}` : `Ready to mount at ${desktopMountPoint}`}
                      </p>
                      <p className="text-xs text-[#6B7280] dark:text-[#9CA3AF]">
                        {desktopMounted
                          ? 'Drag, edit, or organize files directly in macOS Finder.'
                          : 'Click Mount & Open Finder to attach your Telegram Drive now.'}
                      </p>
                    </div>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    {onDesktopMountFinder && (
                      <button
                        type="button"
                        onClick={() => runDownload('desktop-mount', onDesktopMountFinder)}
                        disabled={busyAction !== null}
                        className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-white bg-[#007AFF] hover:bg-[#0066D6] disabled:opacity-50 rounded-md whitespace-nowrap"
                      >
                        <HardDrive className="w-3.5 h-3.5" />
                        <span>
                          {busyAction === 'desktop-mount'
                            ? 'Mounting...'
                            : desktopMounted
                              ? 'Open in Finder'
                              : 'Mount & Open Finder'}
                        </span>
                      </button>
                    )}
                    {desktopMounted && onDesktopUnmountFinder && (
                      <button
                        type="button"
                        onClick={() => runDownload('desktop-unmount', onDesktopUnmountFinder)}
                        disabled={busyAction !== null}
                        className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-md border border-[#E5E7EB] dark:border-[#2A2C32] bg-white dark:bg-[#1C1D21] text-[#374151] dark:text-[#D1D5DB] hover:bg-[#F3F4F6] dark:hover:bg-[#23252B] whitespace-nowrap"
                      >
                        <span>Unmount</span>
                      </button>
                    )}
                  </div>
                </div>

                {actionError && (
                  <div className="rounded-lg border border-[#DC2626]/30 bg-[#FEF2F2] dark:bg-[#2A1718] p-3.5 text-xs text-[#B91C1C] dark:text-[#FCA5A5] space-y-2">
                    <div className="flex items-start gap-2">
                      <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                      <span className="leading-relaxed">{actionError}</span>
                    </div>
                    {mountInfo && (
                      <div className="pt-2 border-t border-[#DC2626]/20 space-y-1.5">
                        <p className="text-[11px] font-medium">
                          Or mount manually in macOS Terminal:
                        </p>
                        <div className="flex items-center gap-2 rounded bg-white/80 dark:bg-black/30 px-2.5 py-1.5">
                          <code className="text-[11px] font-mono truncate flex-1">{mountInfo.terminalCommand}</code>
                          <button
                            type="button"
                            onClick={() => copyValue('desktop-fallback-cmd', mountInfo.terminalCommand)}
                            className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-[#DC2626]/25 text-[11px] font-medium shrink-0"
                          >
                            {copiedField === 'desktop-fallback-cmd' ? (
                              <>
                                <Check className="w-3 h-3" />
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
                  </div>
                )}
              </div>
            ) : (
            <div className="space-y-4">
              <p className="text-sm text-[#4B5563] dark:text-[#9CA3AF] leading-relaxed">
                Install <span className="font-semibold text-[#111827] dark:text-[#F3F4F6]">TeleMount.app</span> on your Mac to open this exact same desktop UI (including QR &amp; Phone Login) in a standalone Mac window and automatically mount{' '}
                <span className="font-mono text-[#111827] dark:text-[#F3F4F6]">~/TeleMount</span> in Finder.
              </p>

              {/* Primary Card: Build & Mount Genuine Apple .dmg */}
              <div className="rounded-lg border border-[#E5E7EB] dark:border-[#2A2C32] bg-[#FAFAFB] dark:bg-[#141518] p-4 space-y-4">
                <div className="flex items-start justify-between gap-4">
                  <div className="flex items-start gap-3 min-w-0">
                    <Disc className="w-5 h-5 text-[#007AFF] shrink-0 mt-0.5" />
                    <div className="min-w-0 space-y-1">
                      <p className="text-sm font-medium text-[#111827] dark:text-[#F9FAFB]">
                        TeleMount-macOS.dmg (Full Desktop UI + Auto-Mount)
                      </p>
                      <p className="text-xs text-[#6B7280] dark:text-[#9CA3AF] leading-relaxed">
                        Uses Apple’s native <span className="font-mono">hdiutil</span> on your Mac to create a genuine <span className="font-mono">~/Desktop/TeleMount-macOS.dmg</span> containing the ad-hoc signed <span className="font-mono">TeleMount.app</span> + Applications shortcut, mounts the DMG, and launches the full TeleMount desktop window immediately.
                      </p>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => runDownload('dmg', onDownloadMacDmgBuilder)}
                    disabled={busyAction !== null}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-white bg-[#007AFF] hover:bg-[#0066D6] disabled:opacity-50 rounded-md transition-colors whitespace-nowrap shrink-0"
                  >
                    <Download className="w-3.5 h-3.5" />
                    <span>{busyAction === 'dmg' ? 'Preparing...' : 'Build & Mount .dmg'}</span>
                  </button>
                </div>

                <div className="pt-3 border-t border-[#E5E7EB] dark:border-[#2A2C32] space-y-2">
                  <p className="text-xs font-medium text-[#111827] dark:text-[#F3F4F6]">
                    Run once in macOS Terminal after downloading:
                  </p>
                  <div className="flex items-center gap-2 rounded-md border border-[#E5E7EB] dark:border-[#2A2C32] bg-white dark:bg-[#1C1D21] px-3 py-2">
                    <code className="text-[11px] font-mono text-[#111827] dark:text-[#F3F4F6] truncate flex-1">
                      {DMG_LAUNCH_CMD}
                    </code>
                    <button
                      type="button"
                      onClick={() => copyValue('dmg-cmd', DMG_LAUNCH_CMD)}
                      className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium rounded border border-[#E5E7EB] dark:border-[#2A2C32] text-[#374151] dark:text-[#D1D5DB] hover:bg-[#F3F4F6] dark:hover:bg-[#23252B] shrink-0"
                    >
                      {copiedField === 'dmg-cmd' ? (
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
                  <p className="text-[11px] text-[#6B7280] dark:text-[#9CA3AF]">
                    Requires Node.js 18+ (<span className="font-mono">brew install node</span>). Sign in inside the TeleMount window to auto-mount <span className="font-mono">~/TeleMount</span> in Finder.
                  </p>
                </div>
              </div>

              {/* Direct App Bundle & Standalone Launcher */}
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
                <div className="rounded-lg border border-[#E5E7EB] dark:border-[#2A2C32] p-3.5 flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <p className="font-medium text-[#111827] dark:text-[#F9FAFB] flex items-center gap-1.5">
                      <Laptop className="w-3.5 h-3.5 text-[#007AFF] shrink-0" />
                      <span>TeleMount.app (.zip)</span>
                    </p>
                    <p className="text-[11px] text-[#6B7280] dark:text-[#9CA3AF] mt-0.5">
                      Unzip folder &amp; open <span className="font-mono">Open-TeleMount.command</span> or <span className="font-mono">TeleMount.app</span>.
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => runDownload('appzip', onDownloadMacAppZip)}
                    disabled={busyAction !== null}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium rounded-md border border-[#E5E7EB] dark:border-[#2A2C32] bg-white dark:bg-[#1C1D21] text-[#111827] dark:text-[#F3F4F6] hover:bg-[#F3F4F6] dark:hover:bg-[#23252B] disabled:opacity-50 whitespace-nowrap shrink-0"
                  >
                    <Download className="w-3.5 h-3.5" />
                    <span>{busyAction === 'appzip' ? 'Packing...' : 'Download .zip'}</span>
                  </button>
                </div>

                <div className="rounded-lg border border-[#E5E7EB] dark:border-[#2A2C32] p-3.5 flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <p className="font-medium text-[#111827] dark:text-[#F9FAFB] flex items-center gap-1.5">
                      <Terminal className="w-3.5 h-3.5 text-[#6B7280] shrink-0" />
                      <span>Terminal Mount Mode</span>
                    </p>
                    <p className="text-[11px] text-[#6B7280] dark:text-[#9CA3AF] mt-0.5">
                      Headless CLI mount at ~/TeleMount.
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => runDownload('native', onDownloadLocalMacDrive)}
                    disabled={busyAction !== null}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium rounded-md border border-[#E5E7EB] dark:border-[#2A2C32] bg-white dark:bg-[#1C1D21] text-[#111827] dark:text-[#F3F4F6] hover:bg-[#F3F4F6] dark:hover:bg-[#23252B] disabled:opacity-50 whitespace-nowrap shrink-0"
                  >
                    <Download className="w-3.5 h-3.5" />
                    <span>{busyAction === 'native' ? 'Preparing...' : '.command'}</span>
                  </button>
                </div>
              </div>
            </div>
            )
          ) : activeTab === 'local' ? (
            <div className="space-y-4">
              <p className="text-sm text-[#4B5563] dark:text-[#9CA3AF] leading-relaxed">
                Sync any folder on your Mac (for example <span className="font-mono">~/TeleMount</span>) directly from this browser window with two-way synchronization. Files you create, edit, or drag into that Mac folder automatically sync with your Telegram Drive.
              </p>

              <div className="rounded-lg border border-[#E5E7EB] dark:border-[#2A2C32] bg-[#FAFAFB] dark:bg-[#141518] p-4 space-y-4">
                <div className="flex items-center justify-between gap-4">
                  <div className="flex items-center gap-3 min-w-0">
                    <FolderSync className="w-5 h-5 text-[#007AFF] shrink-0" />
                    <div className="min-w-0">
                      <p className="text-sm font-medium text-[#111827] dark:text-[#F9FAFB] truncate">
                        {localFolderName ? `Synced Mac Folder: ${localFolderName}` : 'No Mac folder linked yet'}
                      </p>
                      <p className="text-xs text-[#6B7280] dark:text-[#9CA3AF]">
                        {localFolderName
                          ? 'Open this folder in macOS Finder to add, edit, or organize synced files.'
                          : localSupported
                            ? 'Click Choose Mac Folder and pick or create ~/TeleMount in Finder.'
                            : 'Requires Chrome, Edge, Brave, or Arc on macOS.'}
                      </p>
                    </div>
                  </div>

                  <div className="flex items-center gap-2 shrink-0">
                    {localFolderName && (
                      <button
                        type="button"
                        onClick={onSyncLocalFolder}
                        disabled={syncingLocal}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-[#007AFF] hover:bg-[#0066D6] disabled:opacity-50 rounded-md whitespace-nowrap"
                      >
                        <RefreshCw className={`w-3.5 h-3.5 ${syncingLocal ? 'animate-spin' : ''}`} />
                        <span>{syncingLocal ? 'Syncing...' : 'Sync Now'}</span>
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={onLinkLocalFolder}
                      disabled={!localSupported}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md border border-[#E5E7EB] dark:border-[#2A2C32] bg-white dark:bg-[#1C1D21] text-[#111827] dark:text-[#F3F4F6] hover:bg-[#F3F4F6] dark:hover:bg-[#23252B] disabled:opacity-50 whitespace-nowrap"
                    >
                      <span>{localFolderName ? 'Change Folder' : 'Choose Mac Folder'}</span>
                    </button>
                  </div>
                </div>

                {localFolderName && (
                  <div className="pt-3 border-t border-[#E5E7EB] dark:border-[#2A2C32] flex items-center justify-between gap-4">
                    <div>
                      <p className="text-xs font-medium text-[#111827] dark:text-[#F3F4F6]">
                        Continuous Background Sync (every 10 seconds)
                      </p>
                      <p className="text-[11px] text-[#6B7280] dark:text-[#9CA3AF]">
                        Automatically pushes files added or edited in Finder and pulls new Telegram Drive changes.
                      </p>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={autoSyncEnabled}
                      onClick={onToggleAutoSync}
                      className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                        autoSyncEnabled
                          ? 'bg-[#007AFF] text-white'
                          : 'border border-[#E5E7EB] dark:border-[#2A2C32] bg-white dark:bg-[#1C1D21] text-[#374151] dark:text-[#D1D5DB]'
                      }`}
                    >
                      {autoSyncEnabled ? 'Auto-Sync On' : 'Auto-Sync Off'}
                    </button>
                  </div>
                )}
              </div>
            </div>
          ) : mountInfo ? (
            <>
              {mountInfo.isPrivatePreviewHost && (
                <div className="rounded-lg border border-[#F59E0B]/40 bg-[#FFFBEB] dark:bg-[#292114] p-4 text-xs text-[#92400E] dark:text-[#FCD34D] space-y-1.5">
                  <div className="flex items-center gap-2 font-semibold">
                    <AlertCircle className="w-4 h-4 shrink-0" />
                    <span>Why remote mount_webdav is blocked on private preview URLs</span>
                  </div>
                  <p className="leading-relaxed">
                    Private preview URLs (<span className="font-mono">ais-dev-*.run.app</span>) require browser sign-in, which blocks remote macOS <span className="font-mono">mount_webdav</span>. Use the <strong>macOS App &amp; .dmg</strong> tab to mount directly on your Mac with zero errors, or host publicly via Cloudflare Tunnel to mount remotely via <kbd className="font-mono">⌘K</kbd>.
                  </p>
                </div>
              )}

              <p className="text-sm text-[#4B5563] dark:text-[#9CA3AF] leading-relaxed">
                When deployed on a public URL, mount your Telegram Drive directly inside Finder at{' '}
                <span className="font-mono text-[#111827] dark:text-[#F3F4F6]">{mountInfo.mountPoint}</span> with macOS Finder Error -36 protection and 1 TB virtual quota.
              </p>

              {/* Credentials grid */}
              <div className="rounded-lg border border-[#E5E7EB] dark:border-[#2A2C32] divide-y divide-[#E5E7EB] dark:divide-[#2A2C32] bg-[#FAFAFB] dark:bg-[#141518]">
                {[
                  { id: 'url', label: 'Server Address', value: mountInfo.url },
                  { id: 'user', label: 'Session Username', value: mountInfo.username },
                  { id: 'pass', label: 'Session Password', value: mountInfo.password },
                ].map((row) => (
                  <div key={row.id} className="px-4 py-2.5 flex items-center justify-between gap-4">
                    <div className="min-w-0">
                      <p className="text-[11px] text-[#6B7280] dark:text-[#9CA3AF]">{row.label}</p>
                      <p className="text-xs font-mono text-[#111827] dark:text-[#F3F4F6] truncate mt-0.5">
                        {row.value}
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => copyValue(row.id, row.value)}
                      className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium rounded-md border border-[#E5E7EB] dark:border-[#2A2C32] bg-white dark:bg-[#1C1D21] text-[#374151] dark:text-[#D1D5DB] hover:bg-[#F3F4F6] dark:hover:bg-[#23252B] shrink-0"
                    >
                      {copiedField === row.id ? (
                        <>
                          <Check className="w-3.5 h-3.5 text-[#16A34A]" />
                          <span>Copied</span>
                        </>
                      ) : (
                        <>
                          <Copy className="w-3.5 h-3.5" />
                          <span>Copy</span>
                        </>
                      )}
                    </button>
                  </div>
                ))}
              </div>

              {/* Finder & Terminal steps */}
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-xs">
                <div className="rounded-lg border border-[#E5E7EB] dark:border-[#2A2C32] p-4 space-y-2">
                  <p className="font-semibold text-[#111827] dark:text-[#F9FAFB]">
                    Option A — Finder Connect to Server
                  </p>
                  <ol className="list-decimal list-inside space-y-1 text-[#4B5563] dark:text-[#9CA3AF] leading-relaxed">
                    <li>Open macOS Finder and press <kbd className="font-mono">⌘K</kbd>.</li>
                    <li>Paste the Server Address above and click Connect.</li>
                    <li>Enter the session username and password.</li>
                  </ol>
                </div>

                <div className="rounded-lg border border-[#E5E7EB] dark:border-[#2A2C32] p-4 space-y-2.5">
                  <div className="flex items-center justify-between">
                    <p className="font-semibold text-[#111827] dark:text-[#F9FAFB]">
                      Option B — Remote Mount Script
                    </p>
                    <Terminal className="w-3.5 h-3.5 text-[#6B7280]" />
                  </div>
                  <p className="text-[#4B5563] dark:text-[#9CA3AF] leading-relaxed">
                    Cleans stale mounts, verifies reachability, and mounts at <span className="font-mono">~/TeleMount</span>.
                  </p>
                  <div className="flex items-center gap-2 pt-1">
                    <button
                      type="button"
                      onClick={() => runDownload('remote', onDownloadMountScript)}
                      disabled={busyAction !== null}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-[#007AFF] hover:bg-[#0066D6] rounded-md transition-colors whitespace-nowrap"
                    >
                      <Download className="w-3.5 h-3.5" />
                      <span>{busyAction === 'remote' ? 'Preparing...' : 'Download .command'}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => copyValue('cmd', mountInfo.terminalCommand)}
                      className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium rounded-md border border-[#E5E7EB] dark:border-[#2A2C32] text-[#374151] dark:text-[#D1D5DB] hover:bg-[#F3F4F6] dark:hover:bg-[#23252B] whitespace-nowrap"
                    >
                      {copiedField === 'cmd' ? <Check className="w-3.5 h-3.5 text-[#16A34A]" /> : <Copy className="w-3.5 h-3.5" />}
                      <span>Copy Command</span>
                    </button>
                  </div>
                </div>
              </div>
            </>
          ) : null}
        </div>
      </div>
    </div>
  );
}
