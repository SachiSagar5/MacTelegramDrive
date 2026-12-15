import type {
  AppUpdateStatus,
  AuthConfigResponse,
  DriveItem,
  ResumableUploadInitResponse,
  ResumableUploadStatusResponse,
  TelegramAccountInfo,
  WebDavMountInfo,
} from '../types/drive';

export class DriveApiError extends Error {
  code?: string;
  suggestQr?: boolean;

  constructor(message: string, opts: { code?: string; suggestQr?: boolean } = {}) {
    super(message);
    this.name = 'DriveApiError';
    this.code = opts.code;
    this.suggestQr = opts.suggestQr;
  }
}

async function parseJsonResponse<T>(res: Response): Promise<T> {
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const message = typeof data?.error === 'string' ? data.error : `Request failed (${res.status})`;
    throw new DriveApiError(message, {
      code: typeof data?.code === 'string' ? data.code : undefined,
      suggestQr: Boolean(data?.suggestQr),
    });
  }
  return data as T;
}

function apiHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return {
    'X-Requested-With': 'XMLHttpRequest',
    ...extra,
  };
}

async function safeFetch(
  input: RequestInfo | URL,
  init?: RequestInit & { timeoutMs?: number }
): Promise<Response> {
  const { timeoutMs, ...fetchInit } = init || {};
  const method = (fetchInit.method || 'GET').toUpperCase();
  const canRetry = method === 'GET' || method === 'HEAD';
  let lastError: unknown;

  for (let attempt = 0; attempt < (canRetry ? 2 : 1); attempt++) {
    let controller: AbortController | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      let signal = fetchInit.signal;
      if (timeoutMs && timeoutMs > 0 && !signal) {
        controller = new AbortController();
        signal = controller.signal;
        timer = setTimeout(() => controller?.abort(), timeoutMs);
      }
      return await fetch(input, { ...fetchInit, signal });
    } catch (err) {
      if (fetchInit.signal?.aborted) {
        throw err;
      }
      if (controller?.signal.aborted) {
        throw new DriveApiError('Request timed out while contacting the TeleMount server.', {
          code: 'REQUEST_TIMEOUT',
        });
      }
      lastError = err;
      if (attempt === 0 && canRetry) {
        await new Promise((r) => setTimeout(r, 450));
        continue;
      }
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  const msg = lastError instanceof Error ? lastError.message : '';
  if (/failed to fetch|networkerror|load failed/i.test(msg)) {
    throw new DriveApiError(
      'Unable to reach the TeleMount server. Make sure TeleMount is running and try again.',
      { code: 'NETWORK_UNREACHABLE' }
    );
  }
  throw lastError instanceof Error ? lastError : new DriveApiError('Network request failed.');
}

export async function fetchAuthConfig(): Promise<AuthConfigResponse> {
  const res = await safeFetch('/api/auth/config', {
    credentials: 'include',
    cache: 'no-store',
    timeoutMs: 8000,
  });
  return parseJsonResponse<AuthConfigResponse>(res);
}

export async function restoreActiveSession(): Promise<
  | { authenticated: false }
  | {
      authenticated: true;
      account: TelegramAccountInfo;
      items: DriveItem[];
      lastSyncedAt: string;
      mountInfo: WebDavMountInfo;
    }
> {
  const res = await safeFetch('/api/auth/session', {
    credentials: 'include',
    cache: 'no-store',
    headers: apiHeaders(),
    timeoutMs: 12000,
  });
  return parseJsonResponse(res);
}

export async function sendTelegramCode(phone: string): Promise<{
  authFlowId: string;
  phoneNumber: string;
  timeout: number;
}> {
  const res = await safeFetch('/api/auth/send-code', {
    method: 'POST',
    credentials: 'include',
    headers: apiHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ phone }),
  });
  return parseJsonResponse(res);
}

export async function verifyTelegramCode(
  authFlowId: string,
  code: string,
  password?: string
): Promise<
  | { requiresPassword: true }
  | {
      requiresPassword: false;
      account: TelegramAccountInfo;
      items: DriveItem[];
      lastSyncedAt: string;
      mountInfo: WebDavMountInfo | null;
    }
