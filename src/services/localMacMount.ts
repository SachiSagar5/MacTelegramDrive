import type { DriveItem } from '../types/drive';

// Minimal TypeScript declarations for the File System Access API
export interface FSHandle {
  kind: 'file' | 'directory';
  name: string;
}

export interface FSFileHandle extends FSHandle {
  kind: 'file';
  getFile(): Promise<File>;
  createWritable(): Promise<{
    write(data: Blob | BufferSource | string): Promise<void>;
    close(): Promise<void>;
  }>;
}

export interface FSDirectoryHandle extends FSHandle {
  kind: 'directory';
  values(): AsyncIterableIterator<FSHandle>;
  getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<FSDirectoryHandle>;
  getFileHandle(name: string, options?: { create?: boolean }): Promise<FSFileHandle>;
  removeEntry(name: string, options?: { recursive?: boolean }): Promise<void>;
}

declare global {
  interface Window {
    showDirectoryPicker?: (options?: {
      id?: string;
      mode?: 'read' | 'readwrite';
    }) => Promise<FSDirectoryHandle>;
  }
}

export function isLocalFolderMountSupported(): boolean {
  return typeof window !== 'undefined' && typeof window.showDirectoryPicker === 'function';
}

export async function pickLocalMacFolder(): Promise<FSDirectoryHandle> {
  if (!window.showDirectoryPicker) {
    throw new Error(
      'Direct folder mounting requires Chromium/Chrome/Edge/Arc on macOS. You can still mount via Finder WebDAV (Cmd+K) or drag-and-drop files.'
    );
  }
  return window.showDirectoryPicker({ id: 'telemount-mac-drive', mode: 'readwrite' });
}

export interface LocalFolderScanResult {
  items: DriveItem[];
  fileHandles: Map<string, FSFileHandle>;
  dirHandles: Map<string, FSDirectoryHandle>;
}

function guessLocalMime(name: string, fallback: string): string {
  if (fallback) return fallback;
  const ext = name.split('.').pop()?.toLowerCase() ?? '';
  const map: Record<string, string> = {
    md: 'text/markdown',
    txt: 'text/plain',
    json: 'application/json',
    ts: 'text/typescript',
    tsx: 'text/typescript',
    js: 'text/javascript',
    css: 'text/css',
    html: 'text/html',
    csv: 'text/csv',
    py: 'text/x-python',
    swift: 'text/x-swift',
    sh: 'text/x-shellscript',
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    webp: 'image/webp',
    pdf: 'application/pdf',
  };
  return map[ext] || 'application/octet-stream';
}

export async function scanLocalMacFolder(rootHandle: FSDirectoryHandle): Promise<LocalFolderScanResult> {
  const items: DriveItem[] = [];
  const fileHandles = new Map<string, FSFileHandle>();
  const dirHandles = new Map<string, FSDirectoryHandle>();

  async function walk(dir: FSDirectoryHandle, parentId: string | null, prefix: string): Promise<void> {
    for await (const entry of dir.values()) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      const relPath = prefix ? `${prefix}/${entry.name}` : entry.name;
      const id = `local:${relPath}`;

      if (entry.kind === 'directory') {
        const subDir = entry as FSDirectoryHandle;
        const now = new Date().toISOString();
        items.push({
          id,
          name: entry.name,
          type: 'folder',
          parentId,
          size: 0,
          mimeType: 'inode/directory',
          createdAt: now,
          updatedAt: now,
          starred: false,
          trashed: false,
          origin: 'local',
        });
        dirHandles.set(id, subDir);
        await walk(subDir, id, relPath);
      } else {
        const fileHandle = entry as FSFileHandle;
        const file = await fileHandle.getFile();
        const modIso = new Date(file.lastModified || Date.now()).toISOString();
        items.push({
          id,
          name: entry.name,
          type: 'file',
          parentId,
          size: file.size,
          mimeType: guessLocalMime(entry.name, file.type),
          createdAt: modIso,
          updatedAt: modIso,
          starred: false,
          trashed: false,
          origin: 'local',
        });
        fileHandles.set(id, fileHandle);
      }
    }
  }

  await walk(rootHandle, null, '');
  return { items, fileHandles, dirHandles };
}

export async function ensureLocalPathDirectory(
  rootHandle: FSDirectoryHandle,
  segments: string[]
): Promise<FSDirectoryHandle> {
  let current = rootHandle;
  for (const segment of segments) {
    if (!segment) continue;
    current = await current.getDirectoryHandle(segment, { create: true });
  }
  return current;
}

export async function writeBlobToLocalFolder(
  rootHandle: FSDirectoryHandle,
  folderSegments: string[],
  filename: string,
  data: Blob | string
): Promise<void> {
  const dir = await ensureLocalPathDirectory(rootHandle, folderSegments);
  const fileHandle = await dir.getFileHandle(filename, { create: true });
  const writable = await fileHandle.createWritable();
  await writable.write(data);
  await writable.close();
}

export async function removeEntryFromLocalFolder(
  rootHandle: FSDirectoryHandle,
  folderSegments: string[],
  entryName: string
): Promise<void> {
  const dir = await ensureLocalPathDirectory(rootHandle, folderSegments);
  await dir.removeEntry(entryName, { recursive: true });
}
