import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { Api, TelegramClient, sessions, client as tgClientLib, helpers } from 'telegram';
import type {
  DriveIndex,
  DriveItem,
  ResumableUploadInitResponse,
  ResumableUploadStatusResponse,
  TelegramAccountInfo,
  WebDavMountInfo,
} from '../src/types/drive.ts';

const { StringSession } = sessions;
const { CustomFile } = tgClientLib.uploads;

const DRIVE_CHANNEL_TITLE = 'TeleMount Drive';
const INDEX_CAPTION_TAG = '#telemount-index-v1';
const INDEX_FILENAME = 'telemount-index.json';
const PENDING_LOGIN_TTL_MS = 10 * 60 * 1000;
const UPLOAD_CHUNK_SIZE = 2 * 1024 * 1024; // 2 MB chunks (resumable, Cloud Run friendly)
const UPLOAD_SESSION_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours resume window
const UPLOAD_TMP_DIR = path.resolve(os.tmpdir(), 'telemount-uploads');

interface PendingLogin {
  client: TelegramClient;
  phoneNumber: string;
  phoneCodeHash: string;
  createdAt: number;
}

export interface ActiveSession {
  token: string;
  client: TelegramClient;
  account: TelegramAccountInfo;
  storageEntity: Api.TypeEntityLike;
  storageChannelId: string | null;
  chatEntities: Map<string, Api.TypeEntityLike>;
  indexMessageId: number | null;
  index: DriveIndex;
  webdavUser: string;
  webdavPass: string;
  lastSyncedAt: string;
}

interface ResumableUploadRecord {
  uploadId: string;
  ownerAccountId: string;
  fingerprint: string;
  fileName: string;
  fileSize: number;
  mimeType: string;
  parentId: string | null;
  filePath: string;
  uploadedBytes: number;
  state: 'uploading' | 'syncing_telegram' | 'completed' | 'error';
  telegramProgress: number;
  error?: string;
  item?: DriveItem;
  updatedAt: number;
}

const pendingLogins = new Map<string, PendingLogin>();
const activeSessions = new Map<string, ActiveSession>();
const uploadRecords = new Map<string, ResumableUploadRecord>();

function ensureUploadTmpDir(): void {
  if (!fs.existsSync(UPLOAD_TMP_DIR)) {
    fs.mkdirSync(UPLOAD_TMP_DIR, { recursive: true });
  }
}

function resolveUploadFilePath(uploadId: string): string {
  if (!/^[a-f0-9]{48}$/.test(uploadId)) {
    throw new Error('Invalid upload identifier.');
  }
  ensureUploadTmpDir();
  const resolved = path.resolve(UPLOAD_TMP_DIR, `${uploadId}.part`);
  if (!resolved.startsWith(UPLOAD_TMP_DIR + path.sep)) {
    throw new Error('Invalid upload staging path.');
  }
  return resolved;
}

function cleanupExpiredUploads(): void {
  const now = Date.now();
  for (const [id, rec] of uploadRecords.entries()) {
    if (now - rec.updatedAt > UPLOAD_SESSION_TTL_MS && rec.state !== 'syncing_telegram') {
      fs.promises.unlink(rec.filePath).catch(() => undefined);
      uploadRecords.delete(id);
    }
  }
}

export function getTelegramEnvConfig(): { apiId: number; apiHash: string } | null {
  const rawId = process.env.TELEGRAM_API_ID?.trim();
  const apiHash = process.env.TELEGRAM_API_HASH?.trim();
  if (!rawId || !apiHash) return null;
  const apiId = Number.parseInt(rawId, 10);
  if (!Number.isFinite(apiId) || apiId <= 0) return null;
  return { apiId, apiHash };
}

export function isTelegramConfigured(): boolean {
  return getTelegramEnvConfig() !== null;
}

export function sanitizeItemName(raw: string): string {
  const cleaned = raw
    .replace(/[\r\n\t\0]/g, '')
    .replace(/[\\/]/g, '-')
    .replace(/\.\.+/g, '.')
    .trim();
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    return 'Untitled';
  }
  return cleaned.slice(0, 180);
}

export function normalizePhoneNumber(phone: string): string | null {
  const compact = phone.replace(/[\s\-()]/g, '');
  const normalized = compact.startsWith('+') ? compact : `+${compact}`;
  if (!/^\+[1-9]\d{6,14}$/.test(normalized)) {
    return null;
  }
  return normalized;
}

export function guessMimeType(filename: string, fallback = 'application/octet-stream'): string {
  const ext = filename.split('.').pop()?.toLowerCase() ?? '';
  const map: Record<string, string> = {
    txt: 'text/plain',
    md: 'text/markdown',
    markdown: 'text/markdown',
    json: 'application/json',
    js: 'text/javascript',
    mjs: 'text/javascript',
    ts: 'text/typescript',
    tsx: 'text/typescript',
    jsx: 'text/javascript',
    css: 'text/css',
    html: 'text/html',
    xml: 'application/xml',
    yaml: 'text/yaml',
    yml: 'text/yaml',
    csv: 'text/csv',
    py: 'text/x-python',
    sh: 'text/x-shellscript',
    sql: 'text/x-sql',
    swift: 'text/x-swift',
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    gif: 'image/gif',
    webp: 'image/webp',
    svg: 'image/svg+xml',
    pdf: 'application/pdf',
    mp4: 'video/mp4',
    mov: 'video/quicktime',
    mkv: 'video/x-matroska',
    webm: 'video/webm',
    mp3: 'audio/mpeg',
    wav: 'audio/wav',
    m4a: 'audio/mp4',
    zip: 'application/zip',
    tar: 'application/x-tar',
    gz: 'application/gzip',
    dmg: 'application/x-apple-diskimage',
    iso: 'application/x-iso9660-image',
  };
  return map[ext] || fallback;
}

