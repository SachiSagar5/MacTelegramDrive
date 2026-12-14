export type DriveItemType = 'folder' | 'file';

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
}

export interface AuthConfigResponse {
  telegramConfigured: boolean;
  appUrl: string;
}

export type ViewMode = 'list' | 'grid' | 'columns';
export type SidebarSection = 'drive' | 'recent' | 'starred' | 'trash';
