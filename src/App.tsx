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
  AppUpdateStatus,
  AuthConfigResponse,
  DriveItem,
  SidebarSection,
  TelegramAccountInfo,
  TransferTask,
  ViewMode,
  WebDavMountInfo,
} from './types/drive';
import {
  applyDesktopUpdateApi,
  cancelResumableUploadApi,
  checkAppUpdateApi,
  completeResumableUploadApi,
  createDriveFolder,
  createDriveTextFile,
  deleteDriveItem,
  downloadLocalMacDriveScript,
  downloadMacAppZip,
  downloadMacDmgBuilderScript,
  downloadMacMountScript,
  emptyDriveTrash,
  fetchAuthConfig,
  fetchDesktopMountStatus,
  fetchDriveFileBlob,
  fetchDriveFileRangeChunk,
  fetchHealthProbe,
  getResumableUploadStatusApi,
  initResumableUploadApi,
  logoutTelegram,
  restoreActiveSession,
  setDesktopUpdateSourceApi,
  syncDriveFromTelegram,
  triggerDesktopFinderMount,
  triggerDesktopFinderUnmount,
  updateDriveItem,
  uploadChunkApi,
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
import {
  buildBreadcrumbs,
  getFolderPathSegments,
  getTelegramStreamUrl,
  isEditableTextFile,
  isPreviewableMedia,
} from './utils/format';
import { LoginView } from './components/LoginView';
import { Sidebar } from './components/Sidebar';
import { FileViewport } from './components/FileViewport';
import { FileEditorModal, InspectorPanel } from './components/InspectorAndEditor';
import { MediaPreviewModal } from './components/MediaPreviewModal';
import { MacMountModal } from './components/MacMountModal';
import { MoveModal, NewDocumentModal, NewFolderModal, RenameModal } from './components/ActionModals';
import { TransferManager } from './components/TransferManager';
import { UpdateBanner } from './components/UpdateBanner';

interface ToastMessage {
  kind: 'info' | 'error';
  text: string;
}

interface UploadRuntime {
  file: File;
  parentId: string | null;
  uploadId?: string;
  chunkSize: number;
  uploadedBytes: number;
  paused: boolean;
  canceled: boolean;
  abortController: AbortController | null;
}

interface DownloadRuntime {
  item: DriveItem;
  totalBytes: number;
  downloadedBytes: number;
  chunks: BlobPart[];
  paused: boolean;
  canceled: boolean;
  abortController: AbortController | null;
}

const DOWNLOAD_RANGE_CHUNK_BYTES = 2 * 1024 * 1024; // 2 MB resumable download chunks

export default function App() {
  // Appearance state
  const [darkMode, setDarkMode] = useState<boolean>(() => {
    if (typeof window === 'undefined') return false;
    return window.matchMedia('(prefers-color-scheme: dark)').matches;
  });

  useEffect(() => {
    document.documentElement.classList.toggle('dark', darkMode);
  }, [darkMode]);

  // Auth & workspace mode state (session persisted via server HttpOnly cookie)
  const [bootingSession, setBootingSession] = useState(true);
  const [authConfig, setAuthConfig] = useState<AuthConfigResponse | null>(null);
  const [mode, setMode] = useState<'none' | 'telegram' | 'local'>('none');
  const [account, setAccount] = useState<TelegramAccountInfo | null>(null);
  const [mountInfo, setMountInfo] = useState<WebDavMountInfo | null>(null);
  const [desktopMounted, setDesktopMounted] = useState(false);
  const [desktopMountPoint, setDesktopMountPoint] = useState('~/TeleMount');

  // Local Mac folder handle (works standalone OR linked for live two-way sync with Telegram)
  const [localDirHandle, setLocalDirHandle] = useState<FSDirectoryHandle | null>(null);
  const [localFileHandles, setLocalFileHandles] = useState<Map<string, FSFileHandle>>(() => new Map());
  const [autoSyncEnabled, setAutoSyncEnabled] = useState(true);

  useEffect(() => {
    if (authConfig?.desktopMountPoint) {
      setDesktopMountPoint(authConfig.desktopMountPoint);
    }
  }, [authConfig?.desktopMountPoint]);

  useEffect(() => {
    if (!authConfig?.desktopMode || mode !== 'telegram') {
      setDesktopMounted(false);
      return;
    }
    let active = true;
    const refreshStatus = () => {
      fetchDesktopMountStatus()
        .then((res) => {
          if (active) {
            setDesktopMounted(res.mounted);
            if (res.mountPoint) setDesktopMountPoint(res.mountPoint);
          }
        })
        .catch(() => undefined);
    };
    refreshStatus();
    const timer = window.setInterval(refreshStatus, 8000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [authConfig?.desktopMode, mode]);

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

  // Resumable Upload & Download transfer manager state
  const [transfers, setTransfers] = useState<TransferTask[]>([]);
  const uploadRuntimesRef = useRef<Map<string, UploadRuntime>>(new Map());
  const downloadRuntimesRef = useRef<Map<string, DownloadRuntime>>(new Map());
  const syncingRef = useRef(false);

  // Modals
  const [newFolderOpen, setNewFolderOpen] = useState(false);
  const [newDocOpen, setNewDocOpen] = useState(false);
  const [mountModalOpen, setMountModalOpen] = useState(false);
  const [editingItem, setEditingItem] = useState<DriveItem | null>(null);
  const [previewingItem, setPreviewingItem] = useState<DriveItem | null>(null);
  const [renamingItem, setRenamingItem] = useState<DriveItem | null>(null);
  const [movingItem, setMovingItem] = useState<DriveItem | null>(null);

  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // Live change detection & in-place update state (works in both Mac Desktop App & Web App)
  const bootBuildIdRef = useRef<string | null>(null);
  const [updateStatus, setUpdateStatus] = useState<AppUpdateStatus | null>(null);
  const [updateAvailable, setUpdateAvailable] = useState(false);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [installingUpdate, setInstallingUpdate] = useState(false);
  const [installPhase, setInstallPhase] = useState<string | null>(null);
  const [updateError, setUpdateError] = useState<string | null>(null);
  const [updateDismissed, setUpdateDismissed] = useState(false);

  async function runUpdateCheck(manual = false) {
    if (installingUpdate) return;
    if (manual) {
      setCheckingUpdate(true);
      setUpdateError(null);
    }
    try {
      const res = await checkAppUpdateApi();
      setUpdateStatus(res);

      if (!bootBuildIdRef.current && res.currentBuildId) {
        bootBuildIdRef.current = res.currentBuildId;
      }

      const hasUpdate = res.desktopMode
        ? Boolean(res.updateAvailable)
        : Boolean(bootBuildIdRef.current && res.latestBuildId && res.latestBuildId !== bootBuildIdRef.current);

      if (hasUpdate) {
        setUpdateAvailable(true);
        if (manual) setUpdateDismissed(false);
      } else {
        setUpdateAvailable(false);
        if (manual) {
          if (res.error) {
            notify(res.error, 'error');
          } else {
            notify(`TeleMount v${res.currentVersion} (${res.currentBuildId.slice(0, 7)}) is up to date`);
          }
        }
      }
    } catch (err: unknown) {
      if (manual) {
        notify(err instanceof Error ? err.message : 'Unable to check for updates.', 'error');
      }
    } finally {
      if (manual) setCheckingUpdate(false);
    }
  }

  // Poll automatically on boot, every 45 seconds, and whenever the app window regains focus
  useEffect(() => {
    void runUpdateCheck(false);
    const interval = window.setInterval(() => {
      void runUpdateCheck(false);
    }, 45000);
    const onFocus = () => {
      void runUpdateCheck(false);
    };
    window.addEventListener('focus', onFocus);
    return () => {
      window.clearInterval(interval);
      window.removeEventListener('focus', onFocus);
    };
  }, []);

  async function handleSaveUpdateServerUrl(url: string) {
    setUpdateError(null);
    try {
      await setDesktopUpdateSourceApi(url);
      notify('Saved update server URL');
      await runUpdateCheck(true);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unable to save update server URL.';
      setUpdateError(msg);
      notify(msg, 'error');
    }
  }

  async function handleApplyUpdate() {
    setUpdateError(null);
    if (!updateStatus?.desktopMode) {
      window.location.reload();
      return;
    }

    const previousBuildId = updateStatus.currentBuildId;
    setInstallingUpdate(true);
    setInstallPhase('Downloading & installing latest TeleMount build...');
    try {
      const res = await applyDesktopUpdateApi();
      const targetBuildId = res.updatedBuildId;
      setInstallPhase('Restarting TeleMount in place (keeping your login & data)...');

      // Wait briefly for the old process to exit(42), then poll /api/health until the restarted server responds
      await new Promise((r) => setTimeout(r, 900));
      let sawRestart = false;
      for (let attempt = 0; attempt < 80; attempt++) {
        try {
          const probe = await fetchHealthProbe();
          if (probe.ok) {
            if (!targetBuildId || probe.buildId === targetBuildId || probe.buildId !== previousBuildId || sawRestart) {
              window.location.reload();
              return;
            }
          }
        } catch {
          sawRestart = true;
        }
        await new Promise((r) => setTimeout(r, 500));
      }
      window.location.reload();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unable to install update.';
      setInstallingUpdate(false);
      setInstallPhase(null);
      setUpdateError(msg);
      notify(msg, 'error');
    }
  }

  const [bootTakingLong, setBootTakingLong] = useState(false);

  // Boot: restore active Telegram session from HttpOnly cookie so page refresh never logs user out
  useEffect(() => {
    let active = true;
    const slowTimer = window.setTimeout(() => {
      if (active) setBootTakingLong(true);
    }, 3000);
    const hardStopTimer = window.setTimeout(() => {
      if (active) setBootingSession(false);
    }, 10000);

    Promise.all([
      fetchAuthConfig().catch(() => ({ telegramConfigured: false, appUrl: window.location.origin })),
      restoreActiveSession().catch(() => ({ authenticated: false as const })),
    ])
      .then(([cfg, sessionRes]) => {
        if (!active) return;
        setAuthConfig(cfg);
        if (sessionRes.authenticated) {
          setAccount(sessionRes.account);
          setItems(sessionRes.items);
          setMountInfo(sessionRes.mountInfo);
          setMode('telegram');
          setActiveSection('drive');
          // Refresh fresh Telegram messages asynchronously after UI is already interactive
          void syncDriveFromTelegram()
            .then((syncRes) => {
              if (active && Array.isArray(syncRes.items)) {
                setItems(syncRes.items);
              }
            })
            .catch(() => undefined);
        }
      })
      .finally(() => {
        window.clearTimeout(slowTimer);
        window.clearTimeout(hardStopTimer);
        if (active) setBootingSession(false);
      });

    return () => {
      active = false;
      window.clearTimeout(slowTimer);
      window.clearTimeout(hardStopTimer);
    };
  }, []);

  function notify(text: string, kind: 'info' | 'error' = 'info') {
    setToast({ text, kind });
    setTimeout(() => {
      setToast((prev) => (prev?.text === text ? null : prev));
    }, 4200);
  }

  function updateTransferTask(id: string, patch: Partial<TransferTask>) {
    setTransfers((prev) => prev.map((t) => (t.id === id ? { ...t, ...patch } : t)));
  }

  // --- Resumable Chunked Upload Execution (No file size limit) ---
  async function runResumableUpload(taskId: string) {
    const rt = uploadRuntimesRef.current.get(taskId);
    if (!rt || rt.canceled) return;

    rt.paused = false;
    updateTransferTask(taskId, { state: 'active', error: undefined });

    try {
      // Step 1: Initialize or resume existing upload session on server
      if (!rt.uploadId) {
        const init = await initResumableUploadApi({
          fileName: rt.file.name,
          fileSize: rt.file.size,
          mimeType: rt.file.type || 'application/octet-stream',
          parentId: rt.parentId,
          lastModified: rt.file.lastModified || 0,
        });
        rt.uploadId = init.uploadId;
        rt.chunkSize = init.chunkSize;
        rt.uploadedBytes = init.uploadedBytes;
        updateTransferTask(taskId, {
          uploadId: init.uploadId,
          transferredBytes: init.uploadedBytes,
          resumed: init.resumed,
        });
      } else {
        // Query server for exact persisted byte offset before resuming
        const status = await getResumableUploadStatusApi(rt.uploadId);
        rt.uploadedBytes = status.uploadedBytes;
        updateTransferTask(taskId, {
          transferredBytes: status.uploadedBytes,
          resumed: status.uploadedBytes > 0,
        });
        if (status.state === 'completed' && status.items) {
          setItems(status.items);
          updateTransferTask(taskId, { state: 'completed', transferredBytes: rt.file.size, telegramProgress: 1 });
          return;
        }
      }

      // Step 2: Stream file in resumable chunks
      while (rt.uploadedBytes < rt.file.size) {
        if (rt.paused || rt.canceled) return;
        const start = rt.uploadedBytes;
        const end = Math.min(rt.file.size, start + rt.chunkSize);
        const slice = rt.file.slice(start, end);

        const controller = new AbortController();
        rt.abortController = controller;
        const startedAt = performance.now();

        const ack = await uploadChunkApi(rt.uploadId!, start, slice, controller.signal);
        const elapsedSec = Math.max(0.05, (performance.now() - startedAt) / 1000);
        const speed = Math.round((end - start) / elapsedSec);

        rt.uploadedBytes = ack.uploadedBytes;
        rt.abortController = null;
        updateTransferTask(taskId, {
          transferredBytes: rt.uploadedBytes,
          speedBytesPerSec: speed,
        });
      }

      if (rt.paused || rt.canceled) return;

      // Step 3: Trigger Telegram MTProto disk-streamed sync & poll real-time progress
      updateTransferTask(taskId, {
        state: 'syncing_telegram',
        transferredBytes: rt.file.size,
        speedBytesPerSec: 0,
      });

      await completeResumableUploadApi(rt.uploadId!);

      while (!rt.canceled) {
        const status = await getResumableUploadStatusApi(rt.uploadId!);
        updateTransferTask(taskId, {
          telegramProgress: status.telegramProgress,
        });

        if (status.state === 'completed') {
          if (status.items) {
            setItems(status.items);
          }
          if (localDirHandle && status.items) {
            const segs = getFolderPathSegments(status.items, rt.parentId);
            await writeBlobToLocalFolder(localDirHandle, segs, rt.file.name, rt.file).catch(() => undefined);
          }
          updateTransferTask(taskId, {
            state: 'completed',
            telegramProgress: 1,
            transferredBytes: rt.file.size,
          });
          notify(`Uploaded “${rt.file.name}” to Telegram Drive`);
          return;
        }

        if (status.state === 'error') {
          throw new Error(status.error || 'Telegram upload failed.');
        }

        await new Promise((r) => setTimeout(r, 650));
      }
    } catch (err: unknown) {
      if (rt.paused || rt.canceled || (err instanceof Error && err.name === 'AbortError')) {
        if (rt.paused && !rt.canceled) {
          updateTransferTask(taskId, { state: 'paused', speedBytesPerSec: 0 });
        }
        return;
      }
      const message = err instanceof Error ? err.message : 'Upload interrupted';
      updateTransferTask(taskId, { state: 'error', error: message, speedBytesPerSec: 0 });
      notify(`Upload paused due to error: ${message}`, 'error');
    } finally {
      rt.abortController = null;
    }
  }

  // --- Resumable Range Download Execution ---
  async function runResumableDownload(taskId: string) {
    const rt = downloadRuntimesRef.current.get(taskId);
    if (!rt || rt.canceled) return;

    rt.paused = false;
    updateTransferTask(taskId, { state: 'active', error: undefined });

    try {
      if (rt.totalBytes === 0) {
        const emptyBlob = new Blob([], { type: rt.item.mimeType || 'application/octet-stream' });
        triggerBrowserSave(emptyBlob, rt.item.name);
        updateTransferTask(taskId, { state: 'completed', transferredBytes: 0 });
        return;
      }

      while (rt.downloadedBytes < rt.totalBytes) {
        if (rt.paused || rt.canceled) return;
        const start = rt.downloadedBytes;
        const end = Math.min(rt.totalBytes - 1, start + DOWNLOAD_RANGE_CHUNK_BYTES - 1);

        const controller = new AbortController();
        rt.abortController = controller;
        const startedAt = performance.now();

        const part = await fetchDriveFileRangeChunk(rt.item.id, start, end, controller.signal);
        const elapsedSec = Math.max(0.05, (performance.now() - startedAt) / 1000);
        const speed = Math.round(part.data.byteLength / elapsedSec);

        rt.chunks.push(part.data.slice().buffer);
        rt.downloadedBytes += part.data.byteLength;
        if (part.totalSize > 0) {
          rt.totalBytes = part.totalSize;
        }
        rt.abortController = null;

        updateTransferTask(taskId, {
          transferredBytes: rt.downloadedBytes,
          totalBytes: rt.totalBytes,
          speedBytesPerSec: speed,
        });

        if (part.data.byteLength === 0) break;
      }

      if (rt.paused || rt.canceled) return;

      const finalBlob = new Blob(rt.chunks, { type: rt.item.mimeType || 'application/octet-stream' });
      triggerBrowserSave(finalBlob, rt.item.name);
      rt.chunks = [];
      updateTransferTask(taskId, {
        state: 'completed',
        transferredBytes: rt.totalBytes,
        speedBytesPerSec: 0,
      });
      notify(`Downloaded “${rt.item.name}”`);
    } catch (err: unknown) {
      if (rt.paused || rt.canceled || (err instanceof Error && err.name === 'AbortError')) {
        if (rt.paused && !rt.canceled) {
          updateTransferTask(taskId, { state: 'paused', speedBytesPerSec: 0 });
        }
        return;
      }
      const message = err instanceof Error ? err.message : 'Download interrupted';
      updateTransferTask(taskId, { state: 'error', error: message, speedBytesPerSec: 0 });
      notify(`Download paused due to error: ${message}`, 'error');
    } finally {
      rt.abortController = null;
    }
  }

  function triggerBrowserSave(blob: Blob, filename: string) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
  }

  function handlePauseTransfer(taskId: string) {
    const up = uploadRuntimesRef.current.get(taskId);
    if (up) {
      up.paused = true;
      up.abortController?.abort();
      updateTransferTask(taskId, { state: 'paused', speedBytesPerSec: 0 });
      return;
    }
    const dl = downloadRuntimesRef.current.get(taskId);
    if (dl) {
      dl.paused = true;
      dl.abortController?.abort();
      updateTransferTask(taskId, { state: 'paused', speedBytesPerSec: 0 });
    }
  }

  function handleResumeTransfer(taskId: string) {
    if (uploadRuntimesRef.current.has(taskId)) {
      updateTransferTask(taskId, { resumed: true });
      void runResumableUpload(taskId);
      return;
    }
    if (downloadRuntimesRef.current.has(taskId)) {
      updateTransferTask(taskId, { resumed: true });
      void runResumableDownload(taskId);
    }
  }

  async function handleCancelTransfer(taskId: string) {
    const up = uploadRuntimesRef.current.get(taskId);
    if (up) {
      up.canceled = true;
      up.abortController?.abort();
      if (up.uploadId) {
        await cancelResumableUploadApi(up.uploadId);
      }
      uploadRuntimesRef.current.delete(taskId);
      updateTransferTask(taskId, { state: 'canceled', speedBytesPerSec: 0 });
      return;
    }
    const dl = downloadRuntimesRef.current.get(taskId);
    if (dl) {
      dl.canceled = true;
      dl.abortController?.abort();
      dl.chunks = [];
      downloadRuntimesRef.current.delete(taskId);
      updateTransferTask(taskId, { state: 'canceled', speedBytesPerSec: 0 });
    }
  }

  function handleClearFinishedTransfers() {
    setTransfers((prev) =>
      prev.filter((t) => t.state === 'active' || t.state === 'queued' || t.state === 'syncing_telegram' || t.state === 'paused')
    );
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
        setAutoSyncEnabled(true);
        notify(`Mounted Mac folder “${handle.name}” with live sync`);
      }
    } catch (err: unknown) {
      if (err instanceof Error && err.name !== 'AbortError') {
        notify(err.message, 'error');
      }
    }
  }

  // Two-way sync between Telegram Drive and a linked local Mac folder
  async function handleTwoWayMacSync(silent = false) {
    if (syncingRef.current) return;
    if (!localDirHandle) {
      if (!silent) await handleLinkLocalFolder();
      return;
    }

    syncingRef.current = true;
    setSyncing(true);
    try {
      if (mode === 'local') {
        const scan = await scanLocalMacFolder(localDirHandle);
        setLocalFileHandles(scan.fileHandles);
        setItems(scan.items);
        if (!silent) notify(`Refreshed local Mac folder “${localDirHandle.name}”`);
        return;
      }

      // 1. Pull latest Telegram Drive tree
      const tgSync = await syncDriveFromTelegram();
      let latestItems = tgSync.items;

      // 2. Scan local Mac folder
      const localScan = await scanLocalMacFolder(localDirHandle);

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

      // Create local folders missing in Telegram Drive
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
          const res = await createDriveFolder(localFolder.name, parentId);
          latestItems = res.items;
          rebuildPathMap(latestItems);
        }
      }

      // Queue resumable uploads for new/newer Mac files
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

        if (!existingTg || localTime > tgTime + 3000) {
          const handle = localScan.fileHandles.get(localFile.id);
          if (handle) {
            const fileObj = await handle.getFile();
            const init = await initResumableUploadApi({
              fileName: fileObj.name,
              fileSize: fileObj.size,
              mimeType: fileObj.type || 'application/octet-stream',
              parentId,
              lastModified: fileObj.lastModified || 0,
            });
            let offset = init.uploadedBytes;
            while (offset < fileObj.size) {
              const nextEnd = Math.min(fileObj.size, offset + init.chunkSize);
              const ack = await uploadChunkApi(init.uploadId, offset, fileObj.slice(offset, nextEnd));
              offset = ack.uploadedBytes;
            }
            await completeResumableUploadApi(init.uploadId);
            while (true) {
              const status = await getResumableUploadStatusApi(init.uploadId);
              if (status.state === 'completed') {
                if (status.items) latestItems = status.items;
                break;
              }
              if (status.state === 'error') {
                throw new Error(status.error || 'Sync upload failed.');
              }
              await new Promise((r) => setTimeout(r, 600));
            }
            pushedCount += 1;
          }
        }
      }

      // Pull Telegram Drive folders & files missing locally into Mac folder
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
            const blob = await fetchDriveFileBlob(tgItem.id, false);
            await writeBlobToLocalFolder(localDirHandle, segs, tgItem.name, blob);
            pulledCount += 1;
          }
        }
      }

      setItems(latestItems);
      if (!silent || pushedCount > 0 || pulledCount > 0) {
        notify(`Synced “${localDirHandle.name}” (${pushedCount} uploaded, ${pulledCount} downloaded)`);
      }
    } catch (err: unknown) {
      if (!silent) {
        notify(err instanceof Error ? err.message : 'Folder sync failed.', 'error');
      }
    } finally {
      syncingRef.current = false;
      setSyncing(false);
    }
  }

  // Continuous background auto-sync when a local Mac folder is mounted alongside Telegram Drive
  useEffect(() => {
    if (mode !== 'telegram' || !localDirHandle || !autoSyncEnabled) return;
    const timer = window.setInterval(() => {
      void handleTwoWayMacSync(true);
    }, 10000);
    return () => window.clearInterval(timer);
  }, [mode, localDirHandle, autoSyncEnabled]);

  async function handleRefreshSync() {
    if (mode === 'local' || localDirHandle) {
      await handleTwoWayMacSync(false);
      return;
    }
    setSyncing(true);
    try {
      const res = await syncDriveFromTelegram();
      setItems(res.items);
      notify('Synced with Telegram Drive');
    } catch (err: unknown) {
      notify(err instanceof Error ? err.message : 'Sync failed.', 'error');
    } finally {
      setSyncing(false);
    }
  }

  function getDirectStreamUrl(item: DriveItem): string | null {
    if (mode !== 'telegram' || item.type !== 'file') return null;
    return getTelegramStreamUrl(item);
  }

  async function loadFileBlob(item: DriveItem): Promise<Blob> {
    if (mode === 'local') {
      const handle = localFileHandles.get(item.id);
      if (!handle) throw new Error('Local file handle is unavailable.');
      return handle.getFile();
    }
    return fetchDriveFileBlob(item.id, false);
  }

  async function handleDownloadFile(item: DriveItem) {
    if (mode === 'local') {
      try {
        const blob = await loadFileBlob(item);
        triggerBrowserSave(blob, item.name);
      } catch (err: unknown) {
        notify(err instanceof Error ? err.message : 'Download failed.', 'error');
      }
      return;
    }

    // Start resumable byte-range download via TransferManager
    const taskId = `dl-${crypto.randomUUID()}`;
    const runtime: DownloadRuntime = {
      item,
      totalBytes: item.size,
      downloadedBytes: 0,
      chunks: [],
      paused: false,
      canceled: false,
      abortController: null,
    };
    downloadRuntimesRef.current.set(taskId, runtime);
    setTransfers((prev) => [
      {
        id: taskId,
        direction: 'download',
        fileName: item.name,
        totalBytes: item.size,
        transferredBytes: 0,
        state: 'active',
        speedBytesPerSec: 0,
        itemId: item.id,
      },
      ...prev,
    ]);
    void runResumableDownload(taskId);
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
      const res = await createDriveFolder(name, currentFolderId);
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
      const res = await createDriveTextFile(name, content, currentFolderId);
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

    if (mode === 'local' && localDirHandle) {
      setSyncing(true);
      try {
        const segs = getFolderPathSegments(items, currentFolderId);
        for (const file of files) {
          await writeBlobToLocalFolder(localDirHandle, segs, file.name, file);
        }
        const scan = await scanLocalMacFolder(localDirHandle);
        setLocalFileHandles(scan.fileHandles);
        setItems(scan.items);
        notify(`Copied ${files.length} ${files.length === 1 ? 'file' : 'files'} to “${localDirHandle.name}”`);
      } catch (err: unknown) {
        notify(err instanceof Error ? err.message : 'Copy failed.', 'error');
      } finally {
        setSyncing(false);
      }
      return;
    }

    // Queue unlimited resumable chunked uploads in TransferManager
    const destinationFolderId = currentFolderId;
    for (const file of files) {
      const taskId = `up-${crypto.randomUUID()}`;
      const runtime: UploadRuntime = {
        file,
        parentId: destinationFolderId,
        chunkSize: 2 * 1024 * 1024,
        uploadedBytes: 0,
        paused: false,
        canceled: false,
        abortController: null,
      };
      uploadRuntimesRef.current.set(taskId, runtime);
      setTransfers((prev) => [
        {
          id: taskId,
          direction: 'upload',
          fileName: file.name,
          totalBytes: file.size,
          transferredBytes: 0,
          telegramProgress: 0,
          state: 'active',
          speedBytesPerSec: 0,
        },
        ...prev,
      ]);
      void runResumableUpload(taskId);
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

    const res = await updateDriveItem(item.id, { content: newContent });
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
      const res = await updateDriveItem(item.id, { name: newName });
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
      const res = await updateDriveItem(item.id, { parentId: targetParentId });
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
    try {
      const res = await updateDriveItem(item.id, { starred: !item.starred });
      setItems(res.items);
    } catch (err: unknown) {
      notify(err instanceof Error ? err.message : 'Could not update star.', 'error');
    }
  }

  async function handleTrashItem(item: DriveItem) {
    if (mode === 'local' && localDirHandle) {
      try {
        const segs = getFolderPathSegments(items, item.parentId);
        await removeEntryFromLocalFolder(localDirHandle, segs, item.name);
        const scan = await scanLocalMacFolder(localDirHandle);
        setLocalFileHandles(scan.fileHandles);
        setItems(scan.items);
        if (selectedItemId === item.id) setSelectedItemId(null);
        if (previewingItem?.id === item.id) setPreviewingItem(null);
        if (editingItem?.id === item.id) setEditingItem(null);
        notify(`Removed “${item.name}” from Mac folder`);
      } catch (err: unknown) {
        notify(err instanceof Error ? err.message : 'Could not remove item.', 'error');
      }
      return;
    }

    // Optimistic Trash update so UI responds instantaneously, with clean rollback on protected/error items
    const snapshot = items;
    const toTrashIds = new Set<string>([item.id]);
    if (item.type === 'folder') {
      let added = true;
      while (added) {
        added = false;
        for (const candidate of snapshot) {
          if (candidate.parentId && toTrashIds.has(candidate.parentId) && !toTrashIds.has(candidate.id)) {
            toTrashIds.add(candidate.id);
            added = true;
          }
        }
      }
    }

    setItems((prev) =>
      prev.map((entry) => (toTrashIds.has(entry.id) ? { ...entry, trashed: true } : entry))
    );
    if (selectedItemId && toTrashIds.has(selectedItemId)) setSelectedItemId(null);
    if (previewingItem && toTrashIds.has(previewingItem.id)) setPreviewingItem(null);
    if (editingItem && toTrashIds.has(editingItem.id)) setEditingItem(null);

    try {
      const res = await deleteDriveItem(item.id, false);
      setItems(res.items);
      notify(`Moved “${item.name}” to Trash`);
    } catch (err: unknown) {
      setItems(snapshot);
      notify(err instanceof Error ? err.message : 'Could not move to Trash.', 'error');
    }
  }

  async function handleRestoreItem(item: DriveItem) {
    try {
      const res = await updateDriveItem(item.id, { trashed: false });
      setItems(res.items);
      notify(`Restored “${item.name}”`);
    } catch (err: unknown) {
      notify(err instanceof Error ? err.message : 'Restore failed.', 'error');
    }
  }

  async function handlePermanentDelete(item: DriveItem) {
    try {
      const res = await deleteDriveItem(item.id, true);
      setItems(res.items);
      if (selectedItemId === item.id) setSelectedItemId(null);
      notify(`Permanently deleted “${item.name}”`);
    } catch (err: unknown) {
      notify(err instanceof Error ? err.message : 'Permanent delete failed.', 'error');
    }
  }

  async function handleEmptyTrash() {
    if (mode !== 'telegram') return;
    try {
      const res = await emptyDriveTrash();
      setItems(res.items);
      setSelectedItemId(null);
      notify('Emptied Trash');
    } catch (err: unknown) {
      notify(err instanceof Error ? err.message : 'Could not empty Trash.', 'error');
    }
  }

  async function handleSignOut() {
    if (mode === 'telegram') {
      await logoutTelegram();
    }
    setMode('none');
    setAccount(null);
    setMountInfo(null);
    setLocalDirHandle(null);
    setLocalFileHandles(new Map());
    setItems([]);
    setTransfers([]);
    uploadRuntimesRef.current.clear();
    downloadRuntimesRef.current.clear();
    setSelectedItemId(null);
    setCurrentFolderId(null);
    setPreviewingItem(null);
    setEditingItem(null);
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

  const previewableVisibleItems = useMemo(
    () => visibleItems.filter((entry) => !entry.trashed && isPreviewableMedia(entry)),
    [visibleItems]
  );

  // macOS Finder keyboard shortcuts: Spacebar QuickLook & Cmd+Backspace / Delete Move to Trash
  useEffect(() => {
    if (mode === 'none') return;
    function handleFinderShortcuts(e: KeyboardEvent) {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }
      if (editingItem || renamingItem || movingItem || newFolderOpen || newDocOpen || mountModalOpen || previewingItem) {
        return;
      }
      if (e.key === ' ' && !e.metaKey && !e.ctrlKey && !e.altKey) {
        if (selectedItem && !selectedItem.trashed && isPreviewableMedia(selectedItem)) {
          e.preventDefault();
          setPreviewingItem(selectedItem);
        }
        return;
      }
      if (
        selectedItem &&
        !selectedItem.trashed &&
        ((e.key === 'Backspace' && (e.metaKey || e.ctrlKey)) || e.key === 'Delete')
      ) {
        e.preventDefault();
        void handleTrashItem(selectedItem);
      }
    }
    window.addEventListener('keydown', handleFinderShortcuts);
    return () => window.removeEventListener('keydown', handleFinderShortcuts);
  }, [
    mode,
    selectedItem,
    editingItem,
    renamingItem,
    movingItem,
    newFolderOpen,
    newDocOpen,
    mountModalOpen,
    previewingItem,
  ]);

  const appVersionLabel = updateStatus
    ? `v${updateStatus.currentVersion}`
    : undefined;

  const updateBannerNode = (
    <UpdateBanner
      status={updateStatus}
      updateAvailable={updateAvailable}
      installing={installingUpdate}
      installPhase={installPhase}
      error={updateError}
      dismissed={updateDismissed}
      onApplyUpdate={handleApplyUpdate}
      onDismiss={() => setUpdateDismissed(true)}
      onSaveServerUrl={updateStatus?.desktopMode ? handleSaveUpdateServerUrl : undefined}
    />
  );

  if (bootingSession) {
    return (
      <div className="h-screen w-screen flex flex-col items-center justify-center gap-4 bg-[#F5F6F8] dark:bg-[#141518] text-[#6B7280] dark:text-[#9CA3AF] text-sm px-6 text-center">
        <div className="flex items-center gap-2.5">
          <RefreshCw className="w-4 h-4 animate-spin text-[#007AFF]" />
          <span>Starting TeleMount...</span>
        </div>
        {bootTakingLong && (
          <div className="flex flex-col items-center gap-2.5">
            <p className="text-xs text-[#6B7280] dark:text-[#9CA3AF] max-w-xs">
              Connecting to Telegram is taking longer than expected.
            </p>
            <button
              type="button"
              onClick={() => setBootingSession(false)}
              className="px-3.5 py-1.5 text-xs font-medium rounded-lg border border-[#D1D5DB] dark:border-[#343740] bg-white dark:bg-[#1C1D21] text-[#111827] dark:text-[#F3F4F6] hover:bg-[#F3F4F6] dark:hover:bg-[#23252B] transition-colors"
            >
              Continue to Sign In
            </button>
          </div>
        )}
      </div>
    );
  }

  if (mode === 'none') {
    return (
      <LoginView
        authConfig={authConfig}
        darkMode={darkMode}
        onToggleTheme={() => setDarkMode((d) => !d)}
        topBanner={updateBannerNode}
        updateAvailable={updateAvailable}
        checkingUpdate={checkingUpdate}
        onCheckUpdate={() => void runUpdateCheck(true)}
        onAuthenticated={(payload) => {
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
    <div className="h-screen w-screen flex flex-col overflow-hidden bg-[#F5F6F8] dark:bg-[#141518] text-[#111827] dark:text-[#F3F4F6]">
      {updateBannerNode}
      <div className="flex-1 flex min-h-0 overflow-hidden">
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
        appVersionLabel={appVersionLabel}
        updateAvailable={updateAvailable}
        checkingUpdate={checkingUpdate}
        onCheckUpdate={() => void runUpdateCheck(true)}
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
        onSyncLocalMacFolder={() => handleTwoWayMacSync(false)}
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
              } else if (isPreviewableMedia(item)) {
                setPreviewingItem(item);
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
            onEmptyTrash={mode === 'telegram' ? handleEmptyTrash : undefined}
            onDropFiles={handleUploadFiles}
            onNewFolder={() => setNewFolderOpen(true)}
            onNewDocument={() => setNewDocOpen(true)}
            onUploadClick={() => fileInputRef.current?.click()}
            getDirectStreamUrl={getDirectStreamUrl}
          />

          {showInspector && (
            <InspectorPanel
              item={selectedItem}
              allItems={items}
              getDirectStreamUrl={getDirectStreamUrl}
              loadFileBlob={loadFileBlob}
              onOpenEditor={(item) => setEditingItem(item)}
              onOpenPreview={(item) => setPreviewingItem(item)}
              onDownload={handleDownloadFile}
              onRename={(item) => setRenamingItem(item)}
              onMove={(item) => setMovingItem(item)}
              onToggleStar={handleToggleStar}
              onTrash={handleTrashItem}
              onRestore={handleRestoreItem}
              onPermanentDelete={handlePermanentDelete}
              onClose={() => setShowInspector(false)}
            />
          )}
        </div>
      </div>
      </div>

      {/* Direct-Streaming In-App Media QuickLook / Player Modal */}
      {previewingItem && (
        <MediaPreviewModal
          item={previewingItem}
          playlist={previewableVisibleItems.some((i) => i.id === previewingItem.id) ? previewableVisibleItems : [previewingItem]}
          getDirectStreamUrl={getDirectStreamUrl}
          loadFileBlob={loadFileBlob}
          onSelectItem={(next) => {
            setPreviewingItem(next);
            setSelectedItemId(next.id);
          }}
          onDownload={handleDownloadFile}
          onClose={() => setPreviewingItem(null)}
        />
      )}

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
          desktopMode={Boolean(authConfig?.desktopMode)}
          desktopMountPoint={desktopMountPoint}
          desktopMounted={desktopMounted}
          localFolderName={localDirHandle?.name ?? null}
          autoSyncEnabled={autoSyncEnabled}
          syncingLocal={syncing}
          onToggleAutoSync={() => setAutoSyncEnabled((v) => !v)}
          onDesktopMountFinder={async () => {
            try {
              const res = await triggerDesktopFinderMount();
              setDesktopMounted(res.mounted);
              if (res.mountPoint) setDesktopMountPoint(res.mountPoint);
              if (res.mounted) {
                notify(`Opened ${res.mountPoint} in Finder`);
              } else {
                const msg = res.error || 'Could not mount ~/TeleMount in Finder.';
                notify(msg, 'error');
                throw new Error(msg);
              }
            } catch (err: unknown) {
              const msg = err instanceof Error ? err.message : 'Could not mount ~/TeleMount in Finder.';
              notify(msg, 'error');
              throw err instanceof Error ? err : new Error(msg);
            }
          }}
          onDesktopUnmountFinder={async () => {
            try {
              const res = await triggerDesktopFinderUnmount();
              setDesktopMounted(false);
              if (res.mountPoint) setDesktopMountPoint(res.mountPoint);
              notify(`Unmounted ${res.mountPoint || desktopMountPoint} from Finder`);
            } catch (err: unknown) {
              const msg = err instanceof Error ? err.message : 'Could not unmount drive.';
              notify(msg, 'error');
              throw err instanceof Error ? err : new Error(msg);
            }
          }}
          onDownloadMacDmgBuilder={async () => {
            await downloadMacDmgBuilderScript();
            notify('Downloaded Build-TeleMount-DMG.command');
          }}
          onDownloadMacAppZip={async () => {
            await downloadMacAppZip();
            notify('Downloaded TeleMount-macOS.zip');
          }}
          onDownloadLocalMacDrive={async () => {
            await downloadLocalMacDriveScript();
            notify('Downloaded TeleMount-Mac-Drive.command');
          }}
          onDownloadMountScript={async () => {
            await downloadMacMountScript();
            notify('Downloaded Mount-TeleMount.command');
          }}
          onLinkLocalFolder={handleLinkLocalFolder}
          onSyncLocalFolder={() => handleTwoWayMacSync(false)}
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

      {/* Resumable Upload & Download Transfer Manager */}
      <TransferManager
        tasks={transfers}
        onPause={handlePauseTransfer}
        onResume={handleResumeTransfer}
        onCancel={handleCancelTransfer}
        onClearFinished={handleClearFinishedTransfers}
      />

      {/* Subtle transient feedback toast (positioned left of transfer tray when active) */}
      {toast && (
        <div
          role="status"
          className={`fixed bottom-4 left-4 z-50 flex items-center gap-2.5 px-4 py-2.5 rounded-lg border shadow-lg text-xs font-medium ${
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