function cleanupExpiredPendingLogins(): void {
  const now = Date.now();
  for (const [id, pending] of pendingLogins.entries()) {
    if (now - pending.createdAt > PENDING_LOGIN_TTL_MS) {
      pending.client.disconnect().catch(() => undefined);
      pendingLogins.delete(id);
    }
  }
}

export async function startPhoneLogin(rawPhone: string): Promise<{
  authFlowId: string;
  phoneNumber: string;
  timeout: number;
}> {
  cleanupExpiredPendingLogins();
  const cfg = getTelegramEnvConfig();
  if (!cfg) {
    throw new Error('TELEGRAM_NOT_CONFIGURED');
  }

  const phoneNumber = normalizePhoneNumber(rawPhone);
  if (!phoneNumber) {
    throw new Error('Please enter a valid international phone number (for example, +1 415 555 0199).');
  }

  const client = new TelegramClient(new StringSession(''), cfg.apiId, cfg.apiHash, {
    connectionRetries: 5,
  });
  await client.connect();

  const result = await client.invoke(
    new Api.auth.SendCode({
      phoneNumber,
      apiId: cfg.apiId,
      apiHash: cfg.apiHash,
      settings: new Api.CodeSettings({}),
    })
  );

  if (!('phoneCodeHash' in result)) {
    await client.disconnect().catch(() => undefined);
    throw new Error('Telegram returned an unexpected authentication challenge.');
  }

  const authFlowId = crypto.randomBytes(24).toString('hex');
  pendingLogins.set(authFlowId, {
    client,
    phoneNumber,
    phoneCodeHash: result.phoneCodeHash,
    createdAt: Date.now(),
  });

  return {
    authFlowId,
    phoneNumber,
    timeout: 'timeout' in result && typeof result.timeout === 'number' ? result.timeout : 120,
  };
}

export async function verifyPhoneLogin(
  authFlowId: string,
  rawCode: string,
  password?: string
): Promise<
  | { requiresPassword: true }
  | {
      requiresPassword: false;
      token: string;
      account: TelegramAccountInfo;
      items: DriveItem[];
      lastSyncedAt: string;
    }
> {
  cleanupExpiredPendingLogins();
  const cfg = getTelegramEnvConfig();
  if (!cfg) {
    throw new Error('TELEGRAM_NOT_CONFIGURED');
  }

  const pending = pendingLogins.get(authFlowId);
  if (!pending) {
    throw new Error('Verification session expired. Please request a new login code.');
  }

  const code = rawCode.replace(/\s+/g, '');
  const { client, phoneNumber, phoneCodeHash } = pending;

  if (password && password.length > 0) {
    await client.signInWithPassword(
      { apiId: cfg.apiId, apiHash: cfg.apiHash },
      {
        password: async () => password,
        onError: (err) => {
          throw err;
        },
      }
    );
  } else {
    if (!/^\d{4,8}$/.test(code)) {
      throw new Error('Enter the numeric verification code sent to your Telegram app.');
    }
    try {
      await client.invoke(
        new Api.auth.SignIn({
          phoneNumber,
          phoneCodeHash,
          phoneCode: code,
        })
      );
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('SESSION_PASSWORD_NEEDED')) {
        return { requiresPassword: true };
      }
      throw err;
    }
  }

  pendingLogins.delete(authFlowId);

  const me = await client.getMe();
  const { storageEntity, storageChannelId, storageTitle } = await resolveOrCreateStorageChannel(client);

  const account: TelegramAccountInfo = {
    id: String(me.id),
    firstName: 'firstName' in me && me.firstName ? me.firstName : 'Telegram',
    lastName: 'lastName' in me && me.lastName ? me.lastName : '',
    username: 'username' in me && me.username ? me.username : '',
    phone: 'phone' in me && me.phone ? `+${me.phone}` : phoneNumber,
    storageTitle,
  };

  const token = crypto.randomBytes(32).toString('hex');
  const webdavUser = `tg_${crypto.randomBytes(6).toString('hex')}`;
  const webdavPass = crypto.randomBytes(16).toString('hex');

  const chatEntities = new Map<string, Api.TypeEntityLike>();
  chatEntities.set('me', 'me');
  if (storageChannelId) {
    chatEntities.set(storageChannelId, storageEntity);
  }

  const session: ActiveSession = {
    token,
    client,
    account,
    storageEntity,
    storageChannelId,
    chatEntities,
    indexMessageId: null,
    index: {
      version: 1,
      updatedAt: new Date().toISOString(),
      items: [],
    },
    webdavUser,
    webdavPass,
    lastSyncedAt: new Date().toISOString(),
  };

  await loadAndReconcileIndex(session);
  activeSessions.set(token, session);

  return {
    requiresPassword: false,
    token,
    account,
    items: session.index.items,
    lastSyncedAt: session.lastSyncedAt,
  };
}

export function getSessionByToken(token: string | undefined): ActiveSession | null {
  if (!token) return null;
  return activeSessions.get(token) ?? null;
}

export function getSessionByWebDavCredentials(username: string, password: string): ActiveSession | null {
  const userBuf = Buffer.from(username, 'utf8');
  const passBuf = Buffer.from(password, 'utf8');
  for (const session of activeSessions.values()) {
    const expectedUser = Buffer.from(session.webdavUser, 'utf8');
    const expectedPass = Buffer.from(session.webdavPass, 'utf8');
    if (
      userBuf.length === expectedUser.length &&
      passBuf.length === expectedPass.length &&
      crypto.timingSafeEqual(userBuf, expectedUser) &&
      crypto.timingSafeEqual(passBuf, expectedPass)
    ) {
      return session;
    }
  }
  return null;
}

