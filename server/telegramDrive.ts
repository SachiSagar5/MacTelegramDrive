import crypto from 'crypto';
import { Api, TelegramClient, sessions, client as tgClientLib } from 'telegram';
import type { DriveIndex, DriveItem, TelegramAccountInfo, WebDavMountInfo } from '../src/types/drive.ts';

const { StringSession } = sessions;
const { CustomFile } = tgClientLib.uploads;

const DRIVE_CHANNEL_TITLE = 'TeleMount Drive';
const INDEX_CAPTION_TAG = '#telemount-index-v1';
const INDEX_FILENAME = 'telemount-index.json';
const PENDING_LOGIN_TTL_MS = 10 * 60 * 1000;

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
  indexMessageId: number | null;
  index: DriveIndex;
  webdavUser: string;
  webdavPass: string;
  lastSyncedAt: string;
}

const pendingLogins = new Map<string, PendingLogin>();
const activeSessions = new Map<string, ActiveSession>();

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
    webm: 'video/webm',
    mp3: 'audio/mpeg',
    wav: 'audio/wav',
    m4a: 'audio/mp4',
    zip: 'application/zip',
    tar: 'application/x-tar',
    gz: 'application/gzip',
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
    connectionRetries: 3,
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
  const { storageEntity, storageTitle } = await resolveOrCreateStorageChannel(client);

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

  const session: ActiveSession = {
    token,
    client,
    account,
    storageEntity,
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
  const terminalCommand = `mkdir -p "$HOME/TeleMount" && mount_webdav '${authUrl}' "$HOME/TeleMount" && open "$HOME/TeleMount"`;
  return {
    url,
    username: session.webdavUser,
    password: session.webdavPass,
    mountPoint,
    terminalCommand,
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
): Promise<{ storageEntity: Api.TypeEntityLike; storageTitle: string }> {
  try {
    const dialogs = await client.getDialogs({ limit: 80 });
    for (const dialog of dialogs) {
      if (dialog.title === DRIVE_CHANNEL_TITLE && dialog.entity) {
        return { storageEntity: dialog.entity, storageTitle: DRIVE_CHANNEL_TITLE };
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
      return { storageEntity: created.chats[0], storageTitle: DRIVE_CHANNEL_TITLE };
    }
  } catch {
    // Fall back to Saved Messages if channel creation is restricted on the account.
  }

  return { storageEntity: 'me', storageTitle: 'Saved Messages' };
}

function extractDocumentMetadata(msg: Api.Message): { name: string; size: number; mimeType: string } | null {
  if (!msg.media || !(msg.media instanceof Api.MessageMediaDocument)) return null;
  const doc = msg.media.document;
  if (!doc || !(doc instanceof Api.Document)) return null;

  let filename = `telegram-file-${msg.id}`;
  for (const attr of doc.attributes) {
    if (attr instanceof Api.DocumentAttributeFilename && attr.fileName) {
      filename = attr.fileName;
      break;
    }
  }

  return {
    name: sanitizeItemName(filename),
    size: Number(doc.size ?? 0),
    mimeType: doc.mimeType || guessMimeType(filename),
  };
}

export async function loadAndReconcileIndex(session: ActiveSession): Promise<DriveItem[]> {
  const messages = await session.client.getMessages(session.storageEntity, { limit: 100 });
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
          origin: 'telegram',
        },
      ],
    };
  }

  // Auto-discover any files uploaded directly into the Telegram channel from mobile/desktop
  const knownMsgIds = new Set<number>(
    session.index.items
      .map((item) => item.telegramMessageId)
      .filter((id): id is number => typeof id === 'number')
  );

  let discoveredNew = false;
  for (const msg of messages) {
    if (msg.message && msg.message.includes(INDEX_CAPTION_TAG)) continue;
    if (knownMsgIds.has(msg.id)) continue;

    const meta = extractDocumentMetadata(msg);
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
      revision: 1,
      origin: 'telegram',
    });
    knownMsgIds.add(msg.id);
    discoveredNew = true;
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

  // Telegram requires at least 1 byte for document uploads; handle empty files safely
  const uploadBuffer = buffer.length > 0 ? buffer : Buffer.from(' ', 'utf8');
  const file = new CustomFile(name, uploadBuffer.length, '', uploadBuffer);

  const sent = await session.client.sendFile(session.storageEntity, {
    file,
    caption: `TeleMount: ${name}`,
    forceDocument: true,
  });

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
    existing.name = name;
    existing.size = buffer.length;
    existing.mimeType = resolvedMime;
    existing.updatedAt = now;
    existing.telegramMessageId = sent.id;
    existing.revision = (existing.revision ?? 1) + 1;

    if (oldMsgId && oldMsgId !== sent.id) {
      await session.client.deleteMessages(session.storageEntity, [oldMsgId], { revoke: true }).catch(() => undefined);
    }

    await persistIndexToTelegram(session);
    return existing;
  }

  const newItem: DriveItem = {
    id: crypto.randomUUID(),
    name,
    type: 'file',
    parentId,
    size: buffer.length,
    mimeType: resolvedMime,
    createdAt: now,
    updatedAt: now,
    starred: false,
    trashed: false,
    telegramMessageId: sent.id,
    revision: 1,
    origin: 'telegram',
  };

  session.index.items.push(newItem);
  await persistIndexToTelegram(session);
  return newItem;
}

export async function downloadFileFromDrive(
  session: ActiveSession,
  itemId: string
): Promise<{ item: DriveItem; buffer: Buffer }> {
  const item = session.index.items.find((entry) => entry.id === itemId && entry.type === 'file');
  if (!item || !item.telegramMessageId) {
    throw new Error('File not found in Telegram Drive.');
  }

  const messages = await session.client.getMessages(session.storageEntity, {
    ids: [item.telegramMessageId],
  });
  const msg = messages[0];
  if (!msg) {
    throw new Error('Underlying Telegram message is no longer available.');
  }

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

  const msgIdsToDelete: number[] = [];
  for (const item of session.index.items) {
    if (toDelete.has(item.id) && typeof item.telegramMessageId === 'number') {
      msgIdsToDelete.push(item.telegramMessageId);
    }
  }

  if (msgIdsToDelete.length > 0) {
    await session.client.deleteMessages(session.storageEntity, msgIdsToDelete, { revoke: true }).catch(() => undefined);
  }

  session.index.items = session.index.items.filter((item) => !toDelete.has(item.id));
  await persistIndexToTelegram(session);
  return Array.from(toDelete);
}
