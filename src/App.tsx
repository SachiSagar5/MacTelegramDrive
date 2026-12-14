import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  ChevronRight,
  Columns3,
  LayoutGrid,
  List,
  PanelRight,
  RefreshCw,
  Search,
  Upload,
  X,
} from 'lucide-react';
import type {
  AuthConfigResponse,
  DriveItem,
  SidebarSection,
  TelegramAccountInfo,
  ViewMode,
  WebDavMountInfo,
} from './types/drive';
import {
  createDriveFolder,
  createDriveTextFile,
  deleteDriveItem,
  downloadMacMountScript,
  fetchAuthConfig,
  fetchDriveFileBlob,
  logoutTelegram,
  syncDriveFromTelegram,
  updateDriveItem,
  uploadFileToTelegramDrive,
} from './services/driveApi';
import {
  type FSDirectoryHandle,
  type FSFileHandle,
  ensureLocalPathDirectory,
  pickLocalMacFolder,
  removeEntryFromLocalFolder,
  scanLocalMacFolder,
  writeBlobToLocalFolder,
} from './services/localMacMount';
import { buildBreadcrumbs, getFolderPathSegments, isEditableTextFile } from './utils/format';
import { LoginView } from './components/LoginView';
import { Sidebar } from './components/Sidebar';
import { FileViewport } from './components/FileViewport';
import { FileEditorModal, InspectorPanel } from './components/InspectorAndEditor';
import { MacMountModal } from './components/MacMountModal';
import { MoveModal, NewDocumentModal, NewFolderModal, RenameModal } from './components/ActionModals';

interface ToastMessage {
  kind: 'info' | 'error';
  text: string;
}