export function getWebDavMountInfo(session: ActiveSession, baseUrl: string): WebDavMountInfo {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  const url = `${cleanBase}/webdav`;
  const mountPoint = '~/TeleMount';
  const parsed = new URL(url);
  const safeHost = parsed.host.replace(/[^a-zA-Z0-9.\-:]/g, '');
  const authUrl = `${parsed.protocol}//${encodeURIComponent(session.webdavUser)}:${encodeURIComponent(session.webdavPass)}@${safeHost}/webdav`;
  const isPrivatePreviewHost = /^ais-dev-.*\.run\.app$/i.test(parsed.hostname);
  const terminalCommand = `mkdir -p "$HOME/TeleMount" && mount_webdav '${authUrl}' "$HOME/TeleMount" && open "$HOME/TeleMount"`;
  return {
    url,
    username: session.webdavUser,
    password: session.webdavPass,
    mountPoint,
    terminalCommand,
    isPrivatePreviewHost,
  };
}

export async function logoutSession(token: string): Promise<void> {
  const session = activeSessions.get(token);
  if (!session) return;
  activeSessions.delete(token);
  await session.client.disconnect().catch(() => undefined);
}

async function resolveOrCreateStorageChannel(
  client: TelegramClient
): Promise<{ storageEntity: Api.TypeEntityLike; storageChannelId: string | null; storageTitle: string }> {
  try {
    const dialogs = await client.getDialogs({ limit: 100 });
    for (const dialog of dialogs) {
      if (dialog.title === DRIVE_CHANNEL_TITLE && dialog.entity) {
        const channelId = 'id' in dialog.entity && dialog.entity.id ? String(dialog.entity.id) : null;
        return { storageEntity: dialog.entity, storageChannelId: channelId, storageTitle: DRIVE_CHANNEL_TITLE };
      }
    }

    const created = await client.invoke(
      new Api.channels.CreateChannel({
        title: DRIVE_CHANNEL_TITLE,
        about: 'TeleMount Cloud Drive files and folder index',
        broadcast: true,
      })
    );

    if ('chats' in created && Array.isArray(created.chats) && created.chats.length > 0) {
      const chat = created.chats[0];
      const channelId = 'id' in chat && chat.id ? String(chat.id) : null;
      return { storageEntity: chat, storageChannelId: channelId, storageTitle: DRIVE_CHANNEL_TITLE };
    }
  } catch {
    // Fall back to Saved Messages if channel creation is restricted on the account.
  }

  return { storageEntity: 'me', storageChannelId: 'me', storageTitle: 'Saved Messages' };
}

function extensionFromMime(mimeType: string): string {
  const lower = mimeType.toLowerCase();
  if (lower.includes('jpeg') || lower.includes('jpg')) return 'jpg';
  if (lower.includes('png')) return 'png';
  if (lower.includes('webp')) return 'webp';
  if (lower.includes('gif')) return 'gif';
  if (lower.includes('mp4')) return 'mp4';
  if (lower.includes('quicktime')) return 'mov';
  if (lower.includes('webm')) return 'webm';
  if (lower.includes('mpeg')) return 'mp3';
  if (lower.includes('ogg')) return 'ogg';
  if (lower.includes('pdf')) return 'pdf';
  if (lower.includes('zip')) return 'zip';
  return 'bin';
}

function extractMediaMetadata(msg: Api.Message): { name: string; size: number; mimeType: string } | null {
  if (!msg.media) return null;

  if (msg.media instanceof Api.MessageMediaDocument) {
    const doc = msg.media.document;
    if (!doc || !(doc instanceof Api.Document)) return null;

    let filename = '';
    for (const attr of doc.attributes) {
      if (attr instanceof Api.DocumentAttributeFilename && attr.fileName) {
        filename = attr.fileName;
        break;
      }
    }

    const mimeType = doc.mimeType || (filename ? guessMimeType(filename) : 'application/octet-stream');
    if (!filename) {
      const ext = extensionFromMime(mimeType);
      filename = `telegram-file-${msg.id}.${ext}`;
    }

    return {
      name: sanitizeItemName(filename),
      size: Number(doc.size ?? 0),
      mimeType,
    };
  }

  if (msg.media instanceof Api.MessageMediaPhoto) {
    const photo = msg.media.photo;
    if (!photo || !(photo instanceof Api.Photo)) return null;

    let size = 0;
    for (const s of photo.sizes) {
      if (s instanceof Api.PhotoSize && typeof s.size === 'number') {
        size = Math.max(size, s.size);
      } else if (s instanceof Api.PhotoSizeProgressive && Array.isArray(s.sizes) && s.sizes.length > 0) {
        size = Math.max(size, s.sizes[s.sizes.length - 1]);
      }
    }

    return {
      name: sanitizeItemName(`Photo-${msg.id}.jpg`),
      size,
      mimeType: 'image/jpeg',
    };
  }

  return null;
}

function resolveChatEntity(session: ActiveSession, chatId?: string): Api.TypeEntityLike {
  if (!chatId) return session.storageEntity;
  if (chatId === 'me') return 'me';
  return session.chatEntities.get(chatId) ?? session.storageEntity;
}

function resolveFolderChatContext(
  session: ActiveSession,
  parentId: string | null
): { entity: Api.TypeEntityLike; chatId?: string; sourceKind: 'drive' | 'saved_messages' | 'private_channel' } {
  let cursor = parentId;
  const visited = new Set<string>();
  while (cursor && !visited.has(cursor)) {
    visited.add(cursor);
    const folder = session.index.items.find((entry) => entry.id === cursor && entry.type === 'folder');
    if (!folder) break;
    if (folder.telegramChatId) {
      return {
        entity: resolveChatEntity(session, folder.telegramChatId),
        chatId: folder.telegramChatId,
        sourceKind: folder.sourceKind ?? (folder.telegramChatId === 'me' ? 'saved_messages' : 'private_channel'),
      };
    }
    cursor = folder.parentId;
  }
  return { entity: session.storageEntity, chatId: undefined, sourceKind: 'drive' };
}

function isProtectedSourceFolderId(itemId: string): boolean {
  return (
    itemId === 'tg-folder:saved-messages' ||
    itemId === 'tg-folder:private-channels' ||
    itemId.startsWith('tg-folder:channel:')
  );
}

