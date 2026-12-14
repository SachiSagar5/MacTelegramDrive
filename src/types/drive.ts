export type DriveItemType = 'folder' | 'file';

export interface DriveFilePart {
  messageId: number;
  size: number;
  offset: number;
}

export interface DriveItem {
  id: string;
  name: string;
  type: DriveItemType;
  parentId: string | null;
  size: number;
  mimeType: string;
  createdAt: string;
  updatedAt: string;
  starred: boolean;
  trashed: boolean;
  telegramMessageId?: number;
  telegramChatId?: string;
  parts?: DriveFilePart[];
  sourceKind?: 'drive' | 'saved_messages' | 'private_channel';
  revision?: number;
  origin?: 'telegram' | 'local';
}

export interface DriveIndex {
  version: number;
  updatedAt: string;
  items: DriveItem[];
}

export interface TelegramAccountInfo {
  id: string;
  firstName: string;
  lastName: string;
  username: string;
  phone: string;
  storageTitle: string;
}

export interface WebDavMountInfo {
  url: string;
  username: string;
  password: string;
  mountPoint: string;
  terminalCommand: string;
  isPrivatePreviewHost: boolean;
}

export interface AuthConfigResponse {
  telegramConfigured: boolean;
  appUrl: string;
  desktopMode?: boolean;
  desktopMountPoint?: string;
}

export interface ResumableUploadInitResponse {
  uploadId: string;
  uploadedBytes: number;
  totalBytes: number;
  chunkSize: number;
  resumed: boolean;
  state: 'uploading' | 'syncing_telegram' | 'completed' | 'error';
}

export interface ResumableUploadStatusResponse {
  uploadId: string;
  fileName: string;
  uploadedBytes: number;
  totalBytes: number;
  state: 'uploading' | 'syncing_telegram' | 'completed' | 'error';
  telegramProgress: number;
  error?: string;
  item?: DriveItem;
  items?: DriveItem[];
  lastSyncedAt?: string;
}

export type TransferDirection = 'upload' | 'download';
export type TransferState =
  | 'queued'
  | 'active'
  | 'syncing_telegram'
  | 'paused'
  | 'completed'
  | 'error'
  | 'canceled';

export interface TransferTask {
  id: string;
  direction: TransferDirection;
  fileName: string;
  totalBytes: number;
  transferredBytes: number;
  telegramProgress?: number;
  state: TransferState;
  speedBytesPerSec: number;
  error?: string;
  resumed?: boolean;
  uploadId?: string;
  itemId?: string;
}

export type ViewMode = 'list' | 'grid' | 'columns';
export type SidebarSection = 'drive' | 'recent' | 'starred' | 'trash';

export interface AppUpdateStatus {
  desktopMode: boolean;
  currentVersion: string;
  currentBuildId: string;
  currentBuiltAt: string;
  latestVersion: string;
  latestBuildId: string;
  latestBuiltAt: string;
  updateAvailable: boolean;
  updateServerUrl: string | null;
  error?: string;
}
