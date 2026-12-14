import React, { useState } from 'react';
import {
  ArrowUpCircle,
  ChevronDown,
  ChevronRight,
  Clock,
  FilePlus2,
  FolderPlus,
  HardDrive,
  Link2,
  LogOut,
  Moon,
  Plus,
  RefreshCw,
  Star,
  Sun,
  Trash2,
  Upload,
} from 'lucide-react';
import type { DriveItem, SidebarSection, TelegramAccountInfo } from '../types/drive';
import { formatBytes } from '../utils/format';
import { MacFolderIcon, TeleMountMark } from './FileIcons';

interface SidebarProps {
  mode: 'telegram' | 'local';
  account: TelegramAccountInfo | null;
  localFolderName: string | null;
  items: DriveItem[];
  activeSection: SidebarSection;
  currentFolderId: string | null;
  darkMode: boolean;
  syncing: boolean;
  onSelectSection: (section: SidebarSection, folderId?: string | null) => void;
  onNewFolder: () => void;
  onNewDocument: () => void;
  onUploadClick: () => void;
  onOpenMacMountModal: () => void;
  onLinkLocalMacFolder: () => void;
  onSyncLocalMacFolder: () => void;
  onToggleTheme: () => void;
  onSignOut: () => void;
  appVersionLabel?: string;
  updateAvailable?: boolean;
  checkingUpdate?: boolean;
  onCheckUpdate?: () => void;
}