async function scanChatIntoFolder(
  session: ActiveSession,
  entity: Api.TypeEntityLike,
  chatId: string,
  folderId: string,
  sourceKind: 'saved_messages' | 'private_channel',
  knownCompositeKeys: Set<string>,
  limit = 150
): Promise<boolean> {
  let discovered = false;
  try {
    const msgs = await session.client.getMessages(entity, { limit });
    for (const msg of msgs) {
      if (msg.message && msg.message.includes(INDEX_CAPTION_TAG)) continue;
      const key = `${chatId}:${msg.id}`;
      if (knownCompositeKeys.has(key)) continue;

      const meta = extractMediaMetadata(msg);
      if (!meta) continue;

      const msgDate = msg.date ? new Date(msg.date * 1000).toISOString() : new Date().toISOString();
      session.index.items.push({
        id: crypto.randomUUID(),
        name: meta.name,
        type: 'file',
        parentId: folderId,
        size: meta.size,
        mimeType: meta.mimeType,
        createdAt: msgDate,
        updatedAt: msgDate,
        starred: false,
        trashed: false,
        telegramMessageId: msg.id,
        telegramChatId: chatId,
        sourceKind,
        revision: 1,
        origin: 'telegram',
      });
      knownCompositeKeys.add(key);
      discovered = true;
    }
  } catch {
    // Gracefully skip chats with restricted history access.
  }
  return discovered;
}

export async function loadAndReconcileIndex(session: ActiveSession): Promise<DriveItem[]> {
  const messages = await session.client.getMessages(session.storageEntity, { limit: 150 });
  let latestIndexMsg: Api.Message | null = null;

  for (const msg of messages) {
    if (msg.message && msg.message.includes(INDEX_CAPTION_TAG)) {
      latestIndexMsg = msg;
      break;
    }
  }

  let parsedIndex: DriveIndex | null = null;
  if (latestIndexMsg) {
    session.indexMessageId = latestIndexMsg.id;
    try {
      const downloaded = await session.client.downloadMedia(latestIndexMsg, {});
      if (downloaded) {
        const text = Buffer.isBuffer(downloaded)
          ? downloaded.toString('utf8')
          : String(downloaded);
        const raw = JSON.parse(text) as DriveIndex;
        if (raw && Array.isArray(raw.items)) {
          parsedIndex = raw;
        }
      }
    } catch {
      parsedIndex = null;
    }
  }

  if (parsedIndex) {
    session.index = parsedIndex;
  } else {
    const now = new Date().toISOString();
    session.index = {
      version: 1,
      updatedAt: now,
      items: [
        {
          id: crypto.randomUUID(),
          name: 'Documents',
          type: 'folder',
          parentId: null,
          size: 0,
          mimeType: 'inode/directory',
          createdAt: now,
          updatedAt: now,
          starred: false,
          trashed: false,
          sourceKind: 'drive',
          origin: 'telegram',
        },
        {
          id: crypto.randomUUID(),
          name: 'Media',
          type: 'folder',
          parentId: null,
          size: 0,
          mimeType: 'inode/directory',
          createdAt: now,
          updatedAt: now,
          starred: false,
          trashed: false,
          sourceKind: 'drive',
          origin: 'telegram',
        },
      ],
    };
  }

  // Track known Telegram messages using composite chatId:messageId key
  const knownCompositeKeys = new Set<string>();
  for (const item of session.index.items) {
    if (typeof item.telegramMessageId === 'number') {
      const chatKey = item.telegramChatId || '__storage__';
      knownCompositeKeys.add(`${chatKey}:${item.telegramMessageId}`);
    }
  }

  let discoveredNew = false;

  // 1. Discover files dropped directly into the primary TeleMount Drive channel
  for (const msg of messages) {
    if (msg.message && msg.message.includes(INDEX_CAPTION_TAG)) continue;
    const key = `__storage__:${msg.id}`;
    if (knownCompositeKeys.has(key)) continue;

    const meta = extractMediaMetadata(msg);
    if (!meta) continue;

    const msgDate = msg.date ? new Date(msg.date * 1000).toISOString() : new Date().toISOString();
    session.index.items.push({
      id: crypto.randomUUID(),
      name: meta.name,
      type: 'file',
      parentId: null,
      size: meta.size,
      mimeType: meta.mimeType,
      createdAt: msgDate,
      updatedAt: msgDate,
      starred: false,
      trashed: false,
      telegramMessageId: msg.id,
      sourceKind: 'drive',
      revision: 1,
      origin: 'telegram',
    });
    knownCompositeKeys.add(key);
    discoveredNew = true;
  }

  const now = new Date().toISOString();

  // 2. Sync "Saved Messages" into its own folder structure (when not already the primary storage channel)
  session.chatEntities.set('me', 'me');
  if (session.storageEntity !== 'me') {
    const savedFolderId = 'tg-folder:saved-messages';
    let savedFolder = session.index.items.find((entry) => entry.id === savedFolderId);
    if (!savedFolder) {
      savedFolder = {
        id: savedFolderId,
        name: 'Saved Messages',
        type: 'folder',
        parentId: null,
        size: 0,
        mimeType: 'inode/directory',
        createdAt: now,
        updatedAt: now,
        starred: false,
        trashed: false,
        telegramChatId: 'me',
        sourceKind: 'saved_messages',
        origin: 'telegram',
      };
      session.index.items.push(savedFolder);
      discoveredNew = true;
    } else {
      savedFolder.trashed = false;
      savedFolder.telegramChatId = 'me';
      savedFolder.sourceKind = 'saved_messages';
    }

    const foundSaved = await scanChatIntoFolder(
      session,
      'me',
      'me',
      savedFolderId,
      'saved_messages',
      knownCompositeKeys,
      150
    );
    if (foundSaved) discoveredNew = true;
  }

  // 3. Discover existing Private Channels and map each one into "Private Channels / <Channel Name>"
  try {
    const dialogs = await session.client.getDialogs({ limit: 150 });
    const privateChannelDialogs = dialogs.filter((dialog) => {
      const entity = dialog.entity;
      if (!entity || !(entity instanceof Api.Channel)) return false;
      const channelId = String(entity.id);
      if (session.storageChannelId && channelId === session.storageChannelId) return false;
      if (dialog.title === DRIVE_CHANNEL_TITLE) return false;
      const hasPublicUsername =
        Boolean(entity.username) || (Array.isArray(entity.usernames) && entity.usernames.length > 0);
      return !hasPublicUsername;
    });

    if (privateChannelDialogs.length > 0) {
      const privateRootId = 'tg-folder:private-channels';
      let privateRoot = session.index.items.find((entry) => entry.id === privateRootId);
      if (!privateRoot) {
        privateRoot = {
          id: privateRootId,
          name: 'Private Channels',
          type: 'folder',
          parentId: null,
          size: 0,
          mimeType: 'inode/directory',
          createdAt: now,
          updatedAt: now,
          starred: false,
          trashed: false,
          sourceKind: 'private_channel',
          origin: 'telegram',
        };
        session.index.items.push(privateRoot);
        discoveredNew = true;
      } else {
        privateRoot.trashed = false;
        privateRoot.sourceKind = 'private_channel';
      }

      for (const dialog of privateChannelDialogs) {
        const entity = dialog.entity as Api.Channel;
        const channelId = String(entity.id);
        session.chatEntities.set(channelId, entity);

        const channelFolderId = `tg-folder:channel:${channelId}`;
        const channelTitle = sanitizeItemName(dialog.title || `Channel ${channelId}`);
        let channelFolder = session.index.items.find((entry) => entry.id === channelFolderId);

        if (!channelFolder) {
          channelFolder = {
            id: channelFolderId,
            name: channelTitle,
            type: 'folder',
            parentId: privateRootId,
            size: 0,
            mimeType: 'inode/directory',
            createdAt: now,
            updatedAt: now,
            starred: false,
            trashed: false,
            telegramChatId: channelId,
            sourceKind: 'private_channel',
            origin: 'telegram',
          };
          session.index.items.push(channelFolder);
          discoveredNew = true;
        } else {
          channelFolder.trashed = false;
          channelFolder.telegramChatId = channelId;
          channelFolder.sourceKind = 'private_channel';
          if (channelFolder.name !== channelTitle) {
            channelFolder.name = channelTitle;
            discoveredNew = true;
          }
        }

        const foundChannelFiles = await scanChatIntoFolder(
          session,
          entity,
          channelId,
          channelFolderId,
          'private_channel',
          knownCompositeKeys,
          120
        );
        if (foundChannelFiles) discoveredNew = true;
      }
    }
  } catch {
    // Non-fatal if dialog listing is temporarily rate-limited.
  }

  if (!parsedIndex || discoveredNew) {
    await persistIndexToTelegram(session);
  }

  session.lastSyncedAt = new Date().toISOString();
  return session.index.items;
}

