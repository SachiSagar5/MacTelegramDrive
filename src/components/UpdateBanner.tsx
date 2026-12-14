import React, { useState } from 'react';
import { AlertCircle, ArrowUpCircle, CheckCircle2, RefreshCw, Settings2, X } from 'lucide-react';
import type { AppUpdateStatus } from '../types/drive';

interface UpdateBannerProps {
  status: AppUpdateStatus | null;
  updateAvailable: boolean;
  installing: boolean;
  installPhase: string | null;
  error: string | null;
  dismissed: boolean;
  onApplyUpdate: () => Promise<void>;
  onDismiss: () => void;
  onSaveServerUrl?: (url: string) => Promise<void>;
}

export function UpdateBanner({
  status,
  updateAvailable,
  installing,
  installPhase,
  error,
  dismissed,
  onApplyUpdate,
  onDismiss,
  onSaveServerUrl,
}: UpdateBannerProps) {
  const [editingSource, setEditingSource] = useState(false);
  const [sourceInput, setSourceInput] = useState(status?.updateServerUrl || '');
  const [savingSource, setSavingSource] = useState(false);

  if (!installing && (!updateAvailable || dismissed)) {
    return null;
  }

  const isDesktop = Boolean(status?.desktopMode);
  const latestLabel = status
    ? `v${status.latestVersion} (${status.latestBuildId.slice(0, 7)})`
    : 'latest version';

  async function handleSaveSource(e: React.FormEvent) {
    e.preventDefault();
    if (!onSaveServerUrl || !sourceInput.trim()) return;
    setSavingSource(true);
    try {
      await onSaveServerUrl(sourceInput.trim());
      setEditingSource(false);
    } finally {
      setSavingSource(false);
    }
  }

  return (
    <div
      role="status"
      className="w-full shrink-0 border-b border-[#007AFF]/25 bg-[#EFF6FF] dark:bg-[#132036] px-4 py-2.5 text-xs"
    >
      <div className="max-w-[1400px] mx-auto flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5 min-w-0">
          {installing ? (
            <RefreshCw className="w-4 h-4 text-[#007AFF] animate-spin shrink-0" />
          ) : (
            <ArrowUpCircle className="w-4 h-4 text-[#007AFF] shrink-0" />
          )}
          <div className="min-w-0">
            <span className="font-semibold text-[#111827] dark:text-[#F9FAFB]">
              {installing
                ? installPhase || 'Installing TeleMount update...'
                : `New TeleMount update available — ${latestLabel}`}
            </span>
            {!installing && (
              <span className="ml-2 text-[#4B5563] dark:text-[#9CA3AF] hidden sm:inline">
                {isDesktop
                  ? 'Updates in place without uninstalling or signing out.'
                  : 'Reload to apply the latest changes immediately.'}
              </span>
            )}
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {error && (
            <span className="inline-flex items-center gap-1 text-[#DC2626] dark:text-[#FCA5A5] mr-1">
              <AlertCircle className="w-3.5 h-3.5 shrink-0" />
              <span className="truncate max-w-[260px]">{error}</span>
            </span>
          )}

          {isDesktop && onSaveServerUrl && !installing && (
            <button
              type="button"
              onClick={() => {
                setSourceInput(status?.updateServerUrl || '');
                setEditingSource((v) => !v);
              }}
              title="Configure update server URL"
              className="p-1.5 rounded-md text-[#4B5563] dark:text-[#9CA3AF] hover:text-[#111827] dark:hover:text-[#F3F4F6] hover:bg-black/5 dark:hover:bg-white/10"
            >
              <Settings2 className="w-3.5 h-3.5" />
            </button>
          )}

          <button
            type="button"
            onClick={() => void onApplyUpdate()}
            disabled={installing}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md font-medium text-white bg-[#007AFF] hover:bg-[#0066D6] disabled:opacity-60 transition-colors whitespace-nowrap"
          >
            {installing ? (
              <>
                <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                <span>Updating...</span>
              </>
            ) : (
              <>
                <CheckCircle2 className="w-3.5 h-3.5" />
                <span>{isDesktop ? 'Update & Restart' : 'Refresh to Update'}</span>
              </>
            )}
          </button>

          {!installing && (
            <button
              type="button"
              onClick={onDismiss}
              aria-label="Dismiss update notification"
              className="p-1 rounded-md text-[#6B7280] dark:text-[#9CA3AF] hover:text-[#111827] dark:hover:text-[#F3F4F6] hover:bg-black/5 dark:hover:bg-white/10"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
      </div>

      {editingSource && isDesktop && onSaveServerUrl && (
        <form
          onSubmit={handleSaveSource}
          className="max-w-[1400px] mx-auto mt-2.5 pt-2.5 border-t border-[#007AFF]/15 flex flex-wrap items-center gap-2"
        >
          <label className="text-[11px] font-medium text-[#374151] dark:text-[#D1D5DB] whitespace-nowrap">
            Update Server URL:
          </label>
          <input
            type="url"
            required
            placeholder="https://your-telemount-server.example"
            value={sourceInput}
            onChange={(e) => setSourceInput(e.target.value)}
            className="flex-1 min-w-[220px] px-2.5 py-1 text-xs font-mono rounded-md border border-[#D1D5DB] dark:border-[#343740] bg-white dark:bg-[#141518] text-[#111827] dark:text-[#F9FAFB] focus:outline-none focus:ring-2 focus:ring-[#007AFF]/35"
          />
          <button
            type="submit"
            disabled={savingSource}
            className="px-2.5 py-1 rounded-md font-medium text-white bg-[#007AFF] hover:bg-[#0066D6] disabled:opacity-50"
          >
            {savingSource ? 'Saving...' : 'Save & Check'}
          </button>
        </form>
      )}
    </div>
  );
}