export default function App() {
  // Appearance state
  const [darkMode, setDarkMode] = useState<boolean>(() => {
    if (typeof window === 'undefined') return false;
    return window.matchMedia('(prefers-color-scheme: dark)').matches;
  });

  useEffect(() => {
    document.documentElement.classList.toggle('dark', darkMode);
  }, [darkMode]);

  // Auth & workspace mode state (session token held strictly in memory)
  const [authConfig, setAuthConfig] = useState<AuthConfigResponse | null>(null);
  const [mode, setMode] = useState<'none' | 'telegram' | 'local'>('none');
  const [token, setToken] = useState<string | null>(null);
  const [account, setAccount] = useState<TelegramAccountInfo | null>(null);
  const [mountInfo, setMountInfo] = useState<WebDavMountInfo | null>(null);

  // Local Mac folder handle (works standalone OR linked for two-way sync with Telegram)
  const [localDirHandle, setLocalDirHandle] = useState<FSDirectoryHandle | null>(null);
  const [localFileHandles, setLocalFileHandles] = useState<Map<string, FSFileHandle>>(() => new Map());

  // Drive state
  const [items, setItems] = useState<DriveItem[]>([]);
  const [activeSection, setActiveSection] = useState<SidebarSection>('drive');
  const [currentFolderId, setCurrentFolderId] = useState<string | null>(null);
  const [selectedItemId, setSelectedItemId] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<ViewMode>('list');
  const [searchQuery, setSearchQuery] = useState('');
  const [showInspector, setShowInspector] = useState(true);
  const [loading, setLoading] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [toast, setToast] = useState<ToastMessage | null>(null);

  // Modals
  const [newFolderOpen, setNewFolderOpen] = useState(false);
  const [newDocOpen, setNewDocOpen] = useState(false);
  const [mountModalOpen, setMountModalOpen] = useState(false);
  const [editingItem, setEditingItem] = useState<DriveItem | null>(null);
  const [renamingItem, setRenamingItem] = useState<DriveItem | null>(null);
  const [movingItem, setMovingItem] = useState<DriveItem | null>(null);

  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    fetchAuthConfig()
      .then(setAuthConfig)
      .catch(() => setAuthConfig({ telegramConfigured: false, appUrl: window.location.origin }));
  }, []);

  function notify(text: string, kind: 'info' | 'error' = 'info') {
    setToast({ text, kind });
    setTimeout(() => {
      setToast((prev) => (prev?.text === text ? null : prev));
    }, 4200);
  }

  // Open a real local macOS folder directly
  async function handleOpenLocalMacFolderStandalone() {
    const handle = await pickLocalMacFolder();
    setLoading(true);
    try {
      const scan = await scanLocalMacFolder(handle);
      setLocalDirHandle(handle);
      setLocalFileHandles(scan.fileHandles);
      setItems(scan.items);
      setMode('local');
      setActiveSection('drive');
      setCurrentFolderId(null);
      setSelectedItemId(null);
      notify(`Mounted local Mac folder “${handle.name}”`);
    } finally {
      setLoading(false);
    }
  }

  // Link a local Mac folder alongside an active Telegram Drive session
  async function handleLinkLocalFolder() {
    try {
      const handle = await pickLocalMacFolder();
      setLocalDirHandle(handle);
      if (mode === 'local') {
        const scan = await scanLocalMacFolder(handle);
        setLocalFileHandles(scan.fileHandles);
        setItems(scan.items);
        setCurrentFolderId(null);
        notify(`Switched to local Mac folder “${handle.name}”`);
      } else {
        notify(`Linked Mac folder “${handle.name}”. Click Sync to mirror files.`);
      }
    } catch (err: unknown) {
      if (err instanceof Error && err.name !== 'AbortError') {
        notify(err.message, 'error');
      }
    }
  }

  // Two-way sync between Telegram Drive and a linked local Mac folder
  async function handleTwoWayMacSync() {
    if (!localDirHandle) {
      await handleLinkLocalFolder();
      return;
    }

    setSyncing(true);
    try {
      if (mode === 'local') {
        const scan = await scanLocalMacFolder(localDirHandle);
        setLocalFileHandles(scan.fileHandles);
        setItems(scan.items);
        notify(`Refreshed local Mac folder “${localDirHandle.name}”`);
        return;
      }

      if (!token) return;

      // 1. Pull latest Telegram Drive tree
      const tgSync = await syncDriveFromTelegram(token);
      let latestItems = tgSync.items;

      // 2. Scan local Mac folder
      const localScan = await scanLocalMacFolder(localDirHandle);

      // Helper to resolve/create folder path inside Telegram Drive
      const folderIdByPath = new Map<string, string>();
      function rebuildPathMap(list: DriveItem[]) {
        folderIdByPath.clear();
        for (const entry of list) {
          if (entry.type === 'folder' && !entry.trashed) {
            const pathKey = getFolderPathSegments(list, entry.id).join('/').toLowerCase();
            folderIdByPath.set(pathKey, entry.id);
          }
        }
      }
      rebuildPathMap(latestItems);

      // Create any local folders missing in Telegram Drive
      const localFolders = localScan.items
        .filter((entry) => entry.type === 'folder')
        .sort((a, b) => a.id.split('/').length - b.id.split('/').length);

      for (const localFolder of localFolders) {
        const relPath = localFolder.id.replace(/^local:/, '');
        const key = relPath.toLowerCase();
        if (!folderIdByPath.has(key)) {
          const parts = relPath.split('/');
          const parentPath = parts.slice(0, -1).join('/').toLowerCase();
          const parentId = parentPath ? folderIdByPath.get(parentPath) ?? null : null;
          const res = await createDriveFolder(token, localFolder.name, parentId);
          latestItems = res.items;
          rebuildPathMap(latestItems);
        }
      }

      // Upload local Mac files missing or newer than Telegram Drive
      let pushedCount = 0;
      const localFiles = localScan.items.filter((entry) => entry.type === 'file');
      const localRelPaths = new Set<string>();

      for (const localFile of localFiles) {
        const relPath = localFile.id.replace(/^local:/, '');
        localRelPaths.add(relPath.toLowerCase());
        const parts = relPath.split('/');
        const parentPath = parts.slice(0, -1).join('/').toLowerCase();
        const parentId = parentPath ? folderIdByPath.get(parentPath) ?? null : null;

        const existingTg = latestItems.find(
          (entry) =>
            entry.type === 'file' &&
            !entry.trashed &&
            entry.parentId === parentId &&
            entry.name.toLowerCase() === localFile.name.toLowerCase()
        );

        const localTime = new Date(localFile.updatedAt).getTime();
        const tgTime = existingTg ? new Date(existingTg.updatedAt).getTime() : 0;

        if (!existingTg || localTime > tgTime + 2000) {
          const handle = localScan.fileHandles.get(localFile.id);
          if (handle) {
            const fileObj = await handle.getFile();
            const res = await uploadFileToTelegramDrive(token, fileObj, parentId);
            latestItems = res.items;
            pushedCount += 1;
          }
        }
      }

      // Pull Telegram Drive folders & files missing locally into the Mac folder
      let pulledCount = 0;
      for (const tgItem of latestItems) {
        if (tgItem.trashed) continue;
        if (tgItem.type === 'folder') {
          const segs = getFolderPathSegments(latestItems, tgItem.id);
          await ensureLocalPathDirectory(localDirHandle, segs);
        } else {
          const segs = getFolderPathSegments(latestItems, tgItem.parentId);
          const relKey = [...segs, tgItem.name].join('/').toLowerCase();
          if (!localRelPaths.has(relKey)) {
            const blob = await fetchDriveFileBlob(token, tgItem.id, false);
            await writeBlobToLocalFolder(localDirHandle, segs, tgItem.name, blob);
            pulledCount += 1;
          }
        }
      }

      setItems(latestItems);
      notify(`Synced with “${localDirHandle.name}” (${pushedCount} uploaded, ${pulledCount} downloaded)`);
    } catch (err: unknown) {
      notify(err instanceof Error ? err.message : 'Folder sync failed.', 'error');
    } finally {
      setSyncing(false);
    }
  }

  async function handleRefreshSync() {
    if (mode === 'local') {
      await handleTwoWayMacSync();
      return;
    }
    if (!token) return;
    setSyncing(true);
    try {
      const res = await syncDriveFromTelegram(token);
      setItems(res.items);
      notify('Synced with Telegram Drive');
    } catch (err: unknown) {
      notify(err instanceof Error ? err.message : 'Sync failed.', 'error');
    } finally {
      setSyncing(false);
    }
  }

  async function loadFileBlob(item: DriveItem): Promise<Blob> {
    if (mode === 'local') {
      const handle = localFileHandles.get(item.id);
      if (!handle) throw new Error('Local file handle is unavailable.');
      return handle.getFile();
    }
    if (!token) throw new Error('Not authenticated.');
    return fetchDriveFileBlob(token, item.id, false);
  }

  async function handleDownloadFile(item: DriveItem) {
    try {
      const blob = await loadFileBlob(item);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = item.name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (err: unknown) {
      notify(err instanceof Error ? err.message : 'Download failed.', 'error');
    }
  }

  async function handleCreateFolder(name: string) {
    try {
      if (mode === 'local' && localDirHandle) {
        const segs = [...getFolderPathSegments(items, currentFolderId), name];
        await ensureLocalPathDirectory(localDirHandle, segs);
        const scan = await scanLocalMacFolder(localDirHandle);
        setLocalFileHandles(scan.fileHandles);
        setItems(scan.items);
        notify(`Created folder “${name}”`);
        return;
      }
      if (!token) return;
      const res = await createDriveFolder(token, name, currentFolderId);
      setItems(res.items);
      if (localDirHandle) {
        const segs = [...getFolderPathSegments(res.items, currentFolderId), name];
        await ensureLocalPathDirectory(localDirHandle, segs).catch(() => undefined);
      }
      notify(`Created folder “${name}” in Telegram Drive`);
    } catch (err: unknown) {
      notify(err instanceof Error ? err.message : 'Could not create folder.', 'error');
    }
  }

  async function handleCreateDocument(name: string, content: string) {
    try {
      if (mode === 'local' && localDirHandle) {
        const segs = getFolderPathSegments(items, currentFolderId);
        await writeBlobToLocalFolder(localDirHandle, segs, name, content);
        const scan = await scanLocalMacFolder(localDirHandle);
        setLocalFileHandles(scan.fileHandles);
        setItems(scan.items);
        notify(`Created “${name}”`);
        return;
      }
      if (!token) return;
      const res = await createDriveTextFile(token, name, content, currentFolderId);
      setItems(res.items);
      setSelectedItemId(res.item.id);
      if (localDirHandle) {
        const segs = getFolderPathSegments(res.items, currentFolderId);
        await writeBlobToLocalFolder(localDirHandle, segs, name, content).catch(() => undefined);
      }
      notify(`Created and synced “${name}”`);
    } catch (err: unknown) {
      notify(err instanceof Error ? err.message : 'Could not create document.', 'error');
    }
  }

  async function handleUploadFiles(fileList: FileList) {
    const files = Array.from(fileList);
    if (files.length === 0) return;

    setSyncing(true);
    try {
      if (mode === 'local' && localDirHandle) {
        const segs = getFolderPathSegments(items, currentFolderId);
        for (const file of files) {
          await writeBlobToLocalFolder(localDirHandle, segs, file.name, file);
        }
        const scan = await scanLocalMacFolder(localDirHandle);
        setLocalFileHandles(scan.fileHandles);
        setItems(scan.items);
        notify(`Copied ${files.length} ${files.length === 1 ? 'file' : 'files'} to “${localDirHandle.name}”`);
        return;
      }

      if (!token) return;
      let latestItems = items;
      for (const file of files) {
        const res = await uploadFileToTelegramDrive(token, file, currentFolderId);
        latestItems = res.items;
        if (localDirHandle) {
          const segs = getFolderPathSegments(latestItems, currentFolderId);
          await writeBlobToLocalFolder(localDirHandle, segs, file.name, file).catch(() => undefined);
        }
      }
      setItems(latestItems);
      notify(`Uploaded ${files.length} ${files.length === 1 ? 'file' : 'files'} to Telegram Drive`);
    } catch (err: unknown) {
      notify(err instanceof Error ? err.message : 'Upload failed.', 'error');
    } finally {
      setSyncing(false);
    }
  }

  async function handleSaveEditedFile(item: DriveItem, newContent: string) {
    if (mode === 'local' && localDirHandle) {
      const segs = getFolderPathSegments(items, item.parentId);
      await writeBlobToLocalFolder(localDirHandle, segs, item.name, newContent);
      const scan = await scanLocalMacFolder(localDirHandle);
      setLocalFileHandles(scan.fileHandles);
      setItems(scan.items);
      notify(`Saved “${item.name}” to Mac folder`);
      return;
    }

    if (!token) return;
    const res = await updateDriveItem(token, item.id, { content: newContent });
    setItems(res.items);
    if (localDirHandle) {
      const segs = getFolderPathSegments(res.items, item.parentId);
      await writeBlobToLocalFolder(localDirHandle, segs, item.name, newContent).catch(() => undefined);
    }
    notify(`Saved and synced “${item.name}” to Telegram Drive`);
  }

  async function handleRenameItem(item: DriveItem, newName: string) {
    try {
      if (mode === 'local' && localDirHandle) {
        if (item.type === 'folder') {
          notify('Renaming folders directly is supported in Telegram Drive mode.', 'error');
          return;
        }
        const blob = await loadFileBlob(item);
        const segs = getFolderPathSegments(items, item.parentId);
        await writeBlobToLocalFolder(localDirHandle, segs, newName, blob);
        await removeEntryFromLocalFolder(localDirHandle, segs, item.name);
        const scan = await scanLocalMacFolder(localDirHandle);
        setLocalFileHandles(scan.fileHandles);
        setItems(scan.items);
        notify(`Renamed to “${newName}”`);
        return;
      }
      if (!token) return;
      const res = await updateDriveItem(token, item.id, { name: newName });
      setItems(res.items);
      notify(`Renamed to “${newName}”`);
    } catch (err: unknown) {
      notify(err instanceof Error ? err.message : 'Rename failed.', 'error');
    }
  }

  async function handleMoveItem(item: DriveItem, targetParentId: string | null) {
    try {
      if (mode === 'local' && localDirHandle) {
        if (item.type === 'folder') {
          notify('Moving folders is supported in Telegram Drive mode.', 'error');
          return;
        }
        const blob = await loadFileBlob(item);
        const oldSegs = getFolderPathSegments(items, item.parentId);
        const newSegs = getFolderPathSegments(items, targetParentId);
        await writeBlobToLocalFolder(localDirHandle, newSegs, item.name, blob);
        await removeEntryFromLocalFolder(localDirHandle, oldSegs, item.name);
        const scan = await scanLocalMacFolder(localDirHandle);
        setLocalFileHandles(scan.fileHandles);
        setItems(scan.items);
        notify(`Moved “${item.name}”`);
        return;
      }
      if (!token) return;
      const res = await updateDriveItem(token, item.id, { parentId: targetParentId });
      setItems(res.items);
      notify(`Moved “${item.name}”`);
    } catch (err: unknown) {
      notify(err instanceof Error ? err.message : 'Move failed.', 'error');
    }
  }

  async function handleToggleStar(item: DriveItem) {
    if (mode === 'local') {
      setItems((prev) =>
        prev.map((entry) => (entry.id === item.id ? { ...entry, starred: !entry.starred } : entry))
      );
      return;
    }
    if (!token) return;
    try {
      const res = await updateDriveItem(token, item.id, { starred: !item.starred });
      setItems(res.items);
    } catch (err: unknown) {
      notify(err instanceof Error ? err.message : 'Could not update star.', 'error');
    }
  }

  async function handleTrashItem(item: DriveItem) {
    try {
      if (mode === 'local' && localDirHandle) {
        const segs = getFolderPathSegments(items, item.parentId);
        await removeEntryFromLocalFolder(localDirHandle, segs, item.name);
        const scan = await scanLocalMacFolder(localDirHandle);
        setLocalFileHandles(scan.fileHandles);
        setItems(scan.items);
        if (selectedItemId === item.id) setSelectedItemId(null);
        notify(`Removed “${item.name}” from Mac folder`);
        return;
      }
      if (!token) return;
      const res = await deleteDriveItem(token, item.id, false);
      setItems(res.items);
      if (selectedItemId === item.id) setSelectedItemId(null);
      notify(`Moved “${item.name}” to Trash`);
    } catch (err: unknown) {
      notify(err instanceof Error ? err.message : 'Could not move to Trash.', 'error');
    }
  }

  async function handleRestoreItem(item: DriveItem) {
    if (!token) return;
    try {
      const res = await updateDriveItem(token, item.id, { trashed: false });
      setItems(res.items);
      notify(`Restored “${item.name}”`);
    } catch (err: unknown) {
      notify(err instanceof Error ? err.message : 'Restore failed.', 'error');
    }
  }

  async function handlePermanentDelete(item: DriveItem) {
    if (!token) return;
    try {
      const res = await deleteDriveItem(token, item.id, true);
      setItems(res.items);
      if (selectedItemId === item.id) setSelectedItemId(null);
      notify(`Permanently deleted “${item.name}”`);
    } catch (err: unknown) {
      notify(err instanceof Error ? err.message : 'Permanent delete failed.', 'error');
    }
  }

  async function handleSignOut() {
    if (token) {
      await logoutTelegram(token);
    }
    setMode('none');
    setToken(null);
    setAccount(null);
    setMountInfo(null);
    setLocalDirHandle(null);
    setLocalFileHandles(new Map());
    setItems([]);
    setSelectedItemId(null);
    setCurrentFolderId(null);
  }

  // Filter & sort items for active section
  const visibleItems = useMemo(() => {
    const query = searchQuery.trim().toLowerCase();
    let list: DriveItem[] = [];

    if (query) {
      list = items.filter((item) => !item.trashed && item.name.toLowerCase().includes(query));
    } else if (activeSection === 'trash') {
      list = items.filter((item) => item.trashed);
    } else if (activeSection === 'starred') {
      list = items.filter((item) => !item.trashed && item.starred);
    } else if (activeSection === 'recent') {
      list = items
        .filter((item) => !item.trashed && item.type === 'file')
        .sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime())
        .slice(0, 40);
      return list;
    } else {
      list = items.filter((item) => !item.trashed && item.parentId === currentFolderId);
    }

    return [...list].sort((a, b) => {
      if (a.type !== b.type) return a.type === 'folder' ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
  }, [items, activeSection, currentFolderId, searchQuery]);

  const breadcrumbs = useMemo(
    () => (activeSection === 'drive' ? buildBreadcrumbs(items, currentFolderId) : []),
    [items, activeSection, currentFolderId]
  );

  const selectedItem = useMemo(
    () => items.find((entry) => entry.id === selectedItemId) ?? null,
    [items, selectedItemId]
  );

  if (mode === 'none') {
    return (
      <LoginView
        authConfig={authConfig}
        darkMode={darkMode}
        onToggleTheme={() => setDarkMode((d) => !d)}
        onAuthenticated={(payload) => {
          setToken(payload.token);
          setAccount(payload.account);
          setItems(payload.items);
          setMountInfo(payload.mountInfo);
          setMode('telegram');
          setActiveSection('drive');
          setCurrentFolderId(null);
          notify(`Signed in to Telegram Drive (${payload.account.storageTitle})`);
        }}
        onOpenLocalMacFolder={handleOpenLocalMacFolderStandalone}
      />
    );
  }

  return (
    <div className="h-screen w-screen flex overflow-hidden bg-[#F5F6F8] dark:bg-[#141518] text-[#111827] dark:text-[#F3F4F6]">
      {/* Hidden native file input */}
      <input
        ref={fileInputRef}
        type="file"
        multiple
        className="hidden"
        onChange={(e) => {
          if (e.target.files && e.target.files.length > 0) {
            handleUploadFiles(e.target.files);
            e.target.value = '';
          }
        }}
      />

      {/* Left macOS Finder Sidebar */}
      <Sidebar
        mode={mode}
        account={account}
        localFolderName={localDirHandle?.name ?? null}
        items={items}
        activeSection={activeSection}
        currentFolderId={currentFolderId}
        darkMode={darkMode}
        syncing={syncing}
        onSelectSection={(section, folderId) => {
          setActiveSection(section);
          if (section === 'drive') {
            setCurrentFolderId(folderId ?? null);
          }
          setSelectedItemId(null);
        }}
        onNewFolder={() => {
          setActiveSection('drive');
          setNewFolderOpen(true);
        }}
        onNewDocument={() => {
          setActiveSection('drive');
          setNewDocOpen(true);
        }}
        onUploadClick={() => {
          setActiveSection('drive');
          fileInputRef.current?.click();
        }}
        onOpenMacMountModal={() => setMountModalOpen(true)}
        onLinkLocalMacFolder={handleLinkLocalFolder}
        onSyncLocalMacFolder={handleTwoWayMacSync}
        onToggleTheme={() => setDarkMode((d) => !d)}
        onSignOut={handleSignOut}
      />

      {/* Center Workspace Column */}
      <div className="flex-1 flex flex-col min-w-0">
        {/* Top macOS Finder Toolbar */}
        <header className="h-14 px-4 flex items-center justify-between gap-4 bg-[#FAFAFB] dark:bg-[#17181C] border-b border-[#E5E7EB] dark:border-[#2A2C32] shrink-0">
          {/* Contextual Breadcrumb Trail */}
          <nav aria-label="Breadcrumb" className="flex items-center gap-1 min-w-0 text-sm overflow-x-auto">
            <button
              type="button"
              onClick={() => {
                setActiveSection('drive');
                setCurrentFolderId(null);
              }}
              className={`font-medium whitespace-nowrap shrink-0 px-1.5 py-1 rounded hover:bg-[#EAECEF] dark:hover:bg-[#23252B] transition-colors ${
                activeSection === 'drive' && currentFolderId === null
                  ? 'text-[#111827] dark:text-[#F9FAFB]'
                  : 'text-[#6B7280] dark:text-[#9CA3AF]'
              }`}
            >
              {activeSection === 'drive'
                ? mode === 'telegram'
                  ? 'Telegram Drive'
                  : localDirHandle?.name || 'Mac Folder'
                : activeSection === 'recent'
                  ? 'Recent'
                  : activeSection === 'starred'
                    ? 'Starred'
                    : 'Trash'}
            </button>

            {breadcrumbs.map((crumb, idx) => {
              const isLast = idx === breadcrumbs.length - 1;
              return (
                <React.Fragment key={crumb.id}>
                  <ChevronRight className="w-3.5 h-3.5 text-[#9CA3AF] shrink-0" />
                  <button
                    type="button"
                    onClick={() => setCurrentFolderId(crumb.id)}
                    className={`truncate max-w-[160px] px-1.5 py-1 rounded hover:bg-[#EAECEF] dark:hover:bg-[#23252B] transition-colors ${
                      isLast
                        ? 'font-semibold text-[#111827] dark:text-[#F9FAFB]'
                        : 'text-[#6B7280] dark:text-[#9CA3AF]'
                    }`}
                  >
                    {crumb.name}
                  </button>
                </React.Fragment>
              );
            })}
          </nav>

          {/* Right Toolbar Controls */}
          <div className="flex items-center gap-2.5 shrink-0">
            {/* Search input */}
            <div className="relative hidden md:block w-52">
              <Search className="w-3.5 h-3.5 text-[#9CA3AF] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="search"
                placeholder="Search drive"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                className="w-full pl-8 pr-3 py-1.5 text-xs rounded-md border border-[#E5E7EB] dark:border-[#2A2C32] bg-white dark:bg-[#141518] text-[#111827] dark:text-[#F3F4F6] placeholder:text-[#9CA3AF] focus:outline-none focus:ring-2 focus:ring-[#007AFF]/35 focus:border-[#007AFF]"
              />
            </div>

            {/* macOS Finder View Segmented Control */}
            <div className="inline-flex items-center p-0.5 rounded-md bg-[#EAECEF] dark:bg-[#23252B]">
              {(
                [
                  { id: 'list', icon: List, label: 'List view' },
                  { id: 'grid', icon: LayoutGrid, label: 'Icon grid view' },
                  { id: 'columns', icon: Columns3, label: 'Column view' },
                ] as const
              ).map(({ id, icon: Icon, label }) => (
                <button
                  key={id}
                  type="button"
                  title={label}
                  aria-label={label}
                  onClick={() => setViewMode(id)}
                  className={`p-1.5 rounded transition-colors ${
                    viewMode === id
                      ? 'bg-white dark:bg-[#141518] text-[#111827] dark:text-[#F9FAFB] shadow-xs'
                      : 'text-[#6B7280] dark:text-[#9CA3AF] hover:text-[#111827] dark:hover:text-[#F3F4F6]'
                  }`}
                >
                  <Icon className="w-3.5 h-3.5" />
                </button>
              ))}
            </div>

            <button
              type="button"
              onClick={handleRefreshSync}
              disabled={syncing}
              title="Sync with Telegram Drive"
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium rounded-md border border-[#E5E7EB] dark:border-[#2A2C32] bg-white dark:bg-[#1C1D21] text-[#374151] dark:text-[#D1D5DB] hover:bg-[#F3F4F6] dark:hover:bg-[#23252B] disabled:opacity-50 whitespace-nowrap"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${syncing ? 'animate-spin' : ''}`} />
              <span className="hidden sm:inline">{syncing ? 'Syncing' : 'Sync'}</span>
            </button>

            <button
              type="button"
              onClick={() => {
                setActiveSection('drive');
                fileInputRef.current?.click();
              }}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-[#007AFF] hover:bg-[#0066D6] rounded-md transition-colors whitespace-nowrap"
            >
              <Upload className="w-3.5 h-3.5" />
              <span>Upload</span>
            </button>

            <button
              type="button"
              onClick={() => setShowInspector((prev) => !prev)}
              title="Toggle inspector panel"
              aria-label="Toggle inspector panel"
              className={`p-1.5 rounded-md border transition-colors ${
                showInspector
                  ? 'border-[#007AFF]/40 bg-[#007AFF]/10 text-[#007AFF]'
                  : 'border-[#E5E7EB] dark:border-[#2A2C32] bg-white dark:bg-[#1C1D21] text-[#6B7280] dark:text-[#9CA3AF]'
              }`}
            >
              <PanelRight className="w-4 h-4" />
            </button>
          </div>
        </header>

        {/* Main split content: File Viewport + Optional Right Inspector */}
        <div className="flex-1 flex min-h-0">
          <FileViewport
            allItems={items}
            visibleItems={visibleItems}
            viewMode={viewMode}
            activeSection={activeSection}
            currentFolderId={currentFolderId}
            selectedItemId={selectedItemId}
            loading={loading}
            onSelectItem={(item) => setSelectedItemId(item ? item.id : null)}
            onOpenFolder={(folderId) => {
              setActiveSection('drive');
              setCurrentFolderId(folderId);
              setSearchQuery('');
            }}
            onOpenFile={(item) => {
              setSelectedItemId(item.id);
              if (isEditableTextFile(item)) {
                setEditingItem(item);
              } else {
                setShowInspector(true);
              }
            }}
            onDownloadFile={handleDownloadFile}
            onRenameItem={(item) => setRenamingItem(item)}
            onMoveItem={(item) => setMovingItem(item)}
            onToggleStar={handleToggleStar}
            onTrashItem={handleTrashItem}
            onRestoreItem={handleRestoreItem}
            onPermanentDelete={handlePermanentDelete}
            onDropFiles={handleUploadFiles}
            onNewFolder={() => setNewFolderOpen(true)}
            onNewDocument={() => setNewDocOpen(true)}
            onUploadClick={() => fileInputRef.current?.click()}
          />

          {showInspector && (
            <InspectorPanel
              item={selectedItem}
              allItems={items}
              loadFileBlob={loadFileBlob}
              onOpenEditor={(item) => setEditingItem(item)}
              onDownload={handleDownloadFile}
              onRename={(item) => setRenamingItem(item)}
              onMove={(item) => setMovingItem(item)}
              onToggleStar={handleToggleStar}
              onTrash={handleTrashItem}
              onClose={() => setShowInspector(false)}
            />
          )}
        </div>
      </div>

      {/* Inline File Editor Modal */}
      {editingItem && (
        <FileEditorModal
          item={editingItem}
          loadFileBlob={loadFileBlob}
          onSave={handleSaveEditedFile}
          onClose={() => setEditingItem(null)}
        />
      )}

      {/* macOS Finder Mount Sheet */}
      {mountModalOpen && (
        <MacMountModal
          mountInfo={mountInfo}
          localFolderName={localDirHandle?.name ?? null}
          syncingLocal={syncing}
          onDownloadMountScript={async () => {
            if (!token) return;
            await downloadMacMountScript(token);
            notify('Downloaded Mount-TeleMount.command');
          }}
          onLinkLocalFolder={handleLinkLocalFolder}
          onSyncLocalFolder={handleTwoWayMacSync}
          onClose={() => setMountModalOpen(false)}
        />
      )}

      {/* Folder / Document / Rename / Move Modals */}
      {newFolderOpen && (
        <NewFolderModal onConfirm={handleCreateFolder} onClose={() => setNewFolderOpen(false)} />
      )}
      {newDocOpen && (
        <NewDocumentModal onConfirm={handleCreateDocument} onClose={() => setNewDocOpen(false)} />
      )}
      {renamingItem && (
        <RenameModal
          item={renamingItem}
          onConfirm={(newName) => handleRenameItem(renamingItem, newName)}
          onClose={() => setRenamingItem(null)}
        />
      )}
      {movingItem && (
        <MoveModal
          item={movingItem}
          allItems={items}
          onConfirm={(targetParentId) => handleMoveItem(movingItem, targetParentId)}
          onClose={() => setMovingItem(null)}
        />
      )}

      {/* Subtle transient feedback toast */}
      {toast && (
        <div
          role="status"
          className={`fixed bottom-5 right-5 z-50 flex items-center gap-2.5 px-4 py-2.5 rounded-lg border shadow-lg text-xs font-medium ${
            toast.kind === 'error'
              ? 'bg-[#FEF2F2] dark:bg-[#2A1718] border-[#DC2626]/30 text-[#B91C1C] dark:text-[#FCA5A5]'
              : 'bg-white dark:bg-[#1C1D21] border-[#E5E7EB] dark:border-[#2A2C32] text-[#111827] dark:text-[#F3F4F6]'
          }`}
        >
          {toast.kind === 'error' ? (
            <AlertCircle className="w-4 h-4 shrink-0 text-[#DC2626]" />
          ) : (
            <CheckCircle2 className="w-4 h-4 shrink-0 text-[#16A34A]" />
          )}
          <span>{toast.text}</span>
          <button
            type="button"
            onClick={() => setToast(null)}
            aria-label="Dismiss notification"
            className="p-0.5 rounded hover:bg-black/5 dark:hover:bg-white/10"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}
    </div>
  );
}