export async function persistIndexToTelegram(session: ActiveSession): Promise<void> {
  session.index.updatedAt = new Date().toISOString();
  const payload = Buffer.from(JSON.stringify(session.index, null, 2), 'utf8');
  const file = new CustomFile(INDEX_FILENAME, payload.length, '', payload);

  const previousIndexId = session.indexMessageId;
  const sent = await session.client.sendFile(session.storageEntity, {
    file,
    caption: `${INDEX_CAPTION_TAG} · ${session.index.items.length} items · ${session.index.updatedAt}`,
    forceDocument: true,
  });

  session.indexMessageId = sent.id;

  try {
    await session.client.pinMessage(session.storageEntity, sent.id, { notify: false });
  } catch {
    // Pinning is optional on Saved Messages or restricted chats.
  }

  if (previousIndexId && previousIndexId !== sent.id) {
    await session.client.deleteMessages(session.storageEntity, [previousIndexId], { revoke: true }).catch(() => undefined);
  }
  session.lastSyncedAt = new Date().toISOString();
}

export async function createFolder(
  session: ActiveSession,
  rawName: string,
  parentId: string | null
): Promise<DriveItem> {
  const name = sanitizeItemName(rawName);
  if (parentId && !session.index.items.some((item) => item.id === parentId && item.type === 'folder' && !item.trashed)) {
    throw new Error('Destination folder was not found.');
  }

  const now = new Date().toISOString();
  const folder: DriveItem = {
    id: crypto.randomUUID(),
    name,
    type: 'folder',
    parentId,
    size: 0,
    mimeType: 'inode/directory',
    createdAt: now,
    updatedAt: now,
    starred: false,
    trashed: false,
    origin: 'telegram',
  };

  session.index.items.push(folder);
  await persistIndexToTelegram(session);
  return folder;
}

async function registerUploadedTelegramMessage(
  session: ActiveSession,
  name: string,
  size: number,
  mimeType: string,
  parentId: string | null,
  sentMessageId: number,
  telegramChatId: string | undefined,
  sourceKind: 'drive' | 'saved_messages' | 'private_channel',
  existingItemId?: string
): Promise<DriveItem> {
  const now = new Date().toISOString();
  const existing = existingItemId
    ? session.index.items.find((item) => item.id === existingItemId && item.type === 'file')
    : session.index.items.find(
        (item) =>
          item.type === 'file' &&
          !item.trashed &&
          item.parentId === parentId &&
          item.name.toLowerCase() === name.toLowerCase()
      );

  if (existing) {
    const oldMsgId = existing.telegramMessageId;
    const oldEntity = resolveChatEntity(session, existing.telegramChatId);
    existing.name = name;
    existing.size = size;
    existing.mimeType = mimeType;
    existing.updatedAt = now;
    existing.telegramMessageId = sentMessageId;
    existing.telegramChatId = telegramChatId;
    existing.sourceKind = sourceKind;
    existing.revision = (existing.revision ?? 1) + 1;

    if (oldMsgId && oldMsgId !== sentMessageId) {
      await session.client.deleteMessages(oldEntity, [oldMsgId], { revoke: true }).catch(() => undefined);
    }

    await persistIndexToTelegram(session);
    return existing;
  }

  const newItem: DriveItem = {
    id: crypto.randomUUID(),
    name,
    type: 'file',
    parentId,
    size,
    mimeType,
    createdAt: now,
    updatedAt: now,
    starred: false,
    trashed: false,
    telegramMessageId: sentMessageId,
    telegramChatId,
    sourceKind,
    revision: 1,
    origin: 'telegram',
  };

  session.index.items.push(newItem);
  await persistIndexToTelegram(session);
  return newItem;
}

