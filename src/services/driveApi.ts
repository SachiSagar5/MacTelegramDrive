import type {
  AuthConfigResponse,
  DriveItem,
  TelegramAccountInfo,
  WebDavMountInfo,
} from '../types/drive';

async function parseJsonResponse<T>(res: Response): Promise<T> {
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const message = typeof data?.error === 'string' ? data.error : `Request failed (${res.status})`;
    throw new Error(message);
  }
  return data as T;
}

function authHeaders(token: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    ...extra,
  };
}

export async function fetchAuthConfig(): Promise<AuthConfigResponse> {
  const res = await fetch('/api/auth/config');
  return parseJsonResponse<AuthConfigResponse>(res);
}

export async function sendTelegramCode(phone: string): Promise<{
  authFlowId: string;
  phoneNumber: string;
  timeout: number;
}> {
  const res = await fetch('/api/auth/send-code', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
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
      token: string;
      account: TelegramAccountInfo;
      items: DriveItem[];
      lastSyncedAt: string;
      mountInfo: WebDavMountInfo | null;
    }
> {
  const res = await fetch('/api/auth/verify-code', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ authFlowId, code, password }),
  });
  return parseJsonResponse(res);
}

export async function logoutTelegram(token: string): Promise<void> {
  await fetch('/api/auth/logout', {
    method: 'POST',
    headers: authHeaders(token),
  }).catch(() => undefined);
}

export async function fetchDriveTree(token: string): Promise<{
  account: TelegramAccountInfo;
  items: DriveItem[];
  lastSyncedAt: string;
  mountInfo: WebDavMountInfo;
}> {
  const res = await fetch('/api/drive/tree', {
    headers: authHeaders(token),
  });
  return parseJsonResponse(res);
}

export async function syncDriveFromTelegram(token: string): Promise<{
  items: DriveItem[];
  lastSyncedAt: string;
}> {
  const res = await fetch('/api/drive/sync', {
    method: 'POST',
    headers: authHeaders(token),
  });
  return parseJsonResponse(res);
}

export async function createDriveFolder(
  token: string,
  name: string,
  parentId: string | null
): Promise<{ item: DriveItem; items: DriveItem[]; lastSyncedAt: string }> {
  const res = await fetch('/api/drive/folder', {
    method: 'POST',
    headers: authHeaders(token, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({ name, parentId }),
  });
  return parseJsonResponse(res);
}

export async function createDriveTextFile(
  token: string,
  name: string,
  content: string,
  parentId: string | null
): Promise<{ item: DriveItem; items: DriveItem[]; lastSyncedAt: string }> {
  const res = await fetch('/api/drive/file/create', {
    method: 'POST',
    headers: authHeaders(token, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({ name, content, parentId }),
  });
  return parseJsonResponse(res);
}

export async function uploadFileToTelegramDrive(
  token: string,
  file: File,
  parentId: string | null
): Promise<{ item: DriveItem; items: DriveItem[]; lastSyncedAt: string }> {
  const form = new FormData();
  form.append('file', file, file.name);
  if (parentId) {
    form.append('parentId', parentId);
  }
  const res = await fetch('/api/drive/upload', {
    method: 'POST',
    headers: authHeaders(token),
    body: form,
  });
  return parseJsonResponse(res);
}

export async function updateDriveItem(
  token: string,
  itemId: string,
  payload: {
    name?: string;
    parentId?: string | null;
    starred?: boolean;
    trashed?: boolean;
    content?: string;
  }
): Promise<{ item: DriveItem; items: DriveItem[]; lastSyncedAt: string }> {
  const res = await fetch(`/api/drive/item/${encodeURIComponent(itemId)}`, {
    method: 'PUT',
    headers: authHeaders(token, { 'Content-Type': 'application/json' }),
    body: JSON.stringify(payload),
  });
  return parseJsonResponse(res);
}

export async function deleteDriveItem(
  token: string,
  itemId: string,
  permanent = false
): Promise<{ items: DriveItem[]; lastSyncedAt: string }> {
  const res = await fetch(
    `/api/drive/item/${encodeURIComponent(itemId)}${permanent ? '?permanent=true' : ''}`,
    {
      method: 'DELETE',
      headers: authHeaders(token),
    }
  );
  return parseJsonResponse(res);
}

export async function fetchDriveFileBlob(
  token: string,
  itemId: string,
  download = false
): Promise<Blob> {
  const res = await fetch(
    `/api/drive/file/${encodeURIComponent(itemId)}/content${download ? '?download=1' : ''}`,
    {
      headers: authHeaders(token),
    }
  );
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(typeof err?.error === 'string' ? err.error : 'Unable to fetch file content.');
  }
  return res.blob();
}

export async function downloadMacMountScript(token: string): Promise<void> {
  const res = await fetch('/api/mac/mount-script', {
    headers: authHeaders(token),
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