> {
  const res = await safeFetch('/api/auth/verify-code', {
    method: 'POST',
    credentials: 'include',
    headers: apiHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ authFlowId, code, password }),
  });
  return parseJsonResponse(res);
}

export async function startTelegramQrLogin(): Promise<{
  qrFlowId: string;
  qrUrl: string;
  expires: number;
}> {
  const res = await safeFetch('/api/auth/qr/start', {
    method: 'POST',
    credentials: 'include',
    headers: apiHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({}),
  });
  return parseJsonResponse(res);
}

export async function pollTelegramQrLogin(qrFlowId: string): Promise<
  | { status: 'pending'; qrUrl: string; expires: number }
  | { status: 'needs_password' }
  | {
      status: 'authorized';
      account: TelegramAccountInfo;
      items: DriveItem[];
      lastSyncedAt: string;
      mountInfo: WebDavMountInfo | null;
    }
  | { status: 'expired'; error: string }
> {
  const res = await safeFetch(`/api/auth/qr/status/${encodeURIComponent(qrFlowId)}`, {
    credentials: 'include',
    headers: apiHeaders(),
  });
  return parseJsonResponse(res);
}

export async function verifyTelegramQrPassword(
  qrFlowId: string,
  password: string
): Promise<{
  account: TelegramAccountInfo;
  items: DriveItem[];
  lastSyncedAt: string;
  mountInfo: WebDavMountInfo | null;
}> {
  const res = await safeFetch('/api/auth/qr/password', {
    method: 'POST',
    credentials: 'include',
    headers: apiHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ qrFlowId, password }),
  });
  return parseJsonResponse(res);
}

export async function cancelTelegramQrLogin(qrFlowId: string): Promise<void> {
  await safeFetch('/api/auth/qr/cancel', {
    method: 'POST',
    credentials: 'include',
    headers: apiHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ qrFlowId }),
  }).catch(() => undefined);
}

export async function logoutTelegram(): Promise<void> {
  await safeFetch('/api/auth/logout', {
    method: 'POST',
    credentials: 'include',
    headers: apiHeaders(),
  }).catch(() => undefined);
}

export async function syncDriveFromTelegram(): Promise<{
  items: DriveItem[];
  lastSyncedAt: string;
}> {
  const res = await safeFetch('/api/drive/sync', {
    method: 'POST',
    credentials: 'include',
    headers: apiHeaders(),
  });
  return parseJsonResponse(res);
}

export async function createDriveFolder(
  name: string,
  parentId: string | null
): Promise<{ item: DriveItem; items: DriveItem[]; lastSyncedAt: string }> {
  const res = await safeFetch('/api/drive/folder', {
    method: 'POST',
    credentials: 'include',
    headers: apiHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ name, parentId }),
  });
  return parseJsonResponse(res);
}

export async function createDriveTextFile(
  name: string,
  content: string,
  parentId: string | null
): Promise<{ item: DriveItem; items: DriveItem[]; lastSyncedAt: string }> {
  const res = await safeFetch('/api/drive/file/create', {
    method: 'POST',
    credentials: 'include',
    headers: apiHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ name, content, parentId }),
  });
  return parseJsonResponse(res);
}

// --- Resumable Chunked Upload API (No size restriction) ---

export async function initResumableUploadApi(params: {
  fileName: string;
  fileSize: number;
  mimeType: string;
  parentId: string | null;
  lastModified: number;
}): Promise<ResumableUploadInitResponse> {
  const res = await safeFetch('/api/drive/uploads/init', {
    method: 'POST',
    credentials: 'include',
    headers: apiHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(params),
  });
  return parseJsonResponse(res);
}

export async function uploadChunkApi(
  uploadId: string,
  offset: number,
  chunk: Blob,
  signal?: AbortSignal
): Promise<{ uploadedBytes: number; totalBytes: number }> {
  const res = await safeFetch(`/api/drive/uploads/${encodeURIComponent(uploadId)}/chunk?offset=${offset}`, {
    method: 'PUT',
    credentials: 'include',
    headers: apiHeaders({ 'Content-Type': 'application/octet-stream' }),
    body: chunk,
    signal,
  });
  return parseJsonResponse(res);
}