export async function uploadFileToDrive(
  session: ActiveSession,
  rawName: string,
  buffer: Buffer,
  mimeType: string,
  parentId: string | null,
  existingItemId?: string
): Promise<DriveItem> {
  const name = sanitizeItemName(rawName);
  const resolvedMime = mimeType || guessMimeType(name);

  if (parentId && !session.index.items.some((item) => item.id === parentId && item.type === 'folder' && !item.trashed)) {
    throw new Error('Destination folder was not found.');
  }

  const targetCtx = resolveFolderChatContext(session, parentId);
  const uploadBuffer = buffer.length > 0 ? buffer : Buffer.from(' ', 'utf8');
  const file = new CustomFile(name, uploadBuffer.length, '', uploadBuffer);

  const sent = await session.client.sendFile(targetCtx.entity, {
    file,
    caption: `TeleMount: ${name}`,
    forceDocument: true,
    workers: 4,
  });

  return registerUploadedTelegramMessage(
    session,
    name,
    buffer.length,
    resolvedMime,
    parentId,
    sent.id,
    targetCtx.chatId,
    targetCtx.sourceKind,
    existingItemId
  );
}

export async function uploadFilePathToDrive(
  session: ActiveSession,
  rawName: string,
  stagedFilePath: string,
  fileSize: number,
  mimeType: string,
  parentId: string | null,
  onProgress?: (progress: number) => void,
  existingItemId?: string
): Promise<DriveItem> {
  const name = sanitizeItemName(rawName);
  const resolvedMime = mimeType || guessMimeType(name);

  if (parentId && !session.index.items.some((item) => item.id === parentId && item.type === 'folder' && !item.trashed)) {
    throw new Error('Destination folder was not found.');
  }

  const targetCtx = resolveFolderChatContext(session, parentId);
  let customFile: InstanceType<typeof CustomFile>;
  if (fileSize === 0) {
    const emptyBuf = Buffer.from(' ', 'utf8');
    customFile = new CustomFile(name, emptyBuf.length, '', emptyBuf);
  } else {
    customFile = new CustomFile(name, fileSize, stagedFilePath);
  }

  const sent = await session.client.sendFile(targetCtx.entity, {
    file: customFile,
    caption: `TeleMount: ${name}`,
    forceDocument: true,
    workers: 4,
    progressCallback: (progress: number) => {
      if (onProgress) onProgress(Math.max(0, Math.min(1, progress)));
    },
  });

  return registerUploadedTelegramMessage(
    session,
    name,
    fileSize,
    resolvedMime,
    parentId,
    sent.id,
    targetCtx.chatId,
    targetCtx.sourceKind,
    existingItemId
  );
}

// --- Resumable Chunked Upload Engine (Unlimited File Size, Disk-Backed) ---

export async function initResumableUpload(
  session: ActiveSession,
  params: {
    fileName: string;
    fileSize: number;
    mimeType?: string;
    parentId: string | null;
    lastModified?: number;
  }
): Promise<ResumableUploadInitResponse> {
  cleanupExpiredUploads();
  const fileName = sanitizeItemName(params.fileName);
  const fileSize = Math.max(0, Math.floor(params.fileSize));
  const mimeType = params.mimeType || guessMimeType(fileName);
  const parentId = params.parentId || null;

  if (parentId && !session.index.items.some((item) => item.id === parentId && item.type === 'folder' && !item.trashed)) {
    throw new Error('Destination folder was not found.');
  }

  const fingerprint = `${session.account.id}:${parentId ?? 'root'}:${fileName}:${fileSize}:${params.lastModified ?? 0}`;

  // Resume existing incomplete upload for this exact file if still staged on disk
  for (const existing of uploadRecords.values()) {
    if (
      existing.ownerAccountId === session.account.id &&
      existing.fingerprint === fingerprint &&
      (existing.state === 'uploading' || existing.state === 'error' || existing.state === 'syncing_telegram')
    ) {
      if (existing.state === 'syncing_telegram' || fs.existsSync(existing.filePath)) {
        if (existing.state === 'error') {
          existing.state = 'uploading';
          existing.error = undefined;
        }
        existing.updatedAt = Date.now();
        return {
          uploadId: existing.uploadId,
          uploadedBytes: existing.uploadedBytes,
          totalBytes: existing.fileSize,
          chunkSize: UPLOAD_CHUNK_SIZE,
          resumed: existing.uploadedBytes > 0,
          state: existing.state,
        };
      }
    }
  }

  const uploadId = crypto.randomBytes(24).toString('hex');
  const filePath = resolveUploadFilePath(uploadId);
  await fs.promises.writeFile(filePath, Buffer.alloc(0));

  const record: ResumableUploadRecord = {
    uploadId,
    ownerAccountId: session.account.id,
    fingerprint,
    fileName,
    fileSize,
    mimeType,
    parentId,
    filePath,
    uploadedBytes: 0,
    state: 'uploading',
    telegramProgress: 0,
    updatedAt: Date.now(),
  };

  uploadRecords.set(uploadId, record);
  return {
    uploadId,
    uploadedBytes: 0,
    totalBytes: fileSize,
    chunkSize: UPLOAD_CHUNK_SIZE,
    resumed: false,
    state: 'uploading',
  };
}