export function Sidebar({
  mode,
  account,
  localFolderName,
  items,
  activeSection,
  currentFolderId,
  darkMode,
  syncing,
  onSelectSection,
  onNewFolder,
  onNewDocument,
  onUploadClick,
  onOpenMacMountModal,
  onLinkLocalMacFolder,
  onSyncLocalMacFolder,
  onToggleTheme,
  onSignOut,
  appVersionLabel,
  updateAvailable,
  checkingUpdate,
  onCheckUpdate,
}: SidebarProps) {
  const [newMenuOpen, setNewMenuOpen] = useState(false);
  const [expandedFolders, setExpandedFolders] = useState<Set<string>>(
    () => new Set(['tg-folder:private-channels'])
  );

  const activeItems = items.filter((item) => !item.trashed);
  const rootFolders = activeItems
    .filter((item) => item.type === 'folder' && item.parentId === null)
    .sort((a, b) => a.name.localeCompare(b.name));

  const totalFiles = activeItems.filter((item) => item.type === 'file').length;
  const totalBytes = activeItems.reduce((sum, item) => sum + (item.type === 'file' ? item.size : 0), 0);
  const trashedCount = items.filter((item) => item.trashed).length;

  function toggleFolderExpand(folderId: string, e: React.MouseEvent) {
    e.stopPropagation();
    setExpandedFolders((prev) => {
      const next = new Set(prev);
      if (next.has(folderId)) {
        next.delete(folderId);
      } else {
        next.add(folderId);
      }
      return next;
    });
  }

  function renderFolderNode(folder: DriveItem, depth: number) {
    const children = activeItems
      .filter((item) => item.type === 'folder' && item.parentId === folder.id)
      .sort((a, b) => a.name.localeCompare(b.name));
    const hasChildren = children.length > 0;
    const isExpanded = expandedFolders.has(folder.id);
    const isSelected = activeSection === 'drive' && currentFolderId === folder.id;

    return (
      <div key={folder.id}>
        <div
          role="button"
          tabIndex={0}
          onClick={() => onSelectSection('drive', folder.id)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              onSelectSection('drive', folder.id);
            }
          }}
          style={{ paddingLeft: `${12 + depth * 14}px` }}
          className={`group flex items-center gap-1.5 pr-2.5 py-1.5 rounded-md text-[13px] cursor-pointer select-none transition-colors ${
            isSelected
              ? 'bg-[#007AFF]/12 text-[#007AFF] dark:bg-[#007AFF]/20 dark:text-[#60A5FA] font-medium'
              : 'text-[#374151] dark:text-[#D1D5DB] hover:bg-[#EAECEF] dark:hover:bg-[#23252B]'
          }`}
        >
          <button
            type="button"
            onClick={(e) => toggleFolderExpand(folder.id, e)}
            aria-label={isExpanded ? `Collapse ${folder.name}` : `Expand ${folder.name}`}
            className={`w-4 h-4 flex items-center justify-center rounded text-[#6B7280] dark:text-[#9CA3AF] ${
              hasChildren ? 'opacity-100 hover:bg-black/5 dark:hover:bg-white/10' : 'opacity-0 pointer-events-none'
            }`}
          >
            {isExpanded ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />}
          </button>
          <MacFolderIcon className="w-4 h-4 shrink-0" />
          <span className="truncate">{folder.name}</span>
        </div>

        {hasChildren && isExpanded && (
          <div className="mt-0.5 space-y-0.5">
            {children.map((child) => renderFolderNode(child, depth + 1))}
          </div>
        )}
      </div>
    );
  }

  return (
    <aside className="w-64 shrink-0 h-full flex flex-col bg-[#F5F6F8] dark:bg-[#141518] border-r border-[#E5E7EB] dark:border-[#2A2C32] select-none">
      {/* Brand header */}
      <div className="h-14 px-4 flex items-center justify-between border-b border-[#E5E7EB] dark:border-[#2A2C32]">
        <div className="flex items-center gap-2.5 min-w-0">
          <TeleMountMark className="w-6 h-6 shrink-0" />
          <span className="text-[15px] font-semibold tracking-tight text-[#111827] dark:text-[#F9FAFB] truncate font-[family-name:var(--font-display)]">
            TeleMount
          </span>
        </div>

        <button
          type="button"
          onClick={onToggleTheme}
          title={darkMode ? 'Switch to light appearance' : 'Switch to dark appearance'}
          className="p-1.5 rounded-md text-[#6B7280] dark:text-[#9CA3AF] hover:text-[#111827] dark:hover:text-[#F3F4F6] hover:bg-[#EAECEF] dark:hover:bg-[#23252B] transition-colors"
        >
          {darkMode ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
        </button>
      </div>

      {/* Primary New action */}
      <div className="p-3 relative">
        <button
          type="button"
          onClick={() => setNewMenuOpen((prev) => !prev)}
          className="w-full inline-flex items-center justify-center gap-2 px-3.5 py-2 text-sm font-medium text-white bg-[#007AFF] hover:bg-[#0066D6] rounded-lg transition-colors whitespace-nowrap"
        >
          <Plus className="w-4 h-4" />
          <span>New</span>
        </button>

        {newMenuOpen && (
          <>
            <div className="fixed inset-0 z-20" onClick={() => setNewMenuOpen(false)} />
            <div className="absolute left-3 right-3 top-[52px] z-30 bg-white dark:bg-[#1C1D21] border border-[#E5E7EB] dark:border-[#2A2C32] rounded-lg shadow-lg py-1.5 text-[13px]">
              <button
                type="button"
                onClick={() => {
                  setNewMenuOpen(false);
                  onNewFolder();
                }}
                className="w-full flex items-center gap-2.5 px-3 py-2 text-left text-[#111827] dark:text-[#F3F4F6] hover:bg-[#F3F4F6] dark:hover:bg-[#23252B]"
              >
                <FolderPlus className="w-4 h-4 text-[#007AFF]" />
                <span>New Folder</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setNewMenuOpen(false);
                  onNewDocument();
                }}
                className="w-full flex items-center gap-2.5 px-3 py-2 text-left text-[#111827] dark:text-[#F3F4F6] hover:bg-[#F3F4F6] dark:hover:bg-[#23252B]"
              >
                <FilePlus2 className="w-4 h-4 text-[#007AFF]" />
                <span>New Document</span>
              </button>
              <div className="my-1 border-t border-[#E5E7EB] dark:border-[#2A2C32]" />
              <button
                type="button"
                onClick={() => {
                  setNewMenuOpen(false);
                  onUploadClick();
                }}
                className="w-full flex items-center gap-2.5 px-3 py-2 text-left text-[#111827] dark:text-[#F3F4F6] hover:bg-[#F3F4F6] dark:hover:bg-[#23252B]"
              >
                <Upload className="w-4 h-4 text-[#007AFF]" />
                <span>Upload from Mac</span>
              </button>
            </div>
          </>
        )}
      </div>

      {/* Navigation & recursive folder structure */}
      <div className="flex-1 overflow-y-auto px-2.5 pb-4 space-y-5">
        <div>
          <p className="px-2.5 pb-1.5 text-[11px] font-medium text-[#6B7280] dark:text-[#9CA3AF]">
            Locations
          </p>
          <div className="space-y-0.5">
            <button
              type="button"
              onClick={() => onSelectSection('drive', null)}
              className={`w-full flex items-center gap-2.5 px-2.5 py-1.5 rounded-md text-[13px] transition-colors ${
                activeSection === 'drive' && currentFolderId === null
                  ? 'bg-[#007AFF]/12 text-[#007AFF] dark:bg-[#007AFF]/20 dark:text-[#60A5FA] font-medium'
                  : 'text-[#374151] dark:text-[#D1D5DB] hover:bg-[#EAECEF] dark:hover:bg-[#23252B]'
              }`}
            >
              <HardDrive className="w-4 h-4 shrink-0" />
              <span className="truncate">
                {mode === 'telegram' ? 'Telegram Drive' : localFolderName || 'Mac Folder'}
              </span>
            </button>

            <button
              type="button"
              onClick={() => onSelectSection('recent')}
              className={`w-full flex items-center gap-2.5 px-2.5 py-1.5 rounded-md text-[13px] transition-colors ${
                activeSection === 'recent'
                  ? 'bg-[#007AFF]/12 text-[#007AFF] dark:bg-[#007AFF]/20 dark:text-[#60A5FA] font-medium'
                  : 'text-[#374151] dark:text-[#D1D5DB] hover:bg-[#EAECEF] dark:hover:bg-[#23252B]'
              }`}
            >
              <Clock className="w-4 h-4 shrink-0" />
              <span>Recent</span>
            </button>

            <button
              type="button"
              onClick={() => onSelectSection('starred')}
              className={`w-full flex items-center gap-2.5 px-2.5 py-1.5 rounded-md text-[13px] transition-colors ${
                activeSection === 'starred'
                  ? 'bg-[#007AFF]/12 text-[#007AFF] dark:bg-[#007AFF]/20 dark:text-[#60A5FA] font-medium'
                  : 'text-[#374151] dark:text-[#D1D5DB] hover:bg-[#EAECEF] dark:hover:bg-[#23252B]'
              }`}
            >
              <Star className="w-4 h-4 shrink-0" />
              <span>Starred</span>
            </button>

            <button
              type="button"
              onClick={() => onSelectSection('trash')}
              className={`w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-md text-[13px] transition-colors ${
                activeSection === 'trash'
                  ? 'bg-[#007AFF]/12 text-[#007AFF] dark:bg-[#007AFF]/20 dark:text-[#60A5FA] font-medium'
                  : 'text-[#374151] dark:text-[#D1D5DB] hover:bg-[#EAECEF] dark:hover:bg-[#23252B]'
              }`}
            >
              <span className="flex items-center gap-2.5">
                <Trash2 className="w-4 h-4 shrink-0" />
                <span>Trash</span>
              </span>
              {trashedCount > 0 && (
                <span className="text-xs font-mono tabular-nums text-[#6B7280] dark:text-[#9CA3AF]">
                  {trashedCount}
                </span>
              )}
            </button>
          </div>
        </div>

        {/* Folder tree */}
        <div>
          <div className="px-2.5 pb-1.5 flex items-center justify-between">
            <p className="text-[11px] font-medium text-[#6B7280] dark:text-[#9CA3AF]">Folders</p>
            <button
              type="button"
              onClick={onNewFolder}
              title="New folder"
              className="p-0.5 rounded text-[#6B7280] dark:text-[#9CA3AF] hover:text-[#111827] dark:hover:text-[#F3F4F6]"
            >
              <Plus className="w-3.5 h-3.5" />
            </button>
          </div>

          {rootFolders.length === 0 ? (
            <p className="px-2.5 py-1 text-xs text-[#9CA3AF]">No folders yet</p>
          ) : (
            <div className="space-y-0.5">{rootFolders.map((folder) => renderFolderNode(folder, 0))}</div>
          )}
        </div>

        {/* macOS Drive Mount section */}
        <div>
          <p className="px-2.5 pb-1.5 text-[11px] font-medium text-[#6B7280] dark:text-[#9CA3AF]">
            Mac Drive Mount
          </p>
          <div className="space-y-1">
            {mode === 'telegram' && (
              <button
                type="button"
                onClick={onOpenMacMountModal}
                className="w-full flex items-center gap-2.5 px-2.5 py-1.5 rounded-md text-[13px] text-[#374151] dark:text-[#D1D5DB] hover:bg-[#EAECEF] dark:hover:bg-[#23252B] transition-colors"
              >
                <HardDrive className="w-4 h-4 text-[#007AFF] shrink-0" />
                <span className="truncate">Mount in Finder</span>
              </button>
            )}

            <button
              type="button"
              onClick={localFolderName ? onSyncLocalMacFolder : onLinkLocalMacFolder}
              disabled={syncing}
              className="w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-md text-[13px] text-[#374151] dark:text-[#D1D5DB] hover:bg-[#EAECEF] dark:hover:bg-[#23252B] transition-colors disabled:opacity-50"
            >
              <span className="flex items-center gap-2.5 min-w-0">
                {localFolderName ? (
                  <RefreshCw className={`w-4 h-4 text-[#007AFF] shrink-0 ${syncing ? 'animate-spin' : ''}`} />
                ) : (
                  <Link2 className="w-4 h-4 text-[#6B7280] dark:text-[#9CA3AF] shrink-0" />
                )}
                <span className="truncate">
                  {localFolderName ? `Sync ${localFolderName}` : 'Link Local Mac Folder'}
                </span>
              </span>
            </button>
          </div>
        </div>
      </div>

      {/* Real storage summary & account footer */}
      <div className="p-3.5 border-t border-[#E5E7EB] dark:border-[#2A2C32] space-y-3">
        <div className="flex items-center justify-between gap-2 text-xs text-[#6B7280] dark:text-[#9CA3AF] font-mono tabular-nums">
          <span>
            {totalFiles} {totalFiles === 1 ? 'file' : 'files'} · {formatBytes(totalBytes)}
          </span>
        </div>

        {onCheckUpdate && (
          <button
            type="button"
            onClick={onCheckUpdate}
            disabled={checkingUpdate}
            className={`w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-md text-xs transition-colors ${
              updateAvailable
                ? 'bg-[#007AFF]/12 text-[#007AFF] dark:bg-[#007AFF]/20 dark:text-[#60A5FA] font-medium'
                : 'text-[#6B7280] dark:text-[#9CA3AF] hover:text-[#111827] dark:hover:text-[#F3F4F6] hover:bg-[#EAECEF] dark:hover:bg-[#23252B]'
            }`}
          >
            <span className="flex items-center gap-1.5 min-w-0 truncate">
              <ArrowUpCircle className={`w-3.5 h-3.5 shrink-0 ${checkingUpdate ? 'animate-spin' : ''}`} />
              <span className="truncate">
                {checkingUpdate
                  ? 'Checking updates...'
                  : updateAvailable
                    ? 'Update Available'
                    : 'Check for Updates'}
              </span>
            </span>
            {appVersionLabel && (
              <span className="text-[10px] font-mono opacity-80 shrink-0">{appVersionLabel}</span>
            )}
          </button>
        )}

        <div className="flex items-center justify-between gap-2">
          <div className="min-w-0">
            <p className="text-[13px] font-medium text-[#111827] dark:text-[#F3F4F6] truncate">
              {mode === 'telegram' && account
                ? `${account.firstName}${account.lastName ? ` ${account.lastName}` : ''}`
                : localFolderName || 'Local Mac Drive'}
            </p>
            <p className="text-[11px] font-mono tabular-nums text-[#6B7280] dark:text-[#9CA3AF] truncate">
              {mode === 'telegram' && account ? account.phone : 'Local macOS Folder'}
            </p>
          </div>
          <button
            type="button"
            onClick={onSignOut}
            title="Sign out"
            className="p-1.5 rounded-md text-[#6B7280] dark:text-[#9CA3AF] hover:text-[#DC2626] hover:bg-[#FEE2E2]/60 dark:hover:bg-[#3B191B] transition-colors shrink-0"
          >
            <LogOut className="w-4 h-4" />
          </button>
        </div>
      </div>
    </aside>
  );
}