export async function completeResumableUploadApi(
  uploadId: string
): Promise<ResumableUploadStatusResponse> {
  const res = await safeFetch(`/api/drive/uploads/${encodeURIComponent(uploadId)}/complete`, {
    method: 'POST',
    credentials: 'include',
    headers: apiHeaders(),
  });
  return parseJsonResponse(res);
}

export async function getResumableUploadStatusApi(
  uploadId: string,
  signal?: AbortSignal
): Promise<ResumableUploadStatusResponse> {
  const res = await safeFetch(`/api/drive/uploads/${encodeURIComponent(uploadId)}/status`, {
    credentials: 'include',
    headers: apiHeaders(),
    signal,
  });
  return parseJsonResponse(res);
}

export async function cancelResumableUploadApi(uploadId: string): Promise<void> {
  await safeFetch(`/api/drive/uploads/${encodeURIComponent(uploadId)}`, {
    method: 'DELETE',
    credentials: 'include',
    headers: apiHeaders(),
  }).catch(() => undefined);
}

export async function uploadFileToTelegramDrive(
  file: File,
  parentId: string | null
): Promise<{ item: DriveItem; items: DriveItem[]; lastSyncedAt: string }> {
  const form = new FormData();
  form.append('file', file, file.name);
  if (parentId) {
    form.append('parentId', parentId);
  }
  const res = await safeFetch('/api/drive/upload', {
    method: 'POST',
    credentials: 'include',
    headers: apiHeaders(),
    body: form,
  });
  return parseJsonResponse(res);
}

export async function updateDriveItem(
  itemId: string,
  payload: {
    name?: string;
    parentId?: string | null;
    starred?: boolean;
    trashed?: boolean;
    content?: string;
  }
): Promise<{ item: DriveItem; items: DriveItem[]; lastSyncedAt: string }> {
  const res = await safeFetch(`/api/drive/item/${encodeURIComponent(itemId)}`, {
    method: 'PUT',
    credentials: 'include',
    headers: apiHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(payload),
  });
  return parseJsonResponse(res);
}

export async function deleteDriveItem(
  itemId: string,
  permanent = false
): Promise<{ items: DriveItem[]; lastSyncedAt: string }> {
  const res = await safeFetch(
    `/api/drive/item/${encodeURIComponent(itemId)}${permanent ? '?permanent=true' : ''}`,
    {
      method: 'DELETE',
      credentials: 'include',
      headers: apiHeaders(),
    }
  );
  return parseJsonResponse(res);
}

export async function emptyDriveTrash(): Promise<{ items: DriveItem[]; lastSyncedAt: string }> {
  const res = await safeFetch('/api/drive/trash', {
    method: 'DELETE',
    credentials: 'include',
    headers: apiHeaders(),
  });
  return parseJsonResponse(res);
}

export async function fetchDriveFileBlob(itemId: string, download = false): Promise<Blob> {
  const res = await safeFetch(
    `/api/drive/file/${encodeURIComponent(itemId)}/content${download ? '?download=1' : ''}`,
    {
      credentials: 'include',
      headers: apiHeaders(),
    }
  );
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(typeof err?.error === 'string' ? err.error : 'Unable to fetch file content.');
  }
  return res.blob();
}

export async function fetchDriveFileRangeChunk(
  itemId: string,
  start: number,
  end: number,
  signal?: AbortSignal
): Promise<{ data: Uint8Array; start: number; end: number; totalSize: number }> {
  const res = await safeFetch(`/api/drive/file/${encodeURIComponent(itemId)}/content?download=1`, {
    credentials: 'include',
    headers: apiHeaders({ Range: `bytes=${start}-${end}` }),
    signal,
  });

  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(typeof err?.error === 'string' ? err.error : `Download failed (${res.status})`);
  }

  const arrayBuffer = await res.arrayBuffer();
  const data = new Uint8Array(arrayBuffer);

  const contentRange = res.headers.get('Content-Range');
  if (contentRange) {
    const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(contentRange.trim());
    if (match) {
      return {
        data,
        start: Number.parseInt(match[1], 10),
        end: Number.parseInt(match[2], 10),
        totalSize: Number.parseInt(match[3], 10),
      };
    }
  }

  return {
    data,
    start,
    end: start + Math.max(0, data.length - 1),
    totalSize: data.length,
  };
}

