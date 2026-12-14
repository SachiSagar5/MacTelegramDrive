import React, { useState } from 'react';
import {
  AlertCircle,
  Check,
  Copy,
  Download,
  FolderSync,
  HardDrive,
  RefreshCw,
  Terminal,
  X,
} from 'lucide-react';
import type { WebDavMountInfo } from '../types/drive';
import { isLocalFolderMountSupported } from '../services/localMacMount';

interface MacMountModalProps {
  mountInfo: WebDavMountInfo | null;
  localFolderName: string | null;
  autoSyncEnabled: boolean;
  syncingLocal: boolean;
  onToggleAutoSync: () => void;
  onDownloadMountScript: () => Promise<void>;
  onLinkLocalFolder: () => Promise<void>;
  onSyncLocalFolder: () => Promise<void>;
  onClose: () => void;
}

export function MacMountModal({
  mountInfo,
  localFolderName,
  autoSyncEnabled,
  syncingLocal,
  onToggleAutoSync,
  onDownloadMountScript,
  onLinkLocalFolder,
  onSyncLocalFolder,
  onClose,
}: MacMountModalProps) {
  // Default to Local Mac Folder Sync when running on a private ais-dev preview URL so it works immediately
  const [activeTab, setActiveTab] = useState<'local' | 'finder'>(
    mountInfo?.isPrivatePreviewHost ? 'local' : 'finder'
  );
  const [copiedField, setCopiedField] = useState<string | null>(null);
  const [scriptBusy, setScriptBusy] = useState(false);

  const localSupported = isLocalFolderMountSupported();

  function copyValue(key: string, value: string) {
    navigator.clipboard.writeText(value).then(() => {
      setCopiedField(key);
      setTimeout(() => setCopiedField(null), 1800);
    });
  }

  async function handleDownloadScript() {
    setScriptBusy(true);
    try {
      await onDownloadMountScript();
    } finally {
      setScriptBusy(false);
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
              onClick={() => setActiveTab('local')}
              className={`px-3.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                activeTab === 'local'
                  ? 'bg-white dark:bg-[#23252B] text-[#111827] dark:text-[#F9FAFB] shadow-sm'
                  : 'text-[#6B7280] dark:text-[#9CA3AF] hover:text-[#111827] dark:hover:text-[#F3F4F6]'
              }`}
            >
              Live Mac Folder Mount (Recommended)
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('finder')}
              className={`px-3.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                activeTab === 'finder'
                  ? 'bg-white dark:bg-[#23252B] text-[#111827] dark:text-[#F9FAFB] shadow-sm'
                  : 'text-[#6B7280] dark:text-[#9CA3AF] hover:text-[#111827] dark:hover:text-[#F3F4F6]'
              }`}
            >
              Finder WebDAV Volume (⌘K)
            </button>
          </div>
        </div>

        <div className="p-6 space-y-5">
          {activeTab === 'local' ? (
            <div className="space-y-4">
              <p className="text-sm text-[#4B5563] dark:text-[#9CA3AF] leading-relaxed">
                Mount any folder on your Mac (for example <span className="font-mono">~/TeleMount</span>) directly in Finder with live two-way synchronization. Files you create, edit, or drag into that Mac folder automatically sync with your Telegram Drive — with zero Terminal setup or proxy restrictions.
              </p>

              <div className="rounded-lg border border-[#E5E7EB] dark:border-[#2A2C32] bg-[#FAFAFB] dark:bg-[#141518] p-4 space-y-4">
                <div className="flex items-center justify-between gap-4">
                  <div className="flex items-center gap-3 min-w-0">
                    <FolderSync className="w-5 h-5 text-[#007AFF] shrink-0" />
                    <div className="min-w-0">
                      <p className="text-sm font-medium text-[#111827] dark:text-[#F9FAFB] truncate">
                        {localFolderName ? `Mounted Mac Folder: ${localFolderName}` : 'No Mac folder mounted yet'}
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
                    <span>Why Terminal mount_webdav didn’t mount on this preview URL</span>
                  </div>
                  <p className="leading-relaxed">
                    Private development URLs (<span className="font-mono">ais-dev-*.run.app</span>) require browser Google sign-in, which blocks macOS <span className="font-mono">mount_webdav</span> and Finder <kbd className="font-mono">⌘K</kbd>. Switch to the <strong>Live Mac Folder Mount</strong> tab for instant Finder syncing right now, or publish the app publicly to use Finder WebDAV directly.
                  </p>
                </div>
              )}

              <p className="text-sm text-[#4B5563] dark:text-[#9CA3AF] leading-relaxed">
                When hosted on a public URL or locally on your Mac, mount your Telegram Drive directly inside Finder at{' '}
                <span className="font-mono text-[#111827] dark:text-[#F3F4F6]">{mountInfo.mountPoint}</span>.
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
                      Option B — One-Click Mac Script
                    </p>
                    <Terminal className="w-3.5 h-3.5 text-[#6B7280]" />
                  </div>
                  <p className="text-[#4B5563] dark:text-[#9CA3AF] leading-relaxed">
                    Downloads a diagnostic launcher that verifies reachability and mounts at <span className="font-mono">~/TeleMount</span>.
                  </p>
                  <div className="flex items-center gap-2 pt-1">
                    <button
                      type="button"
                      onClick={handleDownloadScript}
                      disabled={scriptBusy}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-[#007AFF] hover:bg-[#0066D6] rounded-md transition-colors whitespace-nowrap"
                    >
                      <Download className="w-3.5 h-3.5" />
                      <span>{scriptBusy ? 'Preparing...' : 'Download .command'}</span>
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