export async function writeResumableUploadChunk(
  session: ActiveSession,
  uploadId: string,
  offset: number,
  chunkBuffer: Buffer
): Promise<{ uploadedBytes: number; totalBytes: number }> {
  const record = uploadRecords.get(uploadId);
  if (!record || record.ownerAccountId !== session.account.id) {
    throw new Error('Upload session not found.');
  }
  if (record.state === 'completed' || record.state === 'syncing_telegram') {
    return { uploadedBytes: record.uploadedBytes, totalBytes: record.fileSize };
  }
  if (!Number.isFinite(offset) || offset < 0 || offset > record.uploadedBytes) {
    throw new Error(`Invalid chunk offset. Expected offset <= ${record.uploadedBytes}.`);
  }
  if (offset + chunkBuffer.length > record.fileSize) {
    throw new Error('Chunk exceeds declared file size.');
  }

  const fh = await fs.promises.open(record.filePath, 'r+');
  try {
    await fh.write(chunkBuffer, 0, chunkBuffer.length, offset);
  } finally {
    await fh.close();
  }

  record.uploadedBytes = Math.max(record.uploadedBytes, offset + chunkBuffer.length);
  record.state = 'uploading';
  record.error = undefined;
  record.updatedAt = Date.now();
  return { uploadedBytes: record.uploadedBytes, totalBytes: record.fileSize };
}

export function startResumableUploadFinalize(
  session: ActiveSession,
  uploadId: string
): ResumableUploadStatusResponse {
  const record = uploadRecords.get(uploadId);
  if (!record || record.ownerAccountId !== session.account.id) {
    throw new Error('Upload session not found.');
  }
  if (record.uploadedBytes < record.fileSize) {
    throw new Error(`Upload is incomplete (${record.uploadedBytes}/${record.fileSize} bytes).`);
  }

  if (record.state === 'uploading' || record.state === 'error') {
    record.state = 'syncing_telegram';
    record.error = undefined;
    record.telegramProgress = 0;
    record.updatedAt = Date.now();

    // Stream staged file from disk into Telegram MTProto asynchronously so large multi-GB files never hit HTTP timeouts
    uploadFilePathToDrive(
      session,
      record.fileName,
      record.filePath,
      record.fileSize,
      record.mimeType,
      record.parentId,
      (progress) => {
        record.telegramProgress = progress;
        record.updatedAt = Date.now();
      }
    )
      .then((item) => {
        record.item = item;
        record.telegramProgress = 1;
        record.state = 'completed';
        record.updatedAt = Date.now();
        fs.promises.unlink(record.filePath).catch(() => undefined);
      })
      .catch((err: unknown) => {
        record.state = 'error';
        record.error = err instanceof Error ? err.message : 'Telegram upload failed.';
        record.updatedAt = Date.now();
      });
  }

  return getResumableUploadStatus(session, uploadId);
}

export function getResumableUploadStatus(
  session: ActiveSession,
  uploadId: string
): ResumableUploadStatusResponse {
  const record = uploadRecords.get(uploadId);
  if (!record || record.ownerAccountId !== session.account.id) {
    throw new Error('Upload session not found.');
  }
  return {
    uploadId: record.uploadId,
    fileName: record.fileName,
    uploadedBytes: record.uploadedBytes,
    totalBytes: record.fileSize,
    state: record.state,
    telegramProgress: record.telegramProgress,
    error: record.error,
    item: record.item,
    items: record.state === 'completed' ? session.index.items : undefined,
    lastSyncedAt: record.state === 'completed' ? session.lastSyncedAt : undefined,
  };
}

export async function cancelResumableUpload(session: ActiveSession, uploadId: string): Promise<void> {
  const record = uploadRecords.get(uploadId);
  if (!record || record.ownerAccountId !== session.account.id) return;
  uploadRecords.delete(uploadId);
  await fs.promises.unlink(record.filePath).catch(() => undefined);
}

// --- Full & Byte-Range Resumable Download Engine ---

async function fetchTelegramFileMessage(
  session: ActiveSession,
  itemId: string
): Promise<{ item: DriveItem; msg: Api.Message }> {
  const item = session.index.items.find((entry) => entry.id === itemId && entry.type === 'file');
  if (!item || !item.telegramMessageId) {
    throw new Error('File not found in Telegram Drive.');
  }

  const entity = resolveChatEntity(session, item.telegramChatId);
  const messages = await session.client.getMessages(entity, {
    ids: [item.telegramMessageId],
  });
  const msg = messages[0];
  if (!msg || !msg.media) {
    throw new Error('Underlying Telegram message is no longer available.');
  }
  return { item, msg };
}

export async function downloadFileFromDrive(
  session: ActiveSession,
  itemId: string
): Promise<{ item: DriveItem; buffer: Buffer }> {
  const { item, msg } = await fetchTelegramFileMessage(session, itemId);
  const data = await session.client.downloadMedia(msg, {});
  if (!data) {
    throw new Error('Could not download file payload from Telegram.');
  }

  const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data);
  if (item.size === 0 && buffer.length === 1 && buffer[0] === 0x20) {
    return { item, buffer: Buffer.alloc(0) };
  }
  return { item, buffer };
}