export async function downloadMacMountScript(): Promise<void> {
  const res = await safeFetch('/api/mac/mount-script', {
    credentials: 'include',
    headers: apiHeaders(),
  });
  if (!res.ok) {
    throw new Error('Could not generate macOS mount script.');
  }
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = 'Mount-TeleMount.command';
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export async function downloadLocalMacDriveScript(): Promise<void> {
  const res = await safeFetch('/api/mac/local-drive-script', {
    credentials: 'include',
    headers: apiHeaders(),
  });
  if (!res.ok) {
    throw new Error('Could not generate Native Mac Drive launcher.');
  }
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = 'TeleMount-Mac-Drive.command';
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export async function downloadMacDmgBuilderScript(): Promise<void> {
  const res = await safeFetch('/api/mac/dmg-builder-script', {
    credentials: 'include',
    headers: apiHeaders(),
  });
  if (!res.ok) {
    throw new Error('Could not generate macOS DMG builder.');
  }
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = 'Build-TeleMount-DMG.command';
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export async function downloadMacAppZip(): Promise<void> {
  const res = await safeFetch('/api/mac/app-zip', {
    credentials: 'include',
    headers: apiHeaders(),
  });
  if (!res.ok) {
    throw new Error('Could not download TeleMount.app package.');
  }
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = 'TeleMount-macOS.zip';
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export async function fetchDesktopMountStatus(): Promise<{
  desktopMode: boolean;
  mounted: boolean;
  mountPoint: string;
}> {
  const res = await safeFetch('/api/mac/desktop-status', {
    credentials: 'include',
    headers: apiHeaders(),
  });
  return parseJsonResponse(res);
}

export async function triggerDesktopFinderMount(): Promise<{
  mounted: boolean;
  mountPoint: string;
  error?: string;
}> {
  const res = await safeFetch('/api/mac/desktop-mount', {
    method: 'POST',
    credentials: 'include',
    headers: apiHeaders(),
  });
  return parseJsonResponse(res);
}

export async function triggerDesktopFinderUnmount(): Promise<{
  mounted: boolean;
  mountPoint: string;
}> {
  const res = await safeFetch('/api/mac/desktop-unmount', {
    method: 'POST',
    credentials: 'include',
    headers: apiHeaders(),
  });
  return parseJsonResponse(res);
}

export async function checkAppUpdateApi(serverUrl?: string): Promise<AppUpdateStatus> {
  const qs = serverUrl ? `?serverUrl=${encodeURIComponent(serverUrl)}` : '';
  const res = await safeFetch(`/api/mac/check-update${qs}`, {
    credentials: 'include',
    cache: 'no-store',
    headers: apiHeaders(),
  });
  return parseJsonResponse<AppUpdateStatus>(res);
}

export async function setDesktopUpdateSourceApi(
  serverUrl: string
): Promise<{ ok: boolean; updateServerUrl: string }> {
  const res = await safeFetch('/api/mac/update-source', {
    method: 'POST',
    credentials: 'include',
    headers: apiHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ serverUrl }),
  });
  return parseJsonResponse(res);
}

export async function applyDesktopUpdateApi(
  serverUrl?: string
): Promise<{ ok: boolean; updatedVersion: string; updatedBuildId: string; restarting: boolean }> {
  const res = await safeFetch('/api/mac/apply-update', {
    method: 'POST',
    credentials: 'include',
    headers: apiHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(serverUrl ? { serverUrl } : {}),
  });
  return parseJsonResponse(res);
}

export async function fetchHealthProbe(): Promise<{
  ok: boolean;
  desktopMode: boolean;
  version?: string;
  buildId?: string;
}> {
  const res = await fetch('/api/health', { cache: 'no-store' });
  if (!res.ok) throw new Error('Health check failed');
  return res.json();
}