export async function downloadFileRangeFromDrive(
  session: ActiveSession,
  itemId: string,
  requestedStart: number,
  requestedEnd?: number
): Promise<{
  item: DriveItem;
  buffer: Buffer;
  start: number;
  end: number;
  totalSize: number;
}> {
  const { item, msg } = await fetchTelegramFileMessage(session, itemId);

  // Compressed Telegram photos are fetched cleanly via downloadMedia and sliced for range compatibility
  if (msg.media instanceof Api.MessageMediaPhoto) {
    const data = await session.client.downloadMedia(msg, {});
    const full = Buffer.isBuffer(data) ? data : Buffer.from(data || '');
    const totalSize = full.length;
    if (totalSize === 0) {
      return { item, buffer: Buffer.alloc(0), start: 0, end: 0, totalSize: 0 };
    }
    const start = Math.max(0, Math.min(requestedStart, totalSize - 1));
    const end =
      typeof requestedEnd === 'number' && Number.isFinite(requestedEnd)
        ? Math.max(start, Math.min(requestedEnd, totalSize - 1))
        : totalSize - 1;
    const slice = full.subarray(start, end + 1);
    return { item, buffer: slice, start, end, totalSize };
  }

  let totalSize = item.size;
  if (msg.media instanceof Api.MessageMediaDocument && msg.media.document instanceof Api.Document) {
    const docSize = Number(msg.media.document.size ?? 0);
    if (docSize > 0 && item.size > 0) {
      totalSize = docSize;
    }
  }

  if (totalSize === 0) {
    return { item, buffer: Buffer.alloc(0), start: 0, end: 0, totalSize: 0 };
  }

  const start = Math.max(0, Math.min(requestedStart, totalSize - 1));
  const maxChunkBytes = 4 * 1024 * 1024; // Cap single range response at 4 MB for fast resume & streaming
  const defaultEnd = Math.min(totalSize - 1, start + maxChunkBytes - 1);
  const end =
    typeof requestedEnd === 'number' && Number.isFinite(requestedEnd)
      ? Math.max(start, Math.min(requestedEnd, totalSize - 1, start + maxChunkBytes - 1))
      : defaultEnd;

  const neededBytes = end - start + 1;
  // Align Telegram MTProto offset down to 4 KB boundary
  const alignedOffset = Math.floor(start / 4096) * 4096;
  const skipPrefix = start - alignedOffset;

  const chunks: Buffer[] = [];
  let collected = 0;
  let skipped = 0;

  const iter = session.client.iterDownload({
    file: msg.media,
    offset: helpers.returnBigInt(alignedOffset),
    requestSize: 512 * 1024,
  });

  for await (const rawChunk of iter) {
    let chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
    if (skipped < skipPrefix) {
      const toSkip = Math.min(chunk.length, skipPrefix - skipped);
      chunk = chunk.subarray(toSkip);
      skipped += toSkip;
    }
    if (chunk.length === 0) continue;

    const remaining = neededBytes - collected;
    if (chunk.length > remaining) {
      chunks.push(chunk.subarray(0, remaining));
      collected += remaining;
      break;
    }
    chunks.push(chunk);
    collected += chunk.length;
    if (collected >= neededBytes) break;
  }

  const buffer = Buffer.concat(chunks);
  return {
    item,
    buffer,
    start,
    end: start + Math.max(0, buffer.length - 1),
    totalSize,
  };
}

function isDescendant(items: DriveItem[], ancestorId: string, candidateId: string | null): boolean {
  let current = candidateId;
  const visited = new Set<string>();
  while (current) {
    if (current === ancestorId) return true;
    if (visited.has(current)) return false;
    visited.add(current);
    const node = items.find((i) => i.id === current);
    current = node ? node.parentId : null;
  }
  return false;
}

export async function updateItemMetadata(
  session: ActiveSession,
  itemId: string,
  updates: {
    name?: string;
    parentId?: string | null;
    starred?: boolean;
    trashed?: boolean;
  }
): Promise<DriveItem> {
  const item = session.index.items.find((entry) => entry.id === itemId);
  if (!item) {
    throw new Error('Item not found.');
  }

  if (typeof updates.name === 'string') {
    item.name = sanitizeItemName(updates.name);
    if (item.type === 'file') {
      item.mimeType = guessMimeType(item.name, item.mimeType);
    }
  }

  if (updates.parentId !== undefined) {
    if (updates.parentId !== null) {
      const target = session.index.items.find(
        (entry) => entry.id === updates.parentId && entry.type === 'folder' && !entry.trashed
      );
      if (!target) {
        throw new Error('Target folder does not exist.');
      }
      if (item.type === 'folder' && isDescendant(session.index.items, item.id, updates.parentId)) {
        throw new Error('Cannot move a folder into itself or one of its subfolders.');
      }
    }
    item.parentId = updates.parentId;
  }

  if (typeof updates.starred === 'boolean') {
    item.starred = updates.starred;
  }

  if (typeof updates.trashed === 'boolean') {
    if (updates.trashed && isProtectedSourceFolderId(item.id)) {
      throw new Error('Synced Telegram source folders (Saved Messages and Private Channels) cannot be moved to Trash.');
    }
    item.trashed = updates.trashed;
  }

  item.updatedAt = new Date().toISOString();
  await persistIndexToTelegram(session);
  return item;
}

export async function permanentlyDeleteItem(session: ActiveSession, itemId: string): Promise<string[]> {
  const target = session.index.items.find((entry) => entry.id === itemId);
  if (!target) {
    throw new Error('Item not found.');
  }
  if (isProtectedSourceFolderId(target.id)) {
    throw new Error('Synced Telegram source folders cannot be permanently deleted.');
  }

  const toDelete = new Set<string>([itemId]);
  if (target.type === 'folder') {
    let added = true;
    while (added) {
      added = false;
      for (const item of session.index.items) {
        if (item.parentId && toDelete.has(item.parentId) && !toDelete.has(item.id)) {
          toDelete.add(item.id);
          added = true;
        }
      }
    }
  }

  const msgIdsByChat = new Map<string, number[]>();
  for (const item of session.index.items) {
    if (toDelete.has(item.id) && typeof item.telegramMessageId === 'number') {
      const key = item.telegramChatId || '__storage__';
      const list = msgIdsByChat.get(key) ?? [];
      list.push(item.telegramMessageId);
      msgIdsByChat.set(key, list);
    }
  }

  for (const [chatKey, ids] of msgIdsByChat.entries()) {
    const entity = chatKey === '__storage__' ? session.storageEntity : resolveChatEntity(session, chatKey);
    await session.client.deleteMessages(entity, ids, { revoke: true }).catch(() => undefined);
  }

  session.index.items = session.index.items.filter((item) => !toDelete.has(item.id));
  await persistIndexToTelegram(session);
  return Array.from(toDelete);
}
